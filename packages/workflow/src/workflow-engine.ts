import { decodeWorkflowCallInput, type DecodedWorkflowCallInput } from "./workflow-call-input";
import { Semaphore } from "./workflow-semaphore";
import { deriveRequestDeliveryId } from "@stanley2058/lilac-event-bus/request-delivery-id";
import { captureError } from "@stanley2058/lilac-utils/error-capture";
import {
  RetryBudget,
  retryTemporary,
  type RetryClock,
} from "@stanley2058/lilac-utils/retry-temporary";
import path from "node:path";

import { Panic, Result, TaggedError, type Result as ResultType } from "better-result";

import { buildGeneratedMessage } from "@stanley2058/lilac-agent/generated-message";
import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import {
  busMessagesV2Schema,
  type BusMessageV2,
  type DecodedLilacMessageForTopic,
  type DeliveryDisposition,
  type EventDeliveryDoneError,
  type EventDeliveryStartFailed,
  type EventDeliveryStopFailed,
  type EventPublishContractInvalid,
  type EventPublishTransportFailed,
  type EventFetchContractInvalid,
  type EventFetchTransportFailed,
  type FetchOptions,
  type EventTopicOperationFailed,
  type EventTopicOperationUnsupported,
  type EventBusFailure,
  isEventBusUnavailable,
  repeatWhileUnavailable,
  waitToRepeat,
  lilacEventTypes,
  outReqTopic,
  type LilacBus,
} from "@stanley2058/lilac-event-bus";
import {
  createLogger,
  errorCode,
  formatTaggedErrorForLog,
  isPanic,
  isTemporarySqliteFailure,
  type DurableResolvedModelRequest,
} from "@stanley2058/lilac-utils";

import {
  adaptToolResultToHost,
  captureToolOperation,
  preserveToolPanic,
} from "@stanley2058/lilac-utils/tool-result-adapters";
import {
  captureTemporaryStoreFailure,
  DurableWorkflowStore,
  isTemporaryWorkflowStoreFailure,
  type DurableWorkflowReadError,
  type WorkflowRequestTerminalReceipt,
  workflowPromptDeliveryId,
} from "./durable-workflow-store";
import {
  canonicalJson,
  canonicalJsonSha256,
  sha256,
  validateWorkflowArgsUnchecked,
  WORKFLOW_RUNTIME_VERSION,
} from "./workflow-definition";
import {
  type JsonValue,
  type WorkflowOperation,
  type WorkflowArtifactReference,
  type WorkflowOperationState,
  type WorkflowRevision,
  type WorkflowRun,
  type WorkflowUsage,
  type WorkflowWait,
} from "./workflow-domain";
import {
  startWorkflowSandbox,
  type WorkflowSandboxCall,
  type WorkflowSandboxRun,
  type WorkflowSandboxFailed,
} from "./workflow-sandbox";
import {
  compileWorkflowSourceResult,
  type CompiledWorkflowSource,
} from "./workflow-source-compiler";
import {
  readWorkflowSourceArtifact,
  readWorkflowValueArtifact,
  WORKFLOW_INLINE_VALUE_BYTES,
  WorkflowArtifactIoFailed,
  writeWorkflowValueArtifact,
} from "./workflow-artifact-store";
import {
  workflowRequestPolicyIdentityProjection,
  type WorkflowRequestPolicy,
} from "./workflow-request-authority";
import { type ResolvedWorkflowAgentInput } from "./workflow-operation-policy";
import { formatWorkflowErrorForLog } from "./workflow-error-log";
import { sendPendingCancellations } from "./workflow-run-cancel";
import { workflowConsumerId } from "./workflow-consumer-id";

const WORKFLOW_LEASE_STALE_MS = 60_000;
const WORKFLOW_LEASE_HEARTBEAT_MS = 20_000;
const WORKFLOW_REQUEST_LEASE_STALE_MS = 30_000;
const USAGE_PUBLICATION_INTERVAL_MS = 1_000;

async function cancelWorkflowSandboxForEngineHost(sandbox: WorkflowSandboxRun): Promise<void> {
  const cancelled: ResultType<void, WorkflowSandboxFailed> = await sandbox.cancel();
  adaptToolResultToHost(cancelled);
}

type AgentRequestResult = {
  state: "resolved" | "failed" | "cancelled" | "timed_out";
  output: string;
  detail: string | null;
  usage: WorkflowUsage | null;
  source?: "receipt" | "terminal_receipt" | "terminal_without_receipt";
  /** Set when the engine could not follow the agent. It says nothing about the agent. */
  interruption?: WorkflowExecutionFailed;
};

class WorkflowExecutionFailed extends TaggedError("WorkflowExecutionFailed")<{
  readonly message: string;
  /** Whether the same work can succeed later, so that it must not decide how a step or a run ends. */
  readonly temporary: boolean;
}> {}

type WorkflowExecutionResult<T> = ResultType<T, WorkflowExecutionFailed>;

/** What `spawn` reports while the host has no room for another process. */
const TEMPORARY_SPAWN_FAILURES = new Set(["EAGAIN", "EMFILE", "ENFILE", "ENOMEM"]);

function isTemporaryFailure(error: Error): boolean {
  if (error instanceof WorkflowExecutionFailed || error instanceof WorkflowArtifactIoFailed)
    return error.temporary;
  if (isTemporaryWorkflowStoreFailure(error)) return true;
  return TEMPORARY_SPAWN_FAILURES.has(errorCode(error) ?? "");
}

function workflowExecutionFailure(cause: Error | string): WorkflowExecutionFailed {
  if (typeof cause === "string")
    return new WorkflowExecutionFailed({ message: cause, temporary: false });
  return new WorkflowExecutionFailed({
    message: boundedError(cause),
    temporary: isTemporaryFailure(cause),
  });
}

function signalWorkflowExecutionFailureToHost(result: WorkflowExecutionResult<void>): void {
  adaptToolResultToHost(result);
}

function captureStoreCall<T>(run: () => Awaited<T>): WorkflowExecutionResult<T> {
  return captureToolOperation<T, WorkflowExecutionFailed>({
    run,
    fallback: "Opaque workflow store failure",
    mapError: workflowExecutionFailure,
  });
}

async function captureWorkflowExternal<T>(
  operation: () => Promise<T>,
): Promise<WorkflowExecutionResult<T>> {
  const [settled] = await Promise.allSettled([(async () => await operation())()]);
  if (settled.status === "rejected") {
    if (isPanic(settled.reason)) preserveToolPanic(settled.reason);
    const cause =
      settled.reason instanceof Error
        ? settled.reason
        : new Error("Opaque workflow operation failure");
    return Result.err(workflowExecutionFailure(cause));
  }
  return Result.ok(settled.value);
}

type ResolvedAgentSelection = {
  model: string;
  reasoning: NonNullable<ResolvedWorkflowAgentInput["options"]["reasoning"]> | null;
  request: DurableResolvedModelRequest;
};

type DurableAgentFallback = NonNullable<DurableResolvedModelRequest["fallbacks"]>[number];

const TERMINAL_RECEIPT_WAIT_MS = 250;
const IDLE_CANCEL_QUIESCENCE_WAIT_MS = 10_000;
const UNAVAILABLE_RETRY_MS = 1_000;
const STORAGE_RETRY_LIMIT_MS = 15_000;

type ActiveRun = {
  controller: AbortController;
  sandbox: WorkflowSandboxRun;
  promise: Promise<void>;
  nextHeartbeatAt: number;
};

type RequestEvent = DecodedLilacMessageForTopic<"evt.request">;

type WorkflowEventSubscription = {
  readonly done: Promise<ResultType<void, EventDeliveryDoneError>>;
  stop(): Promise<ResultType<void, EventDeliveryStopFailed>>;
};

export class WorkflowWakeDeliveryFailed extends TaggedError("WorkflowWakeDeliveryFailed")<{
  readonly message: string;
}> {}

export class WorkflowOutputDeliveryFailed extends TaggedError("WorkflowOutputDeliveryFailed")<{
  readonly message: string;
}> {}

export type WorkflowEventDeliveryError = WorkflowWakeDeliveryFailed | WorkflowOutputDeliveryFailed;

export function applyWorkflowEventDeliveryPolicy(
  error: WorkflowEventDeliveryError,
): DeliveryDisposition {
  switch (error._tag) {
    case "WorkflowWakeDeliveryFailed":
    case "WorkflowOutputDeliveryFailed":
      return "park-pending";
  }
}

class WorkflowReconciliationFetchFailed extends TaggedError("WorkflowReconciliationFetchFailed")<{
  readonly kind: "transport" | "contract";
  readonly topic: string;
  readonly cursor?: string;
  readonly message: string;
}> {}

export class WorkflowTimerTickFailed extends TaggedError("WorkflowTimerTickFailed")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

class WorkflowTerminalReceiptMissing extends TaggedError("WorkflowTerminalReceiptMissing")<{
  readonly requestId: string;
  readonly message: string;
}> {}

export class WorkflowTerminalReceiptAdoptionFailed extends TaggedError(
  "WorkflowTerminalReceiptAdoptionFailed",
)<{
  readonly cause: unknown;
  readonly message: string;
}> {}

class WorkflowTerminalReceiptReconciliationFailed extends TaggedError(
  "WorkflowTerminalReceiptReconciliationFailed",
)<{
  readonly message: string;
  readonly temporary?: boolean;
}> {}

class WorkflowIdleCancellationPublishFailed extends TaggedError(
  "WorkflowIdleCancellationPublishFailed",
)<{
  readonly cause: EventPublishContractInvalid | EventPublishTransportFailed;
  readonly message: string;
}> {}

function toWorkflowReconciliationFetchFailed(
  error: EventFetchContractInvalid | EventFetchTransportFailed,
): WorkflowReconciliationFetchFailed {
  switch (error._tag) {
    case "EventFetchTransportFailed":
      return new WorkflowReconciliationFetchFailed({
        kind: "transport",
        topic: error.topic,
        message: `Workflow reconciliation could not fetch ${error.topic}`,
      });
    case "EventFetchContractInvalid":
      return new WorkflowReconciliationFetchFailed({
        kind: "contract",
        topic: error.topic,
        cursor: error.cursor,
        message: `Workflow reconciliation rejected an invalid ${error.topic} event at ${error.cursor}`,
      });
  }
}

function toWorkflowTerminalReceiptReconciliationFailed(
  error: DurableWorkflowReadError,
): WorkflowTerminalReceiptReconciliationFailed {
  switch (error._tag) {
    case "UnsupportedVersion":
    case "MalformedSerialization":
    case "CorruptPersistedFields":
      return new WorkflowTerminalReceiptReconciliationFailed({
        message: `Workflow terminal receipt is corrupt: ${error.message}`,
      });
    case "DurableWorkflowSqliteDriverFailure":
      return new WorkflowTerminalReceiptReconciliationFailed({
        message: `Workflow terminal receipt could not be read: ${error.message}`,
        temporary: isTemporaryWorkflowStoreFailure(error),
      });
  }
}

function eventDeliveryDoneDetail(label: string, error: EventDeliveryDoneError): string {
  switch (error._tag) {
    case "EventDeliveryTransportFailed":
      return `${label} delivery failed during ${error.operation}`;
    case "EventDeliveryStopped":
      return `${label} delivery stopped: ${error.reason}`;
    case "EventPostCommitObservationFailed":
      return `${label} delivery post-commit observation failed`;
  }
}

type WorkflowEngineSubscriptionStartError =
  | EventDeliveryStartFailed
  | EventTopicOperationFailed
  | EventTopicOperationUnsupported;

function requireWorkflowEngineSubscriptionStart(
  started: ResultType<WorkflowEventSubscription, WorkflowEngineSubscriptionStartError>,
): WorkflowEventSubscription {
  return adaptToolResultToHost(started);
}

export async function runWorkflowTimerTick(
  operation: () => Promise<void>,
): Promise<ResultType<void, WorkflowTimerTickFailed>> {
  const attempt = await Result.tryPromise({
    try: async () => {
      await operation();
      return Result.ok(undefined);
    },
    catch: captureError,
  });

  if (attempt.isErr()) {
    const cause = attempt.error.cause;
    preserveToolPanic(cause);
    return Result.err(
      new WorkflowTimerTickFailed({
        cause,
        message: `Workflow timer tick failed: ${boundedError(cause)}`,
      }),
    );
  }
  return attempt.value;
}

function fetchWorkflowTerminalReceipt(
  store: DurableWorkflowStore,
  requestId: string,
): ResultType<
  WorkflowRequestTerminalReceipt,
  WorkflowTerminalReceiptMissing | DurableWorkflowReadError
> {
  const receiptResult = store.getWorkflowRequestTerminalReceipt(requestId);
  return receiptResult.andThen((receipt) =>
    receipt
      ? Result.ok(receipt)
      : Result.err(
          new WorkflowTerminalReceiptMissing({
            requestId,
            message: "Workflow prompt publication was rejected without a terminal receipt",
          }),
        ),
  );
}

export async function captureWorkflowTerminalReceiptAdoption<T>(
  adopt: () => Promise<T>,
): Promise<ResultType<T, WorkflowTerminalReceiptAdoptionFailed>> {
  const attempt = await Result.tryPromise({
    try: async () => {
      return Result.ok(await adopt());
    },
    catch: captureError,
  });

  if (attempt.isErr()) {
    const cause = attempt.error.cause;
    preserveToolPanic(cause);
    return Result.err(
      new WorkflowTerminalReceiptAdoptionFailed({
        cause,
        message: `Workflow terminal receipt could not be adopted: ${boundedError(cause)}`,
      }),
    );
  }
  return attempt.value;
}

export async function captureWorkflowIdleCancellationPublication(
  bus: LilacBus,
  input: {
    readonly requestId: string;
    readonly sessionId: string;
    readonly dispatchEpoch: string;
  },
): Promise<ResultType<void, WorkflowIdleCancellationPublishFailed>> {
  const published = await bus.publish(
    lilacEventTypes.CmdRequestMessage,
    {
      requestDeliveryId: deriveRequestDeliveryId(
        "workflow-idle-cancel",
        input.requestId,
        input.dispatchEpoch,
      ),
      queue: "interrupt",
      messages: [],
      raw: { cancel: true, cancelQueued: true, workflowDispatchEpoch: input.dispatchEpoch },
    },
    {
      headers: {
        request_id: input.requestId,
        session_id: input.sessionId,
        request_client: "unknown",
        workflow_dispatch_epoch: input.dispatchEpoch,
      },
    },
  );
  return published
    .map(() => undefined)
    .mapError(
      (cause) =>
        new WorkflowIdleCancellationPublishFailed({
          cause,
          message: "Workflow idle cancellation publication failed",
        }),
    );
}

async function stopWorkflowEventSubscription(
  label: string,
  subscription: WorkflowEventSubscription,
): Promise<readonly string[]> {
  const failures: string[] = [];
  const stopped = await subscription.stop();
  stopped.match({
    ok: () => undefined,
    err: (error) => {
      if (!isEventBusUnavailable(error)) failures.push(`${label} stop failed: ${error.message}`);
    },
  });
  const done = await subscription.done;
  done.match({
    ok: () => undefined,
    err: (error) => {
      if (!isEventBusUnavailable(error)) failures.push(eventDeliveryDoneDetail(label, error));
    },
  });
  return failures;
}

function failedAgentRequest(detail: string): AgentRequestResult {
  return { state: "failed", output: "", detail, usage: null };
}

function isTerminalOperation(state: WorkflowOperationState): boolean {
  return ["succeeded", "failed", "cancelled", "timed_out"].includes(state);
}

function operationId(pathValue: string): string {
  return `wfop:${sha256(pathValue).slice(0, 40)}`;
}

export function workflowAgentRequestId(
  runId: string,
  operationIdValue: string,
  attempt: number,
): string {
  return `wfr:${sha256(runId).slice(0, 20)}:${operationIdValue.slice(-20)}:${attempt}`;
}

function agentPrompt(requestId: string, prompt: string, attempt: number): BusMessageV2[] {
  const task = { role: "user" as const, content: prompt };
  if (attempt === 0) return [task];
  const notice = buildGeneratedMessage({
    kind: "restart_notice",
    id: requestId,
    content:
      "The workflow of this task was paused and has resumed, so you start the task again. " +
      "An earlier start was stopped and may have done part of the work already. " +
      "Check the current state before you continue.",
  });
  return busMessagesV2Schema.parse([task, notice]);
}

function boundedError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 16_384);
}

export class WorkflowEngine {
  private readonly logger = createLogger({ module: "workflow-engine" });
  private readonly workerId = `workflow-engine:${process.pid}:${crypto.randomUUID()}`;
  private readonly active = new Map<string, ActiveRun>();
  /** Runs that failed before their sandbox started and still have to be announced. */
  private readonly finishing = new Set<Promise<void>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopping = false;
  private shutdown = new AbortController();
  private readonly waiters = new Set<() => void>();
  private leaseTimer: ReturnType<typeof setInterval> | null = null;
  private readonly ownedClaims = new Map<string, AbortController>();
  private wakeSubscription: WorkflowEventSubscription | null = null;
  private lifecycleSubscription: WorkflowEventSubscription | null = null;
  /** What each waiting agent does with an event of its request. */
  private readonly lifecycleListeners = new Map<string, (event: RequestEvent) => void>();
  private tickPromise: Promise<void> | null = null;
  /** When each run last published its usage, and the last operation that came too soon after it. */
  private readonly usagePublications = new Map<
    string,
    { publishedAt: number; skippedOperationId: string | null }
  >();

  constructor(
    private readonly input: {
      bus: LilacBus;
      store: DurableWorkflowStore;
      dataDir: string;
      blobStore: BlobStore;
      subscriptionId: string;
      now?: () => number;
      pollMs?: number;
      runClaimHeartbeatMs?: number;
      receiptPollMs?: number;
      unavailableRetryMs?: number;
      retryClock?: RetryClock;
      loadSnapshot?: (revision: WorkflowRevision) => Promise<string>;
      compileSource?: (source: string, sourceSha256: string) => CompiledWorkflowSource;
      beforePromptPublication?: (input: {
        requestId: string;
        runId: string;
        operationId: string;
        dispatchEpoch: string;
        runOwnerId: string;
      }) => Promise<void>;
      createDispatchEpoch?: () => string;
      reportFatalError?: (error: Error) => void;
      recordDisruption?: (
        sessionId: string,
        key: string,
        text: string,
      ) => ResultType<void, Error & { readonly code: string }>;
      validateAgentSelection?: (input: {
        profile: string;
        model?: string;
        reasoning?: ResolvedWorkflowAgentInput["options"]["reasoning"];
        options?: ResolvedWorkflowAgentInput["options"]["options"];
      }) => void | ResolvedAgentSelection | Promise<void | ResolvedAgentSelection>;
      resolveAgentFallbacks?: (input: {
        profile: string;
        model?: string;
        reasoning?: ResolvedWorkflowAgentInput["options"]["reasoning"];
      }) => readonly DurableAgentFallback[] | Promise<readonly DurableAgentFallback[]>;
      dispatchAgentRequest?: (input: {
        run: WorkflowRun;
        revision: WorkflowRevision;
        operation: WorkflowOperation;
        prompt: string;
        profile: string;
        model?: string;
        reasoning?: ResolvedWorkflowAgentInput["options"]["reasoning"];
        policy: WorkflowRequestPolicy;
        requestId: string;
        agentCwd: string;
        signal: AbortSignal;
        reconcile: boolean;
        dispatchEpoch: string;
        sessionId: string;
        publishRequest: boolean;
      }) => Promise<AgentRequestResult>;
    },
  ) {}

  async start(): Promise<void> {
    this.stopping = false;
    this.shutdown = new AbortController();
    this.lifecycleSubscription = requireWorkflowEngineSubscriptionStart(
      await this.startLifecycleSubscription(),
    );
    this.wakeSubscription = this.superviseSubscription(
      requireWorkflowEngineSubscriptionStart(await this.startWakeSubscription()),
    );
    const blockedRuns = this.input.store.listRuns({ state: "blocked", limit: 1_000 });
    const blocked = adaptToolResultToHost(blockedRuns);
    for (const run of blocked) {
      const reconciliation = this.input.store.getManualReconciliationDetail(run.runId);
      if (adaptToolResultToHost(reconciliation)) continue;
      this.input.store.transitionRun({
        runId: run.runId,
        from: "blocked",
        to: "queued",
        now: this.now(),
        detail: "Replaying durable workflow wait after restart",
      });
    }
    this.leaseTimer = setInterval(() => {
      for (const [runId, controller] of this.ownedClaims) {
        if (this.input.store.refreshRunClaim(runId, this.workerId, this.now())) continue;
        controller.abort("workflow lease lost");
        this.ownedClaims.delete(runId);
      }
    }, this.input.runClaimHeartbeatMs ?? WORKFLOW_LEASE_HEARTBEAT_MS);
    this.leaseTimer.unref?.();
    await this.tickUnlessRefused();
    this.timer = setInterval(() => {
      void runWorkflowTimerTick(() => this.requestTick()).then((tick) => {
        tick.match({
          ok: () => undefined,
          err: (error) =>
            this.logger.error("Workflow timer tick failed", {
              ...formatTaggedErrorForLog(error),
            }),
        });
      });
    }, this.input.pollMs ?? 250);
    this.timer.unref?.();
  }

  /** The timer ticks again soon, so a database that refuses one tick must not end Core. */
  private async tickUnlessRefused(): Promise<void> {
    const ticked = await captureTemporaryStoreFailure(() => this.requestTick());
    ticked.match({
      ok: () => undefined,
      err: (error) => this.logger.error("Workflow tick failed", formatTaggedErrorForLog(error)),
    });
  }

  /**
   * Starts at the watermark, because the topic holds every request so far. A request that ended before
   * has a durable receipt.
   */
  private async startLifecycleSubscription(): Promise<
    ResultType<WorkflowEventSubscription, WorkflowEngineSubscriptionStartError>
  > {
    const watermark = await this.input.bus.getTopicWatermark("evt.request");
    const started = await watermark.andThenAsync((cursor) => this.subscribeLifecycle(cursor));
    return started.map((subscription) => this.superviseSubscription(subscription));
  }

  private superviseSubscription(
    subscription: WorkflowEventSubscription,
  ): WorkflowEventSubscription {
    void this.reportSubscriptionEnd(subscription);
    return subscription;
  }

  private async reportSubscriptionEnd(subscription: WorkflowEventSubscription): Promise<void> {
    const [ended] = await Promise.allSettled([subscription.done]);
    if (this.stopping) return;
    if (ended.status === "rejected") {
      const { reason } = ended;
      this.input.reportFatalError?.(
        reason instanceof Error ? reason : new Error("Opaque workflow delivery defect"),
      );
      return;
    }
    ended.value.match({
      ok: () => undefined,
      err: (error) => this.input.reportFatalError?.(error),
    });
  }

  /** One reader for all agents, because each tail holds a connection. */
  private subscribeLifecycle(
    cursor: string | null,
  ): Promise<ResultType<WorkflowEventSubscription, EventDeliveryStartFailed>> {
    return this.input.bus.subscribeTopic(
      "evt.request",
      {
        mode: "tail",
        offset: cursor ? { type: "cursor", cursor } : { type: "begin" },
        batch: { maxWaitMs: 100 },
      },
      async (event): Promise<ResultType<void, never>> => {
        const requestId = event.headers?.request_id;
        if (requestId && !this.stopping) this.lifecycleListeners.get(requestId)?.(event);
        return Result.ok(undefined);
      },
      () => "commit",
    );
  }

  private startWakeSubscription(): Promise<
    ResultType<WorkflowEventSubscription, EventDeliveryStartFailed>
  > {
    return this.input.bus.subscribeTopic(
      "evt.workflow",
      {
        mode: "fanout",
        subscriptionId: this.input.subscriptionId,
        consumerId: workflowConsumerId(this.input.subscriptionId),
        batch: { maxWaitMs: 500 },
      },
      async (): Promise<ResultType<void, WorkflowWakeDeliveryFailed>> => {
        if (this.stopping) {
          return Result.err(
            new WorkflowWakeDeliveryFailed({
              message: "Workflow engine is stopping before the durable wake can be handled",
            }),
          );
        }
        for (const notify of this.waiters) notify();
        await this.tickUnlessRefused();
        return Result.ok(undefined);
      },
      applyWorkflowEventDeliveryPolicy,
    );
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.shutdown.abort();
    if (this.leaseTimer) clearInterval(this.leaseTimer);
    this.leaseTimer = null;
    for (const controller of this.ownedClaims.values()) controller.abort("shutdown");
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const failures: unknown[] = [];
    const stopSubscription = async (
      label: string,
      subscription: WorkflowEventSubscription | null,
    ): Promise<void> => {
      if (!subscription) return;
      const [settled] = await Promise.allSettled([
        stopWorkflowEventSubscription(label, subscription),
      ]);
      if (settled.status === "rejected") failures.push(settled.reason);
      else failures.push(...settled.value);
    };
    await stopSubscription("workflow wake", this.wakeSubscription);
    this.wakeSubscription = null;
    if (this.tickPromise) {
      const settled = await Promise.allSettled([this.tickPromise]);
      if (settled[0]?.status === "rejected") failures.push(settled[0].reason);
    }
    const active = [...this.active.values()];
    for (const run of active) run.controller.abort("shutdown");
    const cancellations = await Promise.allSettled(
      active.map((run) =>
        Promise.resolve().then(() => cancelWorkflowSandboxForEngineHost(run.sandbox)),
      ),
    );
    for (const cancellation of cancellations) {
      if (cancellation.status === "rejected") failures.push(cancellation.reason);
    }
    await Promise.allSettled([...active.map((run) => run.promise), ...this.finishing]);
    this.active.clear();
    await stopSubscription("workflow lifecycle", this.lifecycleSubscription);
    this.lifecycleSubscription = null;
    if (failures.length > 0) {
      adaptToolResultToHost(
        Result.err(
          workflowExecutionFailure(
            `Workflow engine stop failed while cancelling active work: ${failures.map(boundedError).join("; ")}`,
          ),
        ),
      );
    }
  }

  private waitForWake(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.waiters.delete(finish);
        unsubscribe();
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const unsubscribe = this.input.store.subscribeChanges(finish);
      const timer = setTimeout(finish, 5_000);
      timer.unref?.();
      this.waiters.add(finish);
      signal.addEventListener("abort", finish, { once: true });
      if (signal.aborted) finish();
    });
  }

  private now(): number {
    return this.input.now?.() ?? Date.now();
  }

  /** Returns the last failure only when it is final, the engine stops, or `ended` holds. */
  private repeatWhileUnavailable<T, E extends EventBusFailure>(
    operation: () => Promise<ResultType<T, E>>,
    ended?: () => boolean,
  ): Promise<ResultType<T, E>> {
    return repeatWhileUnavailable(operation, {
      signal: this.shutdown.signal,
      ended,
      maxDelayMs: this.unavailableRetryMs,
    });
  }

  private async repeatWhile<T, E extends Error>(
    isTemporary: (error: E) => boolean,
    operation: () => Promise<ResultType<T, E>>,
    ended: () => boolean,
  ): Promise<ResultType<T, E>> {
    for (let failures = 1; ; failures += 1) {
      const attempted = await operation();
      const failed = attempted.match({ ok: () => false, err: isTemporary });
      if (!failed || this.stopping || ended()) return attempted;
      await waitToRepeat(failures, this.shutdown.signal, this.unavailableRetryMs);
      if (this.stopping || ended()) return attempted;
    }
  }

  private async loadValue(
    reference: WorkflowArtifactReference,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<WorkflowExecutionResult<JsonValue>> {
    const loaded = await this.repeatWhile(
      isTemporaryFailure,
      () => readWorkflowValueArtifact({ blobStore: this.input.blobStore, reference, maxBytes }),
      () => signal.aborted,
    );
    return loaded.mapError((error) => workflowExecutionFailure(error));
  }

  private async storeValue(
    run: WorkflowRun,
    step: string,
    value: JsonValue,
    maxBytes: number,
    signal: AbortSignal | undefined,
  ): Promise<WorkflowExecutionResult<WorkflowArtifactReference>> {
    const stored = await this.repeatWhile(
      isTemporaryFailure,
      () =>
        writeWorkflowValueArtifact({
          blobStore: this.input.blobStore,
          workflowStore: this.input.store,
          value,
          maxBytes,
        }),
      () => signal?.aborted === true,
    );
    return stored.match<Promise<WorkflowExecutionResult<WorkflowArtifactReference>>>({
      ok: async (reference) => Result.ok(reference),
      err: async (error) => {
        if (error instanceof WorkflowArtifactIoFailed && error.code === "WORKFLOW_UPLOAD_DEADLINE")
          await this.reportExpiredUpload(run, step, error.message, signal);
        return Result.err(workflowExecutionFailure(error));
      },
    });
  }

  private async reportExpiredUpload(
    run: WorkflowRun,
    step: string,
    detail: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const { recordDisruption } = this.input;
    const sessionId = run.origin.sessionId;
    if (!sessionId || !recordDisruption || this.stopping || signal?.aborted) return;
    const key = `workflow:${run.runId}:${step}`;
    const text = `Workflow ${run.runId}, ${step}. ${detail}`;
    // The run still holds its slot until the original upload failure reaches the workflow store.
    const budget = new RetryBudget(this.input.retryClock, STORAGE_RETRY_LIMIT_MS);
    const stop = signal ? AbortSignal.any([this.shutdown.signal, signal]) : this.shutdown.signal;
    const cancel = () => budget.cancel();
    using cleanup = new DisposableStack();
    stop.addEventListener("abort", cancel, { once: true });
    cleanup.defer(() => stop.removeEventListener("abort", cancel));
    const notice = await retryTemporary(
      budget,
      async () => recordDisruption(sessionId, key, text),
      (error) => (isTemporarySqliteFailure(error) ? 0 : null),
    );
    if (notice.isErr())
      this.logger.error("Workflow expiry notice was not saved", {
        runId: run.runId,
        step,
        code: notice.error.code,
      });
  }

  /** Announces what the store already holds. */
  private readonly publish: LilacBus["publish"] = (type, data, options) =>
    this.repeatWhileUnavailable(() => this.input.bus.publish(type, data, options));

  /** Skips what Redis cannot take once the run is paused, cancelled or lost, so that the run can end. */
  private async announceWhileActive(
    signal: AbortSignal | undefined,
    send: () => Promise<
      ResultType<unknown, EventPublishContractInvalid | EventPublishTransportFailed>
    >,
  ): Promise<void> {
    const ended = (): boolean => signal?.aborted === true;
    const sent = await this.repeatWhileUnavailable(send, ended);
    const skipped = ended() && sent.match({ ok: () => false, err: isEventBusUnavailable });
    if (!skipped) adaptToolResultToHost(sent);
  }

  private get unavailableRetryMs(): number {
    return this.input.unavailableRetryMs ?? UNAVAILABLE_RETRY_MS;
  }

  private requestTick(): Promise<void> {
    this.tickPromise ??= this.tick().finally(() => {
      this.tickPromise = null;
    });
    return this.tickPromise;
  }

  private async drainCancellations(): Promise<void> {
    for (const error of await sendPendingCancellations(this.input.store, this.input.bus)) {
      this.logger.error("Workflow cancellation publication failed", formatTaggedErrorForLog(error));
    }
  }

  private async drainCancellationsOrLog(): Promise<void> {
    const drained = await captureWorkflowExternal(() => this.drainCancellations());
    drained.match({
      ok: () => undefined,
      err: (error) =>
        this.logger.error("Workflow cancellations were not read", formatTaggedErrorForLog(error)),
    });
  }

  private async tick(): Promise<void> {
    if (this.stopping) return;
    await this.drainCancellations();
    const cancellations: Promise<void>[] = [];
    for (const [runId, active] of this.active) {
      const runResult = this.input.store.getRun(runId);
      const run = adaptToolResultToHost(runResult);
      if (!run || run.state === "cancelled" || run.state === "paused") {
        active.controller.abort(run?.state ?? "run_missing");
        cancellations.push(
          Promise.resolve().then(() => cancelWorkflowSandboxForEngineHost(active.sandbox)),
        );
      } else if (run.state !== "running" || run.claimedBy !== this.workerId) {
        active.controller.abort("workflow lease lost");
        cancellations.push(
          Promise.resolve().then(() => cancelWorkflowSandboxForEngineHost(active.sandbox)),
        );
      } else {
        const now = this.now();
        if (now < active.nextHeartbeatAt) continue;
        if (!this.input.store.refreshRunClaim(runId, this.workerId, now)) {
          active.controller.abort("workflow lease lost");
          cancellations.push(
            Promise.resolve().then(() => cancelWorkflowSandboxForEngineHost(active.sandbox)),
          );
          continue;
        }
        active.nextHeartbeatAt =
          now + (this.input.runClaimHeartbeatMs ?? WORKFLOW_LEASE_HEARTBEAT_MS);
      }
    }
    const settledCancellations = await Promise.allSettled(cancellations);
    const cancellationFailures = settledCancellations
      .filter((result): result is PromiseRejectedResult => result.status === "rejected")
      .map((result) => result.reason);
    if (cancellationFailures.length > 0) {
      const error = new AggregateError(
        cancellationFailures,
        "One or more workflow cancellations failed",
      );
      this.logger.error(
        "Workflow cancellation reconciliation failed",
        formatWorkflowErrorForLog(error),
      );
    }
    const runningRuns = this.input.store.listRunsWithExpiredClaims({
      staleBefore: this.now() - WORKFLOW_LEASE_STALE_MS,
      limit: 1_000,
    });
    const running = adaptToolResultToHost(runningRuns);
    for (const run of running) {
      await this.claimAndLaunch(run, WORKFLOW_LEASE_STALE_MS);
    }
    const queuedRuns = this.input.store.listRuns({ state: "queued", limit: 1_000 });
    const queued = adaptToolResultToHost(queuedRuns);
    for (const run of queued) {
      await this.claimAndLaunch(run);
    }
  }

  private async claimAndLaunch(run: WorkflowRun, staleAfterMs?: number): Promise<void> {
    if (this.active.has(run.runId) || this.stopping) return;
    const claimedAt = this.now();
    const claimed = this.input.store.tryClaimRun({
      runId: run.runId,
      claimerId: this.workerId,
      now: claimedAt,
      staleAfterMs,
    });
    if (!claimed) return;
    const controller = new AbortController();
    this.ownedClaims.set(claimed.runId, controller);
    const sandboxResult = await this.createSandbox(claimed, controller);
    const sandboxOutcome = sandboxResult.match<
      | { readonly kind: "ok"; readonly sandbox: WorkflowSandboxRun }
      | { readonly kind: "error"; readonly error: WorkflowExecutionFailed }
    >({
      ok: (sandbox) => ({ kind: "ok", sandbox }),
      err: (error) => ({ kind: "error", error }),
    });
    if (sandboxOutcome.kind === "error") {
      return this.settleUnstartedRun(claimed, sandboxOutcome.error);
    }
    const { sandbox } = sandboxOutcome;
    const promise = this.superviseRun(
      claimed.runId,
      this.runSandbox(claimed, sandbox, controller.signal),
    ).finally(() => {
      this.active.delete(claimed.runId);
      this.ownedClaims.delete(claimed.runId);
      this.usagePublications.delete(claimed.runId);
    });
    this.active.set(claimed.runId, {
      controller,
      sandbox,
      promise,
      nextHeartbeatAt: claimedAt + (this.input.runClaimHeartbeatMs ?? WORKFLOW_LEASE_HEARTBEAT_MS),
    });
  }

  /** The announcement can wait for Redis, and the other runs must not wait with it. */
  private settleUnstartedRun(run: WorkflowRun, failure: WorkflowExecutionFailed): void {
    this.ownedClaims.delete(run.runId);
    const settled = this.superviseRun(run.runId, this.failRun(run, failure)).finally(() =>
      this.finishing.delete(settled),
    );
    this.finishing.add(settled);
  }

  /** A temporary failure ends the launch only. */
  private async failRun(run: WorkflowRun, failure: WorkflowExecutionFailed): Promise<void> {
    if (failure.temporary) return signalWorkflowExecutionFailureToHost(Result.err(failure));
    signalWorkflowExecutionFailureToHost(
      await this.finishRun(run, "failed", null, failure.message),
    );
  }

  /** A launch that fails has not ended its run, so the run starts again and replays its journal. */
  private superviseRun(runId: string, work: Promise<void>): Promise<void> {
    return work.catch(async (error: Error) => {
      if (Panic.is(error)) {
        this.input.reportFatalError?.(error);
        return;
      }
      const failure =
        error instanceof Error ? error : new Error("Opaque workflow sandbox run failure");
      this.logger.error("Workflow sandbox run failed", {
        runId,
        ...formatWorkflowErrorForLog(failure),
      });
      await this.releaseRunClaim(runId);
    });
  }

  private async releaseRunClaim(runId: string): Promise<void> {
    // A run that fails at once each time must not start again without a pause.
    await waitToRepeat(Number.POSITIVE_INFINITY, this.shutdown.signal, this.unavailableRetryMs);
    if (this.stopping) return;
    const released = await this.repeatWhile(
      isTemporaryFailure,
      () =>
        captureWorkflowExternal(async () => this.input.store.releaseRunClaim(runId, this.workerId)),
      () => false,
    );
    released.match({
      ok: () => undefined,
      err: (error) =>
        this.logger.error("Workflow claim was not released", formatTaggedErrorForLog(error)),
    });
  }

  private async loadSnapshot(revision: WorkflowRevision): Promise<WorkflowExecutionResult<string>> {
    if (this.input.loadSnapshot)
      return await captureWorkflowExternal(() => this.input.loadSnapshot!(revision));
    return (
      await readWorkflowSourceArtifact({
        blobStore: this.input.blobStore,
        reference: revision.snapshotArtifact,
        maxBytes: revision.limits.maxSourceBytes,
      })
    ).mapError((error) => workflowExecutionFailure(error));
  }

  private async createSandbox(
    run: WorkflowRun,
    launch: AbortController,
  ): Promise<WorkflowExecutionResult<WorkflowSandboxRun>> {
    const loadedRevision = this.input.store
      .getRevision(run.revisionId)
      .mapError((error) => workflowExecutionFailure(error));
    if (loadedRevision.isErr()) return Result.err(loadedRevision.error);
    const revision = loadedRevision.value;
    if (!revision) {
      return Result.err(workflowExecutionFailure(`Workflow revision not found: ${run.revisionId}`));
    }
    const initialIntegrity = this.assertPersistedIntegrity(run, revision);
    if (initialIntegrity.isErr()) return Result.err(initialIntegrity.error);
    if (revision.runtimeVersion !== WORKFLOW_RUNTIME_VERSION) {
      return Result.err(
        workflowExecutionFailure(`Unsupported workflow runtime: ${revision.runtimeVersion}`),
      );
    }

    const loadedSource = await this.loadSnapshot(revision);
    if (loadedSource.isErr()) return Result.err(loadedSource.error);
    const source = loadedSource.value;
    const finalIntegrity = this.assertPersistedIntegrity(run, revision);
    if (finalIntegrity.isErr()) return Result.err(finalIntegrity.error);

    const compilation = this.input.compileSource
      ? await captureWorkflowExternal(() =>
          Promise.resolve(this.input.compileSource!(source, revision.sourceSha256)),
        )
      : compileWorkflowSourceResult(source, revision.sourceSha256).mapError((error) =>
          workflowExecutionFailure(error),
        );
    if (compilation.isErr()) return Result.err(compilation.error);
    const compiled = compilation.value;
    const dispatched = captureStoreCall(() => this.input.store.listDispatchedAgents(run.runId));
    if (dispatched.isErr()) return Result.err(dispatched.error);
    const semaphore = new Semaphore(revision.resources.agents.maxConcurrent, dispatched.value);
    return await captureWorkflowExternal(() =>
      Promise.resolve(
        startWorkflowSandbox({
          source: compiled.source,
          callSites: compiled.callSites,
          args: run.args,
          signal: launch.signal,
          onCall: (call) => this.answerCall(run.runId, revision, call, semaphore, launch),
        }),
      ),
    );
  }

  private assertPersistedIntegrity(
    run: WorkflowRun,
    revision: WorkflowRevision,
  ): WorkflowExecutionResult<void> {
    if (revision.revisionId.startsWith("wfr:")) {
      const expectedRevisionId = `wfr:${canonicalJsonSha256({
        canonicalProjectId: revision.canonicalProjectId,
        canonicalWorkspaceRoot: revision.canonicalWorkspaceRoot,
        scope: revision.scope,
        normalizedPath: revision.normalizedPath,
        sourceSha256: revision.sourceSha256,
        inputSchemaSha256: revision.inputSchemaSha256,
        resourcePolicySha256: revision.resourcePolicySha256,
        runtimeVersion: revision.runtimeVersion,
      })}`;
      if (revision.revisionId !== expectedRevisionId) {
        return Result.err(
          workflowExecutionFailure("Persisted workflow revision identity hash mismatch"),
        );
      }
    }
    if (canonicalJsonSha256(revision.inputSchema) !== revision.inputSchemaSha256) {
      return Result.err(workflowExecutionFailure("Persisted workflow input schema hash mismatch"));
    }
    if (
      canonicalJsonSha256({ resources: revision.resources, limits: revision.limits }) !==
      revision.resourcePolicySha256
    ) {
      return Result.err(
        workflowExecutionFailure("Persisted workflow resource policy hash mismatch"),
      );
    }
    const args = validateWorkflowArgsUnchecked({
      inputSchema: revision.inputSchema,
      args: run.args,
      maxInputBytes: revision.limits.maxInputBytes,
    });
    const validatedArgs = args.match<
      | { readonly kind: "ok"; readonly value: JsonValue }
      | { readonly kind: "error"; readonly error: WorkflowExecutionFailed }
    >({
      ok: (value) => ({ kind: "ok", value }),
      err: (error) => ({ kind: "error", error: workflowExecutionFailure(error) }),
    });
    if (validatedArgs.kind === "error") return Result.err(validatedArgs.error);
    if (
      canonicalJsonSha256(validatedArgs.value) !== run.argsSha256 ||
      canonicalJsonSha256(run.inputSchemaSnapshot) !== revision.inputSchemaSha256
    ) {
      return Result.err(workflowExecutionFailure("Persisted workflow invocation hash mismatch"));
    }
    if (
      run.origin.projectCwd !== revision.canonicalWorkspaceRoot ||
      path.resolve(run.origin.projectCwd) !== revision.canonicalWorkspaceRoot
    ) {
      return Result.err(
        workflowExecutionFailure(
          "Persisted workflow project cwd does not match its approved revision",
        ),
      );
    }
    return Result.ok(undefined);
  }

  private async runSandbox(
    run: WorkflowRun,
    sandbox: WorkflowSandboxRun,
    signal: AbortSignal,
  ): Promise<void> {
    const fail = async (failure: WorkflowExecutionFailed): Promise<void> => {
      if (this.stopping) return;
      const currentResult = this.input.store.getRun(run.runId);
      const current = adaptToolResultToHost(currentResult);
      if (!current || current.state === "cancelled" || current.state === "paused") return;
      await this.failRun(run, failure);
    };
    const started = await captureWorkflowExternal(() =>
      this.publishRun(run, "running", "queued", signal),
    );
    const startError = started.match({ ok: () => null, err: (error) => error });
    if (startError) return await fail(startError);
    const sandboxResult = await sandbox.result;
    if (signal.reason instanceof WorkflowExecutionFailed) return await fail(signal.reason);
    const sandboxOutcome = sandboxResult.match<
      | { readonly kind: "ok"; readonly value: JsonValue }
      | { readonly kind: "error"; readonly error: WorkflowExecutionFailed }
    >({
      ok: (value) => ({ kind: "ok", value }),
      err: (error) => ({ kind: "error", error: workflowExecutionFailure(error) }),
    });
    if (sandboxOutcome.kind === "error") return await fail(sandboxOutcome.error);
    if (signal.aborted || this.stopping) return;
    const revisionResult = this.input.store.getRevision(run.revisionId);
    const revisionOutcome = revisionResult.match<
      | { readonly kind: "ok"; readonly revision: WorkflowRevision | null }
      | { readonly kind: "error"; readonly error: WorkflowExecutionFailed }
    >({
      ok: (revision) => ({ kind: "ok", revision }),
      err: (error) => ({ kind: "error", error: workflowExecutionFailure(error) }),
    });
    if (revisionOutcome.kind === "error") return await fail(revisionOutcome.error);
    const { revision } = revisionOutcome;
    if (!revision) return await fail(workflowExecutionFailure("Workflow revision disappeared"));
    if (
      Buffer.byteLength(canonicalJson(sandboxOutcome.value), "utf8") >
      revision.limits.maxResultBytes
    ) {
      return await fail(
        workflowExecutionFailure(`Workflow result exceeds ${revision.limits.maxResultBytes} bytes`),
      );
    }
    signalWorkflowExecutionFailureToHost(
      await this.finishRun(run, "succeeded", sandboxOutcome.value, "Workflow completed"),
    );
  }

  /**
   * The program must not hear of a temporary failure, because it would decide by it how the run goes on. Its launch ends
   * instead, and the next one replays the call.
   */
  private async answerCall(
    runId: string,
    revision: WorkflowRevision,
    call: WorkflowSandboxCall,
    semaphore: Semaphore,
    launch: AbortController,
  ): Promise<WorkflowExecutionResult<JsonValue>> {
    return await this.endLaunchWithTemporaryFailure(launch, () =>
      this.handleCall(runId, revision, call, semaphore, launch),
    );
  }

  private async endLaunchWithTemporaryFailure(
    launch: AbortController,
    operation: () => Promise<WorkflowExecutionResult<JsonValue>>,
  ): Promise<WorkflowExecutionResult<JsonValue>> {
    const captured = await captureWorkflowExternal(operation);
    return captured
      .andThen((answered) => answered)
      .mapError((error) => {
        if (error.temporary) launch.abort(error);
        return error;
      });
  }

  /** An agent can still work after a temporary failure, so its launch has to end before another one gets its place. */
  private runAgentInPlace(
    semaphore: Semaphore,
    launch: AbortController,
    dispatch: () => Promise<WorkflowExecutionResult<JsonValue>>,
    reservedId?: string,
  ): Promise<WorkflowExecutionResult<JsonValue>> {
    return semaphore.use(() => this.endLaunchWithTemporaryFailure(launch, dispatch), reservedId);
  }

  private async handleCall(
    runId: string,
    revision: WorkflowRevision,
    call: WorkflowSandboxCall,
    semaphore: Semaphore,
    launch: AbortController,
  ): Promise<WorkflowExecutionResult<JsonValue>> {
    const { signal } = launch;
    const runResult = this.input.store.getRun(runId);
    const runOutcome = runResult.match<
      | { readonly kind: "ok"; readonly run: WorkflowRun | null }
      | { readonly kind: "error"; readonly error: WorkflowExecutionFailed }
    >({
      ok: (run) => ({ kind: "ok", run }),
      err: (error) => ({ kind: "error", error: workflowExecutionFailure(error) }),
    });
    if (runOutcome.kind === "error") return Result.err(runOutcome.error);
    const { run } = runOutcome;
    if (!run || run.state !== "running" || run.claimedBy !== this.workerId || signal.aborted)
      return Result.err(workflowExecutionFailure("Workflow is not running"));
    if (call.depth > revision.resources.maxNestingDepth) {
      return Result.err(
        workflowExecutionFailure(`Workflow nesting exceeds ${revision.resources.maxNestingDepth}`),
      );
    }
    const id = operationId(call.path);
    const parentOperationId = call.parentPath ? operationId(call.parentPath) : null;
    const decodedCallResult = decodeWorkflowCallInput({
      call,
      canonicalWorkspaceRoot: revision.canonicalWorkspaceRoot,
    });
    const decodedCallOutcome = decodedCallResult.match<
      | { readonly kind: "ok"; readonly call: DecodedWorkflowCallInput }
      | { readonly kind: "error"; readonly error: WorkflowExecutionFailed }
    >({
      ok: (call) => ({ kind: "ok", call }),
      err: (error) => ({ kind: "error", error: workflowExecutionFailure(error) }),
    });
    if (decodedCallOutcome.kind === "error") return Result.err(decodedCallOutcome.error);
    const decodedCall = decodedCallOutcome.call;
    const input = decodedCall.input;
    const inputSha256 = canonicalJsonSha256(input);
    const persistedKind =
      call.kind === "waitForReply" || call.kind === "sleep" ? "wait" : call.kind;
    const existingResult = this.input.store.getOperation(runId, id);
    const existingOutcome = existingResult.match<
      | { readonly kind: "ok"; readonly operation: WorkflowOperation | null }
      | { readonly kind: "error"; readonly error: WorkflowExecutionFailed }
    >({
      ok: (operation) => ({ kind: "ok", operation }),
      err: (error) => ({ kind: "error", error: workflowExecutionFailure(error) }),
    });
    if (existingOutcome.kind === "error") return Result.err(existingOutcome.error);
    const existing = existingOutcome.operation;
    if (existing) {
      if (
        existing.callSiteId !== call.callSiteId ||
        existing.kind !== persistedKind ||
        existing.inputSha256 !== inputSha256
      ) {
        return Result.err(
          workflowExecutionFailure(`Workflow replay diverged at ${call.callSiteId}`),
        );
      }
      if (existing.state === "succeeded") {
        if (existing.resultArtifact) {
          return await this.loadValue(
            existing.resultArtifact,
            revision.limits.maxOperationOutputBytes,
            signal,
          );
        }
        return Result.ok(existing.output);
      }
      if (isTerminalOperation(existing.state)) {
        return Result.err(
          workflowExecutionFailure(existing.error ?? `Cached operation ${existing.state}`),
        );
      }
      if (decodedCall.kind === "waitForReply" || decodedCall.kind === "sleep") {
        return await this.waitDurably(run, revision, existing, decodedCall, signal);
      }
      if (decodedCall.kind === "agent") {
        return await this.runAgentInPlace(
          semaphore,
          launch,
          () => this.dispatchAgentSafely(run, revision, existing, decodedCall.input, signal, true),
          id,
        );
      }
      return await this.completeStructuralOperation(run, revision, existing);
    }

    if (decodedCall.kind === "agent") {
      const options = decodedCall.input.options;
      if (this.input.validateAgentSelection) {
        const validated = await captureWorkflowExternal(() =>
          Promise.resolve(
            this.input.validateAgentSelection!({
              profile: options.profile,
              ...(options.model ? { model: options.model } : {}),
              ...(options.reasoning ? { reasoning: options.reasoning } : {}),
              ...(options.options ? { options: options.options } : {}),
            }),
          ),
        );
        const validationError = validated.match({ ok: () => null, err: (error) => error });
        if (validationError) return Result.err(validationError);
      }
    }
    let parsedLabel: string | null;
    switch (decodedCall.kind) {
      case "agent":
        parsedLabel = decodedCall.input.options.label ?? null;
        break;
      case "waitForReply":
        parsedLabel = decodedCall.input.prompt ?? "Waiting for reply";
        break;
      case "sleep":
        parsedLabel = "Sleeping";
        break;
      case "parallel":
      case "pipeline":
      case "phase":
        parsedLabel = null;
        break;
    }
    const operation: WorkflowOperation = {
      runId,
      operationId: id,
      callSiteId: call.callSiteId,
      parentOperationId,
      phase: call.phase,
      label: parsedLabel,
      kind: persistedKind,
      input,
      inputSha256,
      state: "queued",
      attempt: 0,
      requestId: null,
      output: null,
      resultArtifact: null,
      error: null,
      usage: null,
      claimedBy: null,
      claimedAt: null,
      createdAt: this.now(),
      startedAt: null,
      updatedAt: this.now(),
      terminalAt: null,
    };
    if (decodedCall.kind === "waitForReply" || decodedCall.kind === "sleep") {
      return await this.waitDurably(run, revision, operation, decodedCall, signal);
    }
    if (!this.input.store.createOperation(operation, this.workerId)) {
      if (
        decodedCall.kind === "agent" &&
        this.input.store.aggregateUsage(runId).agentCount >= revision.resources.agents.maxTotal
      ) {
        return Result.err(
          workflowExecutionFailure(
            `Workflow agent total exceeds ${revision.resources.agents.maxTotal}`,
          ),
        );
      }
      return Result.err(workflowExecutionFailure(`Failed to journal workflow operation ${id}`));
    }
    const published = await captureWorkflowExternal(() =>
      this.publishOperation(revision, operation, "queued"),
    );
    const publicationError = published.match({ ok: () => null, err: (error) => error });
    if (publicationError) return Result.err(publicationError);
    if (decodedCall.kind === "agent") {
      return await this.runAgentInPlace(semaphore, launch, () =>
        this.dispatchAgentSafely(run, revision, operation, decodedCall.input, signal, false),
      );
    }
    return await this.completeStructuralOperation(run, revision, operation);
  }

  private async waitDurably(
    run: WorkflowRun,
    revision: WorkflowRevision,
    operation: WorkflowOperation,
    call: Extract<DecodedWorkflowCallInput, { readonly kind: "waitForReply" | "sleep" }>,
    signal: AbortSignal,
  ): Promise<WorkflowExecutionResult<JsonValue>> {
    const waitKind = call.kind === "waitForReply" ? "reply" : "sleep";
    if (!revision.resources.waits.includes(waitKind)) {
      return Result.err(
        workflowExecutionFailure(`Workflow wait is not enabled by resource policy: ${waitKind}`),
      );
    }
    const now = this.now();
    const operationCreatedAt = operation.createdAt;
    const initialWait = this.input.store.getWait(run.runId, operation.operationId);
    const initialWaitOutcome = initialWait.match<
      | { readonly kind: "ok"; readonly wait: WorkflowWait | null }
      | { readonly kind: "error"; readonly error: WorkflowExecutionFailed }
    >({
      ok: (wait) => ({ kind: "ok", wait }),
      err: (error) => ({ kind: "error", error: workflowExecutionFailure(error) }),
    });
    if (initialWaitOutcome.kind === "error") return Result.err(initialWaitOutcome.error);
    let wait = initialWaitOutcome.wait;
    if (!wait) {
      if (call.kind === "waitForReply") {
        const options = call.input;
        const platform = options.platform ?? run.origin.client;
        const channelId = options.channelId ?? run.origin.sessionId;
        if (!platform || !channelId) {
          return Result.err(
            workflowExecutionFailure(
              "waitForReply requires a platform and channelId or an originating session",
            ),
          );
        }
        if (
          platform !== "discord" ||
          platform !== run.origin.client ||
          channelId !== run.origin.sessionId ||
          !run.origin.userId ||
          (options.fromUserId !== undefined && options.fromUserId !== run.origin.userId)
        ) {
          return Result.err(
            workflowExecutionFailure(
              "waitForReply is limited to the authenticated originating Discord session and user",
            ),
          );
        }
        wait = {
          runId: run.runId,
          operationId: operation.operationId,
          state: "pending",
          match: {
            kind: "reply",
            platform,
            channelId,
            messageId: options.messageId ?? null,
            fromUserId: options.fromUserId ?? run.origin.userId,
          },
          matchKey: `${platform}:${channelId}`,
          dueAt: null,
          deadlineAt:
            options.timeoutMs === undefined ? null : operationCreatedAt + options.timeoutMs,
          resolverCursor: null,
          result: null,
          resolvedBy: null,
          claimedBy: null,
          claimedAt: null,
          createdAt: now,
          updatedAt: now,
          resolvedAt: null,
        };
      } else {
        const value = call.input;
        const parsedTimestamp = typeof value === "string" ? Date.parse(value) : null;
        if (typeof value === "string" && !Number.isFinite(parsedTimestamp)) {
          return Result.err(workflowExecutionFailure(`Invalid sleep timestamp: ${value}`));
        }
        let dueAt: number;
        if (typeof value === "string") {
          dueAt = parsedTimestamp ?? now;
        } else if (value >= 100_000_000_000) {
          dueAt = Math.trunc(value);
        } else {
          dueAt = operationCreatedAt + Math.trunc(value);
        }
        wait = {
          runId: run.runId,
          operationId: operation.operationId,
          state: "pending",
          match: { kind: "sleep" },
          matchKey: `sleep:${dueAt}`,
          dueAt,
          deadlineAt: null,
          resolverCursor: null,
          result: null,
          resolvedBy: null,
          claimedBy: null,
          claimedAt: null,
          createdAt: now,
          updatedAt: now,
          resolvedAt: null,
        };
      }
      if (!this.input.store.createOperationAndWait(operation, wait, this.workerId)) {
        const concurrentlyCreatedResult = this.input.store.getWait(
          run.runId,
          operation.operationId,
        );
        const concurrentlyCreatedOutcome = concurrentlyCreatedResult.match<
          | { readonly kind: "ok"; readonly wait: WorkflowWait | null }
          | { readonly kind: "error"; readonly error: WorkflowExecutionFailed }
        >({
          ok: (wait) => ({ kind: "ok", wait }),
          err: (error) => ({ kind: "error", error: workflowExecutionFailure(error) }),
        });
        if (concurrentlyCreatedOutcome.kind === "error") {
          return Result.err(concurrentlyCreatedOutcome.error);
        }
        const concurrentlyCreated = concurrentlyCreatedOutcome.wait;
        if (!concurrentlyCreated) {
          return Result.err(
            workflowExecutionFailure(`Failed to journal workflow wait ${operation.operationId}`),
          );
        }
        wait = concurrentlyCreated;
      }
    } else if (
      (call.kind === "waitForReply" && wait.match.kind !== "reply") ||
      (call.kind === "sleep" && wait.match.kind !== "sleep")
    ) {
      return Result.err(
        workflowExecutionFailure(`Workflow wait replay diverged at ${operation.callSiteId}`),
      );
    }

    const initialOperation = this.input.store.getOperation(run.runId, operation.operationId);
    const initialOperationOutcome = initialOperation.match<
      | { readonly kind: "ok"; readonly operation: WorkflowOperation | null }
      | { readonly kind: "error"; readonly error: WorkflowExecutionFailed }
    >({
      ok: (value) => ({ kind: "ok", operation: value }),
      err: (error) => ({ kind: "error", error: workflowExecutionFailure(error) }),
    });
    if (initialOperationOutcome.kind === "error") return Result.err(initialOperationOutcome.error);
    let current = initialOperationOutcome.operation ?? operation;
    for (const next of ["dispatched", "running", "blocked"] as const) {
      if (
        (next === "dispatched" && current.state !== "queued") ||
        (next === "running" && current.state !== "dispatched") ||
        (next === "blocked" && current.state !== "running")
      ) {
        continue;
      }
      this.input.store.transitionOperation({
        runOwnerId: this.workerId,
        runId: run.runId,
        operationId: operation.operationId,
        from: current.state,
        to: next,
        now: this.now(),
      });
      const published = await captureWorkflowExternal(() =>
        this.publishOperation(revision, operation, next, current.state),
      );
      const publicationError = published.match({ ok: () => null, err: (error) => error });
      if (publicationError) return Result.err(publicationError);
      const transitionedOperation = this.input.store.getOperation(run.runId, operation.operationId);
      const transitionOutcome = transitionedOperation.match<
        | { readonly kind: "ok"; readonly operation: WorkflowOperation | null }
        | { readonly kind: "error"; readonly error: WorkflowExecutionFailed }
      >({
        ok: (value) => ({ kind: "ok", operation: value }),
        err: (error) => ({ kind: "error", error: workflowExecutionFailure(error) }),
      });
      if (transitionOutcome.kind === "error") return Result.err(transitionOutcome.error);
      current = transitionOutcome.operation ?? current;
    }
    while (!signal.aborted) {
      const waitResult = this.input.store.getWait(run.runId, operation.operationId);
      const waitOutcome = waitResult.match<
        | { readonly kind: "ok"; readonly wait: WorkflowWait | null }
        | { readonly kind: "error"; readonly error: WorkflowExecutionFailed }
      >({
        ok: (value) => ({ kind: "ok", wait: value }),
        err: (error) => ({ kind: "error", error: workflowExecutionFailure(error) }),
      });
      if (waitOutcome.kind === "error") return Result.err(waitOutcome.error);
      wait = waitOutcome.wait;
      if (!wait) return Result.err(workflowExecutionFailure("Durable workflow wait disappeared"));
      if (wait.state === "resolved" || wait.state === "expired" || wait.state === "cancelled") {
        return await this.settleTerminalWait(run, revision, operation, wait);
      }
      await this.waitForWake(signal);
    }
    return Result.err(workflowExecutionFailure("Workflow wait interrupted"));
  }

  private async settleTerminalWait(
    run: WorkflowRun,
    revision: WorkflowRevision,
    operation: WorkflowOperation,
    wait: WorkflowWait,
  ): Promise<WorkflowExecutionResult<JsonValue>> {
    const latestResult = this.input.store.getOperation(run.runId, operation.operationId);
    if (latestResult.isErr()) {
      return Result.err(workflowExecutionFailure(latestResult.error));
    }
    const latest = latestResult.value;
    if (wait.state === "resolved") {
      if (latest?.state !== "blocked") return Result.ok(wait.result);
      this.input.store.transitionOperation({
        runOwnerId: this.workerId,
        runId: run.runId,
        operationId: operation.operationId,
        from: "blocked",
        to: "succeeded",
        now: this.now(),
        output: wait.result,
      });
      const published = await captureWorkflowExternal(() =>
        this.publishOperation(revision, operation, "succeeded", "blocked"),
      );
      if (published.isErr()) return Result.err(published.error);
      return Result.ok(wait.result);
    }
    const failure = workflowExecutionFailure(
      wait.state === "expired" ? "Reply wait timed out" : "Wait cancelled",
    );
    if (latest?.state !== "blocked") return Result.err(failure);
    const terminalState = wait.state === "expired" ? "timed_out" : "cancelled";
    this.input.store.transitionOperation({
      runOwnerId: this.workerId,
      runId: run.runId,
      operationId: operation.operationId,
      from: "blocked",
      to: terminalState,
      now: this.now(),
      error: wait.state === "expired" ? "Reply wait timed out" : "Wait cancelled",
    });
    const published = await captureWorkflowExternal(() =>
      this.publishOperation(revision, operation, terminalState, "blocked"),
    );
    if (published.isErr()) return Result.err(published.error);
    return Result.err(failure);
  }

  private async completeStructuralOperation(
    run: WorkflowRun,
    revision: WorkflowRevision,
    operation: WorkflowOperation,
  ): Promise<WorkflowExecutionResult<JsonValue>> {
    let current = operation;
    let transitions: WorkflowOperationState[];
    switch (current.state) {
      case "queued":
        transitions = ["dispatched", "running", "succeeded"];
        break;
      case "dispatched":
        transitions = ["running", "succeeded"];
        break;
      case "running":
        transitions = ["succeeded"];
        break;
      case "blocked":
      case "succeeded":
      case "failed":
      case "cancelled":
      case "timed_out":
        transitions = [];
        break;
    }
    for (const to of transitions) {
      const changed = this.input.store.transitionOperation({
        runOwnerId: this.workerId,
        runId: run.runId,
        operationId: operation.operationId,
        from: current.state,
        to,
        now: this.now(),
        output: to === "succeeded" ? null : undefined,
      });
      if (!changed) {
        return Result.err(
          workflowExecutionFailure(`Failed structural operation transition to ${to}`),
        );
      }
      const published = await captureWorkflowExternal(() =>
        this.publishOperation(revision, operation, to, current.state),
      );
      const publicationError = published.match({ ok: () => null, err: (error) => error });
      if (publicationError) return Result.err(publicationError);
      const updated = this.input.store.getOperation(run.runId, operation.operationId);
      const updateOutcome = updated.match<
        | { readonly kind: "ok"; readonly operation: WorkflowOperation | null }
        | { readonly kind: "error"; readonly error: WorkflowExecutionFailed }
      >({
        ok: (value) => ({ kind: "ok", operation: value }),
        err: (error) => ({ kind: "error", error: workflowExecutionFailure(error) }),
      });
      if (updateOutcome.kind === "error") return Result.err(updateOutcome.error);
      current = updateOutcome.operation ?? current;
    }
    return Result.ok(null);
  }

  private async dispatchAgent(
    run: WorkflowRun,
    revision: WorkflowRevision,
    operation: WorkflowOperation,
    input: ResolvedWorkflowAgentInput,
    signal: AbortSignal,
    reconcile: boolean,
  ): Promise<WorkflowExecutionResult<JsonValue>> {
    const active = (): WorkflowExecutionResult<void> =>
      signal.aborted || this.stopping
        ? Result.err(workflowExecutionFailure("Workflow operation was interrupted"))
        : Result.ok(undefined);
    const { profile, model, reasoning, options: providerOptions } = input.options;
    const expectedRequestId = workflowAgentRequestId(
      run.runId,
      operation.operationId,
      operation.attempt,
    );
    if (operation.requestId && operation.requestId !== expectedRequestId) {
      return Result.err(
        workflowExecutionFailure("Persisted workflow operation request ID is not deterministic"),
      );
    }
    const reqId = expectedRequestId;
    return Result.gen(async function* (this: WorkflowEngine) {
      let current =
        (yield* this.input.store
          .getOperation(run.runId, operation.operationId)
          .mapError((error) => workflowExecutionFailure(error))) ?? operation;
      const sessionId =
        run.completionTarget.kind === "live_parent"
          ? run.completionTarget.childSessionId
          : `workflow:${run.runId}:${operation.operationId}`;
      let adoptedTerminalReceipt = false;
      let ambiguousTerminalResult = false;
      const adoptReceipt = async (
        receipt: WorkflowRequestTerminalReceipt,
      ): Promise<WorkflowExecutionResult<AgentRequestResult>> => {
        if (
          receipt.requestId !== reqId ||
          receipt.runId !== run.runId ||
          receipt.operationId !== operation.operationId ||
          current.requestId !== reqId
        ) {
          return Result.err(
            workflowExecutionFailure(
              "Workflow terminal receipt does not match its deterministic operation",
            ),
          );
        }
        adoptedTerminalReceipt = true;
        return await captureWorkflowExternal(() =>
          this.adoptTerminalReceipt(receipt, revision, signal),
        );
      };
      let result: AgentRequestResult;
      const handoff = yield* Result.await(
        captureWorkflowExternal(() =>
          Promise.resolve(
            this.input.store.getWorkflowRequestDispatchHandoff({
              requestId: reqId,
              runId: run.runId,
              operationId: operation.operationId,
            }),
          ),
        ),
      );
      if (handoff.status === "stopped") {
        return Result.err(workflowExecutionFailure("Workflow is not running"));
      }
      if (handoff.status === "receipt") {
        result = yield* Result.await(adoptReceipt(handoff.receipt));
        yield* active();
      } else {
        const agentCwd = input.options.cwd;
        const liveOwner = handoff.status === "live";
        const requestSent = handoff.status === "sent";
        const selectionInput = {
          profile,
          ...(model ? { model } : {}),
          ...(reasoning ? { reasoning } : {}),
        };
        const optionSelectionInput = {
          ...selectionInput,
          ...(providerOptions ? { options: providerOptions } : {}),
        };
        let currentSelection: void | ResolvedAgentSelection | undefined;
        if (handoff.status === "fresh" && this.input.validateAgentSelection) {
          currentSelection = yield* Result.await(
            captureWorkflowExternal(() =>
              Promise.resolve(this.input.validateAgentSelection!(optionSelectionInput)),
            ),
          );
        }
        let currentFallbacks: readonly DurableAgentFallback[] | undefined;
        if (handoff.status === "stale" && this.input.resolveAgentFallbacks) {
          currentFallbacks = yield* Result.await(
            captureWorkflowExternal(() =>
              Promise.resolve(this.input.resolveAgentFallbacks!(selectionInput)),
            ),
          );
        }
        const currentConcreteSelection = currentSelection ?? {
          model: model ?? `profile-native:${profile}`,
          reasoning: reasoning ?? null,
          request: {
            spec: model ?? `profile-native:${profile}`,
            provider: "unresolved",
            modelId: model ?? `profile-native:${profile}`,
            ...(reasoning ? { reasoning } : {}),
            reasoningDisplay: "simple",
          },
        };
        let concreteSelection: ResolvedAgentSelection;
        switch (handoff.status) {
          case "live":
          case "sent":
            concreteSelection = {
              model: handoff.policy.resolvedModelRequest.spec,
              reasoning: handoff.policy.resolvedModelRequest.reasoning ?? null,
              request: handoff.policy.resolvedModelRequest,
            };
            break;
          case "stale":
            concreteSelection = {
              model: handoff.policy.resolvedModelRequest.spec,
              reasoning: handoff.policy.resolvedModelRequest.reasoning ?? null,
              request: {
                ...handoff.policy.resolvedModelRequest,
                fallbacks: [...(currentFallbacks ?? [])],
              },
            };
            break;
          case "fresh":
            concreteSelection = currentConcreteSelection;
            break;
        }
        const keepsDispatch = liveOwner || requestSent;
        const dispatchEpoch = keepsDispatch
          ? handoff.dispatchEpoch
          : (this.input.createDispatchEpoch?.() ?? crypto.randomUUID());
        const newlyResolvedPolicy = {
          runId: run.runId,
          operationId: operation.operationId,
          dispatchEpoch,
          profile,
          model: model ?? null,
          reasoning: reasoning ?? null,
          ...(providerOptions ? { options: providerOptions } : {}),
          resolvedModelRequest: concreteSelection.request,
          cwd: agentCwd,
          originSession: {
            requestId: run.origin.requestId,
            sessionId: run.origin.sessionId,
            client: run.origin.client,
            userId: run.origin.userId,
          },
          ...(run.completionTarget.kind === "live_parent" &&
          run.completionTarget.stableNamedContinuation === true
            ? {
                stableNamedContinuation: {
                  sessionId: run.completionTarget.childSessionId,
                  requestClient: run.completionTarget.parentRequestClient,
                },
              }
            : {}),
        } satisfies WorkflowRequestPolicy;
        let policy: WorkflowRequestPolicy;
        switch (handoff.status) {
          case "live":
          case "sent":
            policy = { ...handoff.policy, dispatchEpoch };
            break;
          case "stale":
            policy = {
              ...handoff.policy,
              dispatchEpoch,
              resolvedModelRequest: concreteSelection.request,
            };
            break;
          case "fresh":
            policy = newlyResolvedPolicy;
            break;
        }
        if (
          (handoff.status === "live" || handoff.status === "sent") &&
          canonicalJson(workflowRequestPolicyIdentityProjection(policy)) !==
            canonicalJson(workflowRequestPolicyIdentityProjection(handoff.policy))
        ) {
          return Result.err(
            workflowExecutionFailure(
              "Live workflow dispatch policy diverged from its durable operation identity",
            ),
          );
        }
        yield* active();
        if (!keepsDispatch) {
          const dispatched = yield* captureStoreCall(() =>
            this.input.store.authorizeAgentDispatch({
              requestId: reqId,
              runId: run.runId,
              operationId: operation.operationId,
              runOwnerId: this.workerId,
              sessionId,
              platform: "unknown",
              policy,
              now: this.now(),
            }),
          );
          if (!dispatched) {
            return Result.err(
              workflowExecutionFailure("Workflow dispatch authorization was rejected"),
            );
          }
        }
        if (current.state === "queued") {
          yield* Result.await(
            captureWorkflowExternal(() =>
              this.publishOperation(revision, operation, "dispatched", "queued"),
            ),
          );
          yield* active();
          current =
            (yield* this.input.store
              .getOperation(run.runId, operation.operationId)
              .mapError((error) => workflowExecutionFailure(error))) ?? current;
        }
        const request = {
          run,
          revision,
          operation: current,
          prompt: input.prompt,
          profile,
          model,
          reasoning,
          policy,
          requestId: reqId,
          agentCwd,
          signal,
          reconcile,
          dispatchEpoch,
          sessionId,
          publishRequest: !liveOwner,
          requestSent,
        };
        result = yield* Result.await(
          captureWorkflowExternal(() =>
            this.input.dispatchAgentRequest
              ? this.input.dispatchAgentRequest(request)
              : this.waitForAgentRequest(request),
          ),
        );
        if (result.interruption) return Result.err(result.interruption);
        yield* active();
        adoptedTerminalReceipt ||=
          result.source === "receipt" || result.source === "terminal_receipt";
        const isAmbiguous =
          result.source === "terminal_without_receipt" ||
          (result.source === "terminal_receipt" && result.state === "cancelled");
        if (isAmbiguous && run.completionTarget.kind === "live_parent") {
          // Nobody sees the card of a subagent. Its parent hears that the step failed, and decides.
          if (result.state === "resolved") {
            result = failedAgentRequest("The subagent ended, but its answer was not stored");
          }
        } else if (isAmbiguous) {
          ambiguousTerminalResult = true;
          yield* captureStoreCall(() =>
            this.input.store.blockAmbiguousTerminalLifecycleOperation({
              runId: run.runId,
              operationId: operation.operationId,
              requestId: reqId,
              runOwnerId: this.workerId,
              now: this.now(),
            }),
          );
        }
      }
      if (ambiguousTerminalResult) {
        return Result.err(
          workflowExecutionFailure(
            "Workflow terminal lifecycle is ambiguous and requires manual reconciliation",
          ),
        );
      }
      let latest = yield* this.input.store
        .getOperation(run.runId, operation.operationId)
        .mapError((error) => workflowExecutionFailure(error));
      const currentRun = yield* this.input.store
        .getRun(run.runId)
        .mapError((error) => workflowExecutionFailure(error));
      if (currentRun?.claimedBy !== this.workerId) {
        return Result.err(
          workflowExecutionFailure("Workflow operation lease was lost before completion"),
        );
      }
      if (!latest || isTerminalOperation(latest.state)) {
        if (latest?.state === "succeeded") return Result.ok(latest.output);
        return Result.err(workflowExecutionFailure(latest?.error ?? "Agent operation ended"));
      }
      if (latest.state === "queued" && adoptedTerminalReceipt) {
        const transitioned = yield* captureStoreCall(() =>
          this.input.store.transitionOperation({
            runOwnerId: this.workerId,
            runId: run.runId,
            operationId: operation.operationId,
            from: "queued",
            to: "dispatched",
            now: this.now(),
          }),
        );
        if (!transitioned) {
          return Result.err(
            workflowExecutionFailure("Receipt-backed operation could not resume its journal"),
          );
        }
        yield* Result.await(
          captureWorkflowExternal(() =>
            this.publishOperation(revision, operation, "dispatched", "queued"),
          ),
        );
        yield* active();
        latest =
          (yield* this.input.store
            .getOperation(run.runId, operation.operationId)
            .mapError((error) => workflowExecutionFailure(error))) ?? latest;
      }
      let nextState: "succeeded" | "failed" | "cancelled" | "timed_out";
      switch (result.state) {
        case "resolved":
          nextState = "succeeded";
          break;
        case "failed":
          nextState = "failed";
          break;
        case "cancelled":
          nextState = "cancelled";
          break;
        case "timed_out":
          nextState = "timed_out";
          break;
      }
      if (result.state === "resolved" && !result.output) {
        return Result.err(
          workflowExecutionFailure("Agent request resolved without captured final output"),
        );
      }
      const outputBytes = Buffer.byteLength(canonicalJson(result.output), "utf8");
      if (outputBytes > revision.limits.maxOperationOutputBytes) {
        return Result.err(
          workflowExecutionFailure(
            `Agent output exceeds ${revision.limits.maxOperationOutputBytes} bytes`,
          ),
        );
      }
      let resultArtifact: WorkflowArtifactReference | null = null;
      if (result.state === "resolved" && outputBytes > WORKFLOW_INLINE_VALUE_BYTES) {
        resultArtifact = yield* Result.await(
          this.storeValue(
            run,
            operation.operationId,
            result.output,
            revision.limits.maxOperationOutputBytes,
            signal,
          ),
        );
        yield* active();
      }
      if (latest.state === "dispatched" && result.state === "resolved") {
        yield* captureStoreCall(() =>
          this.input.store.transitionOperation({
            runOwnerId: this.workerId,
            runId: run.runId,
            operationId: operation.operationId,
            from: "dispatched",
            to: "running",
            now: this.now(),
          }),
        );
        yield* Result.await(
          captureWorkflowExternal(() =>
            this.publishOperation(revision, operation, "running", "dispatched"),
          ),
        );
        yield* active();
      }
      const terminalOperation = yield* this.input.store
        .getOperation(run.runId, operation.operationId)
        .mapError((error) => workflowExecutionFailure(error));
      const terminalFrom = terminalOperation?.state ?? latest.state;
      const terminalized = yield* captureStoreCall(() =>
        this.input.store.terminalizeOperationAndExpireRequest({
          runOwnerId: this.workerId,
          runId: run.runId,
          operationId: operation.operationId,
          requestId: reqId,
          from: terminalFrom,
          to: nextState,
          now: this.now(),
          output: resultArtifact ? null : result.output || null,
          resultArtifact,
          error: result.state === "resolved" ? null : (result.detail ?? result.state),
          usage: result.usage,
        }),
      );
      if (!terminalized) {
        return Result.err(
          workflowExecutionFailure("Agent operation terminal transition lost its fenced lease"),
        );
      }
      yield* Result.await(
        captureWorkflowExternal(() =>
          this.publishOperation(revision, operation, nextState, terminalFrom),
        ),
      );
      if (result.usage) {
        yield* Result.await(
          captureWorkflowExternal(() =>
            this.publishUsageAtIntervals(run, revision, operation.operationId),
          ),
        );
      }
      if (nextState !== "succeeded") {
        return Result.err(workflowExecutionFailure(result.detail ?? `Agent request ${nextState}`));
      }
      return Result.ok(result.output);
    }, this);
  }

  private async dispatchAgentSafely(
    run: WorkflowRun,
    revision: WorkflowRevision,
    operation: WorkflowOperation,
    input: ResolvedWorkflowAgentInput,
    signal: AbortSignal,
    reconcile: boolean,
  ): Promise<WorkflowExecutionResult<JsonValue>> {
    if (signal.aborted) {
      return Result.err(workflowExecutionFailure("Workflow operation was interrupted"));
    }
    const dispatched = await this.dispatchAgent(run, revision, operation, input, signal, reconcile);
    const dispatchError = dispatched.match({ ok: () => null, err: (error) => error });
    if (!dispatchError || dispatchError.temporary || this.stopping || signal.aborted)
      return dispatched;
    const currentRunResult = this.input.store.getRun(run.runId);
    const currentRunOutcome = currentRunResult.match<
      { readonly kind: "ok"; readonly run: WorkflowRun | null } | { readonly kind: "error" }
    >({
      ok: (run) => ({ kind: "ok", run }),
      err: () => ({ kind: "error" }),
    });
    if (currentRunOutcome.kind === "error") return dispatched;
    const { run: currentRun } = currentRunOutcome;
    if (currentRun?.claimedBy !== this.workerId) return dispatched;
    const currentResult = this.input.store.getOperation(run.runId, operation.operationId);
    const currentOutcome = currentResult.match<
      | { readonly kind: "ok"; readonly operation: WorkflowOperation | null }
      | { readonly kind: "error" }
    >({
      ok: (value) => ({ kind: "ok", operation: value }),
      err: () => ({ kind: "error" }),
    });
    if (currentOutcome.kind === "error") return dispatched;
    const current = currentOutcome.operation;
    if (current && !isTerminalOperation(current.state)) {
      if (current.state === "queued") {
        this.input.store.transitionOperation({
          runOwnerId: this.workerId,
          runId: run.runId,
          operationId: operation.operationId,
          from: "queued",
          to: "dispatched",
          now: this.now(),
        });
      }
      const latestOperation = this.input.store.getOperation(run.runId, operation.operationId);
      const latestOutcome = latestOperation.match<
        | { readonly kind: "ok"; readonly operation: WorkflowOperation | null }
        | { readonly kind: "error" }
      >({
        ok: (value) => ({ kind: "ok", operation: value }),
        err: () => ({ kind: "error" }),
      });
      if (latestOutcome.kind === "error") return dispatched;
      const from = latestOutcome.operation?.state ?? current.state;
      this.input.store.transitionOperation({
        runOwnerId: this.workerId,
        runId: run.runId,
        operationId: operation.operationId,
        from,
        to: "failed",
        now: this.now(),
        error: dispatchError.message,
      });
      const published = await captureWorkflowExternal(() =>
        this.publishOperation(revision, operation, "failed", from),
      );
      const publicationError = published.match({ ok: () => null, err: (error) => error });
      if (publicationError) return Result.err(publicationError);
    }
    return dispatched;
  }

  private async waitForAgentRequest(input: {
    run: WorkflowRun;
    revision: WorkflowRevision;
    operation: WorkflowOperation;
    prompt: string;
    profile: string;
    model?: string;
    reasoning?: ResolvedWorkflowAgentInput["options"]["reasoning"];
    policy: WorkflowRequestPolicy;
    requestId: string;
    agentCwd: string;
    signal: AbortSignal;
    reconcile: boolean;
    dispatchEpoch: string;
    sessionId: string;
    publishRequest: boolean;
    requestSent: boolean;
  }): Promise<AgentRequestResult> {
    let output = "";
    let usage: WorkflowUsage | null = null;
    let detail: string | null = null;
    let settled = false;
    // A child counts as idle only once it has started. Until then it may wait for its session.
    let started = input.operation.state === "running";
    // Without either, the engine cannot tell whether the agent is idle.
    let promptSent = !input.publishRequest;
    let hearsOutput = true;
    let idleTimedOut = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let idleCancellationTimer: ReturnType<typeof setTimeout> | null = null;
    let receiptTimer: ReturnType<typeof setTimeout> | null = null;
    let receiptUnsubscribe: (() => void) | null = null;
    let readingReceipt = false;
    /** The agent has ended, so it can no longer be idle. */
    let adopting = false;
    let settle: (value: AgentRequestResult) => void = () => {};
    const result = new Promise<AgentRequestResult>((resolve) => (settle = resolve));
    const finishResult = (value: AgentRequestResult): void => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (idleCancellationTimer) clearTimeout(idleCancellationTimer);
      if (receiptTimer) clearTimeout(receiptTimer);
      receiptUnsubscribe?.();
      receiptUnsubscribe = null;
      settle(value);
    };
    const readExactReceipt = (): ResultType<
      WorkflowRequestTerminalReceipt | null,
      WorkflowTerminalReceiptReconciliationFailed
    > => {
      const receiptResult = this.input.store.getWorkflowRequestTerminalReceipt(input.requestId);
      return receiptResult
        .mapError(toWorkflowTerminalReceiptReconciliationFailed)
        .andThen((receipt) => {
          if (!receipt) return Result.ok(null);
          if (
            receipt.requestId !== input.requestId ||
            receipt.runId !== input.run.runId ||
            receipt.operationId !== input.operation.operationId ||
            receipt.dispatchEpoch !== input.dispatchEpoch
          ) {
            return Result.err(
              new WorkflowTerminalReceiptReconciliationFailed({
                message: "Terminal lifecycle receipt does not match its exact workflow dispatch",
              }),
            );
          }
          return Result.ok(receipt);
        });
    };
    const adoptReceipt = async (
      receipt: WorkflowRequestTerminalReceipt,
      source: "receipt" | "terminal_receipt",
    ): Promise<ResultType<void, WorkflowTerminalReceiptReconciliationFailed>> => {
      adopting = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (idleCancellationTimer) clearTimeout(idleCancellationTimer);
      const adopted = await captureWorkflowTerminalReceiptAdoption(() =>
        this.adoptTerminalReceipt(receipt, input.revision, input.signal),
      );
      return adopted
        .mapError(
          (error) => new WorkflowTerminalReceiptReconciliationFailed({ message: error.message }),
        )
        .map((value) => {
          finishResult({
            ...value,
            ...(idleTimedOut
              ? { state: "timed_out" as const, detail: "Agent operation idle timeout" }
              : {}),
            source,
          });
        });
    };
    const finishReceiptFailure = (
      state: AgentRequestResult["state"],
      receiptFailure: WorkflowTerminalReceiptReconciliationFailed,
    ): void => {
      finishResult({
        state,
        output: "",
        detail: receiptFailure.message,
        usage: state === "failed" ? null : usage,
        source: "terminal_without_receipt",
      });
    };
    const pollReceipt = async (): Promise<void> => {
      if (settled || readingReceipt || this.stopping) return;
      readingReceipt = true;
      const outcome = await (async () => {
        const receipt = readExactReceipt();
        const receiptOutcome = receipt.match<
          | { readonly kind: "ok"; readonly receipt: WorkflowRequestTerminalReceipt | null }
          | {
              readonly kind: "error";
              readonly error: WorkflowTerminalReceiptReconciliationFailed;
            }
        >({
          ok: (value) => ({ kind: "ok", receipt: value }),
          err: (error) => ({ kind: "error", error }),
        });
        if (receiptOutcome.kind === "error") {
          // The next poll reads it again.
          if (!receiptOutcome.error.temporary) finishReceiptFailure("failed", receiptOutcome.error);
          return { status: "return", value: undefined } as const;
        }
        if (!receiptOutcome.receipt) return { status: "return", value: undefined } as const;
        const adopted = await adoptReceipt(receiptOutcome.receipt, "receipt");
        adopted.match({
          ok: () => undefined,
          err: (error) => finishReceiptFailure("failed", error),
        });

        return { status: "continue" } as const;
      })().finally(() => {
        readingReceipt = false;
      });
      if (outcome.status === "return") return outcome.value;
    };
    let receiptDirty = false;
    let wakeReceiptPoll: (() => void) | null = null;
    const waitForReceiptPoll = (): Promise<void> => {
      if (receiptDirty) return Promise.resolve();
      return new Promise((resolve) => {
        const finish = () => {
          if (receiptTimer) clearTimeout(receiptTimer);
          receiptTimer = null;
          wakeReceiptPoll = null;
          resolve();
        };
        wakeReceiptPoll = finish;
        receiptTimer = setTimeout(finish, this.input.receiptPollMs ?? 5_000);
        receiptTimer.unref?.();
      });
    };
    const pollReceipts = async (): Promise<AgentRequestResult> => {
      while (!settled && !this.stopping) {
        await waitForReceiptPoll();
        receiptDirty = false;
        await pollReceipt();
      }
      return await new Promise<AgentRequestResult>(() => {});
    };
    const awaitIdleCancellation = (): void => {
      if (settled || adopting || idleCancellationTimer) return;
      idleCancellationTimer = setTimeout(expireIdleCancellation, IDLE_CANCEL_QUIESCENCE_WAIT_MS);
      idleCancellationTimer.unref?.();
    };
    const publishIdleCancellation = async (): Promise<void> => {
      let failures = 0;
      while (!settled && idleTimedOut && !this.stopping && !input.signal.aborted) {
        const published = await captureWorkflowIdleCancellationPublication(this.input.bus, {
          requestId: input.requestId,
          sessionId: input.sessionId,
          dispatchEpoch: input.dispatchEpoch,
        });
        const failure = published.match({ ok: () => null, err: ({ cause }) => cause });
        if (failure && isEventBusUnavailable(failure)) {
          failures += 1;
          await waitToRepeat(failures, this.shutdown.signal, this.unavailableRetryMs);
          continue;
        }
        awaitIdleCancellation();
        if (!failure) return;
        await Bun.sleep(100);
      }
    };
    const idleCancellationStart = Promise.withResolvers<void>();
    const idleCancellationDefect = idleCancellationStart.promise
      .then(() => publishIdleCancellation())
      .then(() => new Promise<AgentRequestResult>(() => {}));
    /** Timers call it, where an error would end Core. An agent that may still wait gets another period. */
    const isQueuedInSession = (): boolean =>
      !started &&
      captureStoreCall(() =>
        this.input.store.isWorkflowRequestQueuedInSession(input.requestId),
      ).unwrapOr(true);
    const expireIdleCancellation = (): void => {
      idleCancellationTimer = null;
      const revoked = captureStoreCall(
        () =>
          !started &&
          this.input.store.revokeIdleWorkflowRequest({
            requestId: input.requestId,
            dispatchEpoch: input.dispatchEpoch,
            now: this.now(),
            staleOwnerBefore: this.now() - WORKFLOW_REQUEST_LEASE_STALE_MS,
          }),
      );
      if (revoked.match({ ok: () => false, err: (error) => error.temporary }))
        return awaitIdleCancellation();
      if (adaptToolResultToHost(revoked)) {
        return finishResult({
          state: "timed_out",
          output: "",
          detail: "Agent operation did not start within the idle timeout",
          usage,
        });
      }
      finishResult({
        state: "timed_out",
        output: "",
        detail:
          "Agent operation idle cancellation did not reach an exact terminal receipt after process-tree quiescence wait",
        usage,
        source: "terminal_without_receipt",
      });
    };
    const expireIdle = (queuedWhenArmed: boolean): void => {
      if (settled || adopting || idleTimedOut) return;
      if (!promptSent || !hearsOutput) return armIdle();
      // The earlier child may have ended a moment ago, so this one still gets a full period.
      if (!started && (queuedWhenArmed || isQueuedInSession())) return armIdle();
      idleTimedOut = true;
      idleCancellationStart.resolve();
    };
    const armIdle = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      if (settled || adopting || input.signal.aborted) return;
      const queuedWhenArmed = isQueuedInSession();
      idleTimer = setTimeout(
        () => expireIdle(queuedWhenArmed),
        input.revision.resources.operationIdleTimeoutMs,
      );
      idleTimer.unref?.();
    };
    const recordActivity = (): void => {
      started = true;
      if (!idleTimedOut) armIdle();
    };
    const handleOutputMessage = async (
      message: DecodedLilacMessageForTopic<ReturnType<typeof outReqTopic>>,
    ): Promise<void> => {
      if (
        message.headers?.request_id !== input.requestId ||
        message.headers?.workflow_dispatch_epoch !== input.dispatchEpoch
      ) {
        return;
      }
      recordActivity();
      if (message.type === lilacEventTypes.EvtAgentOutputDeltaText) output += message.data.delta;
      if (message.type === lilacEventTypes.EvtAgentOutputTextReset) output = message.data.text;
      if (message.type === lilacEventTypes.EvtAgentOutputResponseText) {
        output = message.data.finalText;
        usage = message.data.usage ?? null;
      }
    };
    const startOperation = async (): Promise<void> => {
      const started = this.input.store.transitionOperation({
        runOwnerId: this.workerId,
        runId: input.run.runId,
        operationId: input.operation.operationId,
        from: "dispatched",
        to: "running",
        now: this.now(),
      });
      if (!started) return;
      await this.publishOperation(input.revision, input.operation, "running", "dispatched");
    };
    const handleLifecycleMessage = async (
      message: RequestEvent,
    ): Promise<ResultType<void, WorkflowTerminalReceiptReconciliationFailed>> => {
      if (
        message.type !== lilacEventTypes.EvtRequestLifecycleChanged ||
        message.headers?.request_id !== input.requestId ||
        message.headers?.workflow_dispatch_epoch !== input.dispatchEpoch
      ) {
        return Result.ok(undefined);
      }
      recordActivity();
      detail = message.data.detail ?? null;
      const currentResult = this.input.store.getOperation(
        input.run.runId,
        input.operation.operationId,
      );
      const currentOutcome = currentResult.match<
        | { readonly kind: "ok"; readonly operation: WorkflowOperation | null }
        | { readonly kind: "error"; readonly error: WorkflowTerminalReceiptReconciliationFailed }
      >({
        ok: (operation) => ({ kind: "ok", operation }),
        err: (error) => ({
          kind: "error",
          error: toWorkflowTerminalReceiptReconciliationFailed(error),
        }),
      });
      if (currentOutcome.kind === "error") return Result.err(currentOutcome.error);
      const current = currentOutcome.operation;
      if (message.data.state === "running" && current?.state === "dispatched") {
        await startOperation();
      }
      const terminalState = message.data.state;
      if (
        terminalState !== "resolved" &&
        terminalState !== "failed" &&
        terminalState !== "cancelled"
      ) {
        return Result.ok(undefined);
      }

      readingReceipt = true;
      const outcome = await (async () => {
        const deadline = Date.now() + TERMINAL_RECEIPT_WAIT_MS;
        let failures = 0;
        while (!settled && !this.stopping) {
          const receipt = readExactReceipt();
          const receiptOutcome = receipt.match<
            | { readonly kind: "ok"; readonly receipt: WorkflowRequestTerminalReceipt | null }
            | {
                readonly kind: "error";
                readonly error: WorkflowTerminalReceiptReconciliationFailed;
              }
          >({
            ok: (value) => ({ kind: "ok", receipt: value }),
            err: (error) => ({ kind: "error", error }),
          });
          if (receiptOutcome.kind === "error" && receiptOutcome.error.temporary) {
            failures += 1;
            await waitToRepeat(failures, this.shutdown.signal, this.unavailableRetryMs);
            continue;
          }
          if (receiptOutcome.kind === "error") {
            finishReceiptFailure(terminalState, receiptOutcome.error);
            return { status: "return", value: Result.err(receiptOutcome.error) } as const;
          }
          if (receiptOutcome.receipt) {
            if (receiptOutcome.receipt.state !== terminalState) {
              const mismatch = new WorkflowTerminalReceiptReconciliationFailed({
                message: `Terminal lifecycle state ${terminalState} does not match durable receipt state ${receiptOutcome.receipt.state}`,
              });
              finishReceiptFailure(terminalState, mismatch);
              return { status: "return", value: Result.err(mismatch) } as const;
            }
            const adopted = await adoptReceipt(receiptOutcome.receipt, "terminal_receipt");
            const adoptionError = adopted.match({ ok: () => null, err: (error) => error });
            if (adoptionError) {
              finishReceiptFailure(terminalState, adoptionError);
              return { status: "return", value: Result.err(adoptionError) } as const;
            }
            return { status: "return", value: Result.ok(undefined) } as const;
          }
          if (Date.now() >= deadline) break;
          await Bun.sleep(10);
        }
        finishResult({
          state: terminalState,
          output: "",
          detail: detail ?? "Terminal lifecycle arrived without its exact durable receipt",
          usage,
          source: "terminal_without_receipt",
        });

        return { status: "continue" } as const;
      })().finally(() => {
        readingReceipt = false;
      });
      if (outcome.status === "return") return outcome.value;
      return Result.ok(undefined);
    };
    let closed = false;
    const ended = (): boolean => settled || closed || input.signal.aborted;
    const subscribeOutput = (): Promise<
      ResultType<WorkflowEventSubscription, EventDeliveryStartFailed>
    > =>
      this.repeatWhileUnavailable(
        () =>
          this.input.bus.subscribeTopic(
            outReqTopic(input.requestId),
            {
              mode: "tail",
              offset: { type: "begin" },
              batch: { maxWaitMs: 100 },
              onInterruption: (interrupted) => {
                hearsOutput = !interrupted;
                if (hearsOutput && !idleTimedOut) armIdle();
              },
            },
            async (message): Promise<ResultType<void, WorkflowOutputDeliveryFailed>> => {
              if (this.stopping) {
                return Result.err(
                  new WorkflowOutputDeliveryFailed({
                    message: "Workflow engine is stopping before request output can be handled",
                  }),
                );
              }
              await handleOutputMessage(message);
              return Result.ok(undefined);
            },
            applyWorkflowEventDeliveryPolicy,
          ),
        ended,
      );
    const outSubscriptionOutcome = (await subscribeOutput()).match<
      | { readonly kind: "ok"; readonly subscription: WorkflowEventSubscription }
      | { readonly kind: "error"; readonly error: EventDeliveryStartFailed }
    >({
      ok: (subscription) => ({ kind: "ok", subscription }),
      err: (error) => ({ kind: "error", error }),
    });
    if (outSubscriptionOutcome.kind === "error") {
      return failedAgentRequest(
        `Workflow output subscription failed: ${outSubscriptionOutcome.error.message}`,
      );
    }
    const outSub = outSubscriptionOutcome.subscription;
    /** Settles only when the output can no longer be followed. */
    const followOutput = async (): Promise<AgentRequestResult> => {
      const done = await outSub.done;
      if (ended() || this.stopping) return await new Promise<AgentRequestResult>(() => {});
      return done.match({
        ok: () => failedAgentRequest("Workflow output delivery ended before request completion"),
        err: (error) => failedAgentRequest(eventDeliveryDoneDetail("Workflow output", error)),
      });
    };
    // The reader of all agents must not wait for the work of this one.
    let lifecycleHandled = Promise.resolve();
    const onLifecycleEvent = (event: RequestEvent): void => {
      lifecycleHandled = lifecycleHandled.then(async () => {
        const handled = await captureWorkflowExternal(() => handleLifecycleMessage(event));
        handled.match({
          ok: () => undefined,
          err: (error) =>
            finishResult({
              ...failedAgentRequest(error.message),
              ...(error.temporary ? { interruption: error } : {}),
            }),
        });
      });
    };
    this.lifecycleListeners.set(input.requestId, onLifecycleEvent);
    const abortStart = Promise.withResolvers<void>();
    const aborted = abortStart.promise.then((): AgentRequestResult => ({
      state: "cancelled",
      output: "",
      detail: "Agent request cancelled",
      usage,
    }));
    const abort = (): void => abortStart.resolve();
    input.signal.addEventListener("abort", abort, { once: true });
    if (input.signal.aborted) abort();
    let terminal: AgentRequestResult | null = null;
    let cleanupFailures: readonly string[] = [];
    {
      const attempt = await Result.tryPromise({
        try: async () => {
          receiptUnsubscribe = this.input.store.subscribeChanges(() => {
            receiptDirty = true;
            wakeReceiptPoll?.();
          });
          armIdle();
          const outputLost = followOutput();
          await pollReceipt();
          // A live owner can have published its start before the engine listened for it.
          if (
            !settled &&
            !input.publishRequest &&
            input.operation.state === "dispatched" &&
            !isQueuedInSession()
          ) {
            started = true;
            await startOperation();
          }
          const receiptPollingDefect = pollReceipts();
          if (input.reconcile || input.publishRequest) {
            let outputCursor: string | undefined;
            do {
              const offset: FetchOptions["offset"] = outputCursor
                ? { type: "cursor", cursor: outputCursor }
                : { type: "begin" };
              const fetched = await this.repeatWhileUnavailable(
                () =>
                  this.input.bus.fetchTopic(outReqTopic(input.requestId), {
                    offset,
                    limit: 1_000,
                  }),
                ended,
              );
              if (ended()) break;
              const fetchOutcome = fetched.match<
                | {
                    readonly kind: "ok";
                    readonly messages: Array<{
                      readonly msg: DecodedLilacMessageForTopic<ReturnType<typeof outReqTopic>>;
                      readonly cursor: string;
                    }>;
                    readonly next?: string;
                  }
                | { readonly kind: "error"; readonly error: WorkflowReconciliationFetchFailed }
              >({
                ok: ({ messages, next }) => ({ kind: "ok", messages, next }),
                err: (error) => ({
                  kind: "error",
                  error: toWorkflowReconciliationFetchFailed(error),
                }),
              });
              if (fetchOutcome.kind === "error") {
                const fetchFailure = fetchOutcome.error;
                terminal = failedAgentRequest(fetchFailure.message);
                finishResult(terminal);
                break;
              }
              for (const entry of fetchOutcome.messages) await handleOutputMessage(entry.msg);
              const previous = outputCursor;
              outputCursor = fetchOutcome.next;
              if (
                fetchOutcome.messages.length < 1_000 ||
                !outputCursor ||
                outputCursor === previous
              ) {
                break;
              }
            } while (!settled);
          }
          if (input.publishRequest && !ended()) {
            await this.input.beforePromptPublication?.({
              requestId: input.requestId,
              runId: input.run.runId,
              operationId: input.operation.operationId,
              dispatchEpoch: input.dispatchEpoch,
              runOwnerId: this.workerId,
            });
            const publicationClaimed =
              input.requestSent ||
              this.input.store.claimWorkflowRequestPromptPublication({
                requestId: input.requestId,
                runId: input.run.runId,
                operationId: input.operation.operationId,
                runOwnerId: this.workerId,
                now: this.now(),
              });
            if (!publicationClaimed) {
              const fetchedReceipt = fetchWorkflowTerminalReceipt(
                this.input.store,
                input.requestId,
              );
              terminal = await fetchedReceipt.match<Promise<AgentRequestResult>>({
                ok: (receipt) => this.adoptTerminalReceipt(receipt, input.revision, input.signal),
                err: (error) => {
                  const failed = failedAgentRequest(error.message);
                  finishResult(failed);
                  return Promise.resolve(failed);
                },
              });
            } else {
              const liveParent =
                input.run.completionTarget.kind === "live_parent"
                  ? input.run.completionTarget
                  : null;
              const sent = await this.repeatWhileUnavailable(
                () =>
                  this.input.bus.publish(
                    lilacEventTypes.CmdRequestMessage,
                    {
                      requestDeliveryId: workflowPromptDeliveryId(
                        input.requestId,
                        input.dispatchEpoch,
                      ),
                      queue: "prompt",
                      messages: agentPrompt(input.requestId, input.prompt, input.operation.attempt),
                      ...(input.model ? { modelOverride: input.model } : {}),
                      raw: {
                        workflow: {
                          runId: input.run.runId,
                          operationId: input.operation.operationId,
                          dispatchEpoch: input.dispatchEpoch,
                        },
                        subagent: {
                          profile: input.profile,
                          depth: liveParent?.depth ?? 1,
                          ...(input.reasoning ? { reasoning: input.reasoning } : {}),
                          ...(liveParent
                            ? {
                                parentRequestId: liveParent.parentRequestId,
                                parentToolCallId: liveParent.parentToolCallId,
                              }
                            : {}),
                        },
                      },
                    },
                    {
                      headers: {
                        request_id: input.requestId,
                        session_id: input.sessionId,
                        request_client: "unknown",
                        workflow_run_id: input.run.runId,
                        workflow_operation_id: input.operation.operationId,
                        workflow_dispatch_epoch: input.dispatchEpoch,
                      },
                    },
                  ),
                ended,
              );
              if (!ended()) adaptToolResultToHost(sent);
              promptSent = true;
              if (!idleTimedOut) armIdle();
            }
          }
          terminal ??= await Promise.race([
            result,
            aborted,
            receiptPollingDefect,
            idleCancellationDefect,
            outputLost,
          ]);

          return { status: "continue" } as const;
        },
        catch: captureError,
      });
      const cleanupAttempt = await Result.tryPromise({
        try: async () => {
          closed = true;
          receiptUnsubscribe?.();
          receiptUnsubscribe = null;
          if (receiptTimer) clearTimeout(receiptTimer);
          input.signal.removeEventListener("abort", abort);
          // The run may have started this request again already.
          if (this.lifecycleListeners.get(input.requestId) === onLifecycleEvent) {
            this.lifecycleListeners.delete(input.requestId);
          }
          cleanupFailures = await stopWorkflowEventSubscription("workflow output", outSub);
          await lifecycleHandled;
          if (idleTimer) clearTimeout(idleTimer);
          if (idleCancellationTimer) clearTimeout(idleCancellationTimer);
        },
        catch: captureError,
      });
      if (cleanupAttempt.isErr()) throw cleanupAttempt.error.cause;
      if (attempt.isErr()) throw attempt.error.cause;
    }
    if (cleanupFailures.length > 0) {
      if (terminal!.state === "resolved") return failedAgentRequest(cleanupFailures.join("; "));
      return {
        ...terminal!,
        detail: [terminal!.detail, ...cleanupFailures]
          .filter((detail) => detail !== null)
          .join("; "),
      };
    }
    return terminal!;
  }

  private async adoptTerminalReceipt(
    receipt: WorkflowRequestTerminalReceipt,
    revision: WorkflowRevision,
    signal: AbortSignal,
  ): Promise<AgentRequestResult> {
    const storedOutput = receipt.resultArtifact
      ? adaptToolResultToHost(
          await this.loadValue(
            receipt.resultArtifact,
            revision.limits.maxOperationOutputBytes,
            signal,
          ),
        )
      : receipt.output;
    if (receipt.state === "resolved" && typeof storedOutput !== "string") {
      return failedAgentRequest("Resolved workflow terminal receipt has no adoptable text output");
    }
    return {
      state: receipt.state,
      output: typeof storedOutput === "string" ? storedOutput : "",
      detail: receipt.detail,
      usage: receipt.usage,
      source: "receipt",
    };
  }

  private async finishRun(
    original: WorkflowRun,
    state: "succeeded" | "failed",
    result: JsonValue,
    detail: string,
  ): Promise<WorkflowExecutionResult<void>> {
    return Result.gen(async function* (this: WorkflowEngine) {
      const current = yield* this.input.store
        .getRun(original.runId)
        .mapError((error) => workflowExecutionFailure(error));
      if (!current || current.state !== "running" || current.claimedBy !== this.workerId) {
        return Result.ok(undefined);
      }
      const revision = yield* this.input.store
        .getRevision(current.revisionId)
        .mapError((error) => workflowExecutionFailure(error));
      if (!revision) {
        return Result.err(
          workflowExecutionFailure(`Workflow revision not found: ${current.revisionId}`),
        );
      }
      let finalState = state;
      let finalResult = result;
      let finalDetail = detail;
      const operations = yield* this.input.store
        .listOperations(current.runId, { limit: 1_000 })
        .mapError((error) => workflowExecutionFailure(error));
      const activeOperations = operations.filter(
        (operation) => !isTerminalOperation(operation.state),
      );
      if (state === "succeeded" && activeOperations.length > 0) {
        finalState = "failed";
        finalResult = null;
        finalDetail = "Workflow returned with outstanding unawaited host operations";
      }
      const resultBytes = Buffer.byteLength(canonicalJson(finalResult), "utf8");
      let resultArtifact: WorkflowArtifactReference | null = null;
      if (finalState === "succeeded" && resultBytes > WORKFLOW_INLINE_VALUE_BYTES) {
        const signal = this.ownedClaims.get(current.runId)?.signal;
        const stored = await this.storeValue(
          current,
          "result",
          finalResult,
          revision.limits.maxResultBytes,
          signal,
        );
        if (this.stopping || signal?.aborted) return Result.ok(undefined);
        const failure = stored.match({ ok: () => null, err: (error) => error });
        if (failure && !failure.temporary)
          return await this.finishRun(original, "failed", null, failure.message);
        resultArtifact = yield* stored;
      }
      const changed = yield* captureStoreCall(() =>
        this.input.store.terminalizeRun({
          runId: current.runId,
          from: "running",
          to: finalState,
          ownerId: this.workerId,
          now: this.now(),
          detail: finalDetail,
          result: resultArtifact ? null : finalResult,
          resultArtifact,
        }),
      );
      if (!changed) {
        return Result.err(
          workflowExecutionFailure("Workflow terminal transition lost its fenced lease"),
        );
      }
      // No later launch announces an ended run, so nothing that can fail may come before the announcement.
      if (finalState === "failed") await this.drainCancellationsOrLog();
      yield* Result.await(
        captureWorkflowExternal(() => this.publishRun(current, finalState, "running")),
      );
      const ready = await this.publish(lilacEventTypes.EvtWorkflowResultReady, {
        runId: current.runId,
        revisionId: current.revisionId,
        state: finalState,
        summary: finalDetail.slice(0, 1_000),
        ts: this.now(),
      });
      yield* ready.mapError((error) => workflowExecutionFailure(error));
      const skippedOperationId = this.usagePublications.get(current.runId)?.skippedOperationId;
      if (!skippedOperationId) return Result.ok(undefined);
      return await captureWorkflowExternal(() =>
        this.publishUsage(current, revision, skippedOperationId),
      );
    }, this);
  }

  private async publishRun(
    run: WorkflowRun,
    state: WorkflowRun["state"],
    previousState?: WorkflowRun["state"],
    signal?: AbortSignal,
  ): Promise<void> {
    await this.announceWhileActive(signal, () =>
      this.input.bus.publish(lilacEventTypes.EvtWorkflowRunChanged, {
        runId: run.runId,
        revisionId: run.revisionId,
        state,
        previousState,
        ts: this.now(),
      }),
    );
  }

  private async publishOperation(
    revision: WorkflowRevision,
    operation: WorkflowOperation,
    state: WorkflowOperationState,
    previousState?: WorkflowOperationState,
  ): Promise<void> {
    const signal = this.ownedClaims.get(operation.runId)?.signal;
    await this.announceWhileActive(signal, () =>
      this.input.bus.publish(lilacEventTypes.EvtWorkflowOperationChanged, {
        runId: operation.runId,
        revisionId: revision.revisionId,
        operationId: operation.operationId,
        kind: operation.kind,
        state,
        previousState,
        phase: operation.phase ?? undefined,
        label: operation.label ?? undefined,
        ts: this.now(),
      }),
    );
    await this.announceWhileActive(signal, () =>
      this.input.bus.publish(lilacEventTypes.EvtWorkflowProgressRequested, {
        runId: operation.runId,
        revisionId: revision.revisionId,
        reason: "operation_changed",
        ts: this.now(),
      }),
    );
  }

  /** To add up the usage reads every operation of the run, which is slow in a large one. */
  private async publishUsageAtIntervals(
    run: WorkflowRun,
    revision: WorkflowRevision,
    operationIdValue: string,
  ): Promise<void> {
    const last = this.usagePublications.get(run.runId);
    if (last && this.now() - last.publishedAt < USAGE_PUBLICATION_INTERVAL_MS) {
      last.skippedOperationId = operationIdValue;
      return;
    }
    this.usagePublications.set(run.runId, { publishedAt: this.now(), skippedOperationId: null });
    await this.publishUsage(run, revision, operationIdValue);
  }

  private async publishUsage(
    run: WorkflowRun,
    revision: WorkflowRevision,
    operationIdValue: string,
  ): Promise<void> {
    const aggregate = this.input.store.aggregateUsage(run.runId);
    adaptToolResultToHost(
      await this.publish(lilacEventTypes.EvtWorkflowUsageChanged, {
        runId: run.runId,
        revisionId: revision.revisionId,
        operationId: operationIdValue,
        usage: aggregate,
        ts: this.now(),
      }),
    );
  }
}
