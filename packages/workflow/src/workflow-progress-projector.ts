import {
  type DeliveryDisposition,
  type EventDeliveryDoneError,
  type EventDeliveryStartFailed,
  type EventDeliveryStopFailed,
  lilacEventTypes,
  type LilacBus,
  type SurfaceMsgRef,
} from "@stanley2058/lilac-event-bus";
import { Result, TaggedError, type Panic, type Result as ResultType } from "better-result";
import { createLogger, formatTaggedErrorForLog, isPanic } from "@stanley2058/lilac-utils";

import { isCardKeyForgotten } from "@stanley2058/lilac-surface-contracts/adapter";
import type { MsgRef } from "@stanley2058/lilac-surface-contracts/types";
import type {
  RegisteredSurfacePlatform,
  RegisteredSurfaceWorkflowProgressRegistration,
  WorkflowProgressCheckFailure,
  WorkflowProgressContent,
  WorkflowProgressOperationFailed,
  WorkflowProgressSendFailure,
} from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import type { SurfaceRefInvalid } from "@stanley2058/lilac-surface-contracts/protocol";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import { DurableWorkflowSqliteDriverFailure, DurableWorkflowStore } from "./durable-workflow-store";
import { sha256 } from "./workflow-definition";
import {
  sameWorkflowProgressTarget,
  type WorkflowProgressPermanentFailure,
  type WorkflowRun,
  type WorkflowProgressTarget,
  type WorkflowSurfaceActionKind,
  type WorkflowSurfaceBinding,
} from "./workflow-domain";
import { formatWorkflowErrorForLog } from "./workflow-error-log";
import { workflowConsumerId } from "./workflow-consumer-id";
import {
  buildWorkflowProgressCard,
  buildWorkflowProgressViewResult,
  renderWorkflowProgressView,
  showsSameEnd,
  toSurfaceActions,
  workflowProgressHeading,
  type WorkflowProgressView,
} from "./workflow-progress-view";

const MAX_WORKFLOW_PROGRESS_TIMER_DELAY_MS = 24 * 60 * 60 * 1_000;
const WORKFLOW_PROGRESS_STARTUP_RECONCILIATION_BATCH_SIZE = 1_000;
const MAX_WORKFLOW_PROGRESS_RECONCILIATION_RETRY_DELAY_MS = 60_000;
/** A client that takes this long for an edit has sent it more than once, or has given up an attempt. */
const SLOW_EDIT_MS = 10_000;
/** A surface can carry out an edit that its client has given up, and so put an older state back. */
const RECHECK_AFTER_MS = 2 * 60_000;
/** Marks a card before Core posts it, so that the next start goes on with it, also when the run has ended by then. */
const DUE = 0;

export interface WorkflowProgressCardService {
  resolveTarget(platform: string): RegisteredSurfacePlatform | null;
  ensureInitialCard(runId: string): Promise<MsgRef>;
  requestProjection(runId: string): void;
}

type CachedActions = {
  key: string;
  ids: Map<WorkflowSurfaceActionKind, string>;
  recordIds: string[];
  expiresAt: number;
};

class WorkflowProgressProjectorStopping extends TaggedError("WorkflowProgressProjectorStopping")<{
  readonly message: string;
}> {}

class WorkflowProgressProjectionFailed extends TaggedError("WorkflowProgressProjectionFailed")<{
  readonly message: string;
}> {}

class WorkflowProgressSurfaceCreated extends TaggedError("WorkflowProgressSurfaceCreated")<{
  readonly createdRef: MsgRef;
  readonly message: string;
}> {}

class WorkflowProgressSurfaceNotFound extends TaggedError("WorkflowProgressSurfaceNotFound")<{
  readonly message: string;
}> {}

class WorkflowProgressSurfaceCallFailed extends TaggedError("WorkflowProgressSurfaceCallFailed")<{
  readonly failure: WorkflowProgressOperationFailed;
  readonly message: string;
}> {}

type WorkflowProgressSurfaceFailure =
  | WorkflowProgressSurfaceCreated
  | WorkflowProgressSurfaceNotFound
  | WorkflowProgressSurfaceCallFailed;

type WorkflowProgressProjectionError =
  | WorkflowProgressProjectionFailed
  | WorkflowProgressSurfaceFailure;

type WorkflowProgressProjectionResult<T> = ResultType<T, WorkflowProgressProjectionError>;

function workflowProgressProjectionFailure(message: string): WorkflowProgressProjectionFailed {
  return new WorkflowProgressProjectionFailed({ message });
}

function progressSurfaceCallFailed(
  failure: WorkflowProgressOperationFailed,
): WorkflowProgressSurfaceCallFailed {
  return new WorkflowProgressSurfaceCallFailed({ failure, message: failure.message });
}

async function writeProgressMessage(
  port: RegisteredSurfaceWorkflowProgressRegistration["port"],
  messageRef: MsgRef | null,
  target: WorkflowProgressTarget,
  content: WorkflowProgressContent,
  once: { readonly cardKey: string; readonly cardKeySince: number },
): Promise<ResultType<MsgRef, WorkflowProgressSurfaceFailure>> {
  if (messageRef) {
    const edited = await port.edit(
      { channelId: messageRef.channelId, messageId: messageRef.messageId },
      content,
    );
    return edited
      .map(() => messageRef)
      .mapError((error) =>
        error.kind === "failed"
          ? progressSurfaceCallFailed(error.error)
          : new WorkflowProgressSurfaceNotFound({
              message: "Workflow progress message was not found",
            }),
      );
  }
  const sent: ResultType<
    MsgRef,
    WorkflowProgressSendFailure<RegisteredSurfacePlatform>
  > = await port.send({
    channelId: target.channelId,
    content,
    ...(target.replyToMessageId ? { replyToMessageId: target.replyToMessageId } : {}),
    silent: true,
    ...once,
  });
  return sent.mapError((error) =>
    error.kind === "failed"
      ? progressSurfaceCallFailed(error.error)
      : new WorkflowProgressSurfaceCreated({
          createdRef: error.ref,
          message: "Workflow progress message was created but could not be fully rendered",
        }),
  );
}

export function findWorkflowProgressPort(
  ports: ReadonlyMap<RegisteredSurfacePlatform, RegisteredSurfaceWorkflowProgressRegistration>,
  platform: string,
): RegisteredSurfaceWorkflowProgressRegistration | undefined {
  for (const [registeredPlatform, registration] of ports) {
    if (registeredPlatform === platform) return registration;
  }
  return undefined;
}

function workflowProgressConfigurationRevision(
  target: WorkflowProgressTarget,
  registration: RegisteredSurfaceWorkflowProgressRegistration | undefined,
): string {
  return registration ? registration.port.configurationRevision : `missing-port:${target.platform}`;
}

function adaptWorkflowProgressProjectionResultToHost<T>(
  result: WorkflowProgressProjectionResult<T>,
): T {
  return adaptToolResultToHost(result);
}

type WorkflowProgressProjectorSubscription = {
  readonly done: Promise<ResultType<void, EventDeliveryDoneError>>;
  stop(): Promise<ResultType<void, EventDeliveryStopFailed>>;
};

function workflowProgressProjectorDeliveryPolicy(
  error: WorkflowProgressProjectorStopping,
): DeliveryDisposition {
  switch (error._tag) {
    case "WorkflowProgressProjectorStopping":
      return "stop";
  }
}

function adaptWorkflowProgressSubscriptionStartResultToHost(
  started: ResultType<WorkflowProgressProjectorSubscription, EventDeliveryStartFailed>,
): WorkflowProgressProjectorSubscription {
  return adaptToolResultToHost(started);
}

function adaptWorkflowProgressSubscriptionStopResultToHost(
  stopped: ResultType<void, EventDeliveryStopFailed>,
): void {
  adaptToolResultToHost(stopped);
}

function correlateWorkflowProgressMessageRef(input: {
  readonly registration: RegisteredSurfaceWorkflowProgressRegistration;
  readonly runTargetChannelId: string;
  readonly bindingTarget: WorkflowProgressTarget;
  readonly messageRef: SurfaceMsgRef;
}): { readonly kind: "correlated"; readonly ref: MsgRef } | { readonly kind: "mismatch" } {
  if (
    input.bindingTarget.platform !== input.registration.platform ||
    input.bindingTarget.channelId !== input.runTargetChannelId
  ) {
    return { kind: "mismatch" };
  }
  const decoded: ResultType<MsgRef, SurfaceRefInvalid> =
    input.registration.protocol.refs.decodeMessageRef({
      ref: input.messageRef,
      expectedSessionId: input.runTargetChannelId,
    });
  return decoded.match<
    { readonly kind: "correlated"; readonly ref: MsgRef } | { readonly kind: "mismatch" }
  >({
    ok: (ref) => ({ kind: "correlated", ref }),
    err: () => ({ kind: "mismatch" }),
  });
}

function workflowProgressRenderSha256(
  content: WorkflowProgressContent,
  revisionSha256: string,
): string {
  return sha256(
    JSON.stringify({
      text: content.text,
      actions: content.actions,
      workflow: content.workflow,
      revision: revisionSha256,
    }),
  );
}

function retryAt(now: number, retryCount: number, retryAfterMs?: number): number {
  const localDelay = Math.min(300_000, 1_000 * 2 ** Math.min(retryCount - 1, 8));
  const providerDelay =
    retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.min(Math.ceil(retryAfterMs), MAX_WORKFLOW_PROGRESS_TIMER_DELAY_MS)
      : 0;
  return Math.ceil(now + Math.max(localDelay, providerDelay));
}

function boundedTimerDelay(delayMs: number): number {
  if (!Number.isFinite(delayMs)) {
    return delayMs > 0 ? MAX_WORKFLOW_PROGRESS_TIMER_DELAY_MS : 0;
  }
  return Math.min(MAX_WORKFLOW_PROGRESS_TIMER_DELAY_MS, Math.max(0, delayMs));
}

type WorkflowProgressScheduledTimeout = { cancel(): void };
type WorkflowProgressProjectionTimer = WorkflowProgressScheduledTimeout & { readonly at: number };
type WorkflowProgressReconciliationCursor = { readonly updatedAt: number; readonly runId: string };
type WorkflowProgressReconciliationPosition =
  | { readonly kind: "start" }
  | { readonly kind: "after"; readonly cursor: WorkflowProgressReconciliationCursor };

export class WorkflowProgressProjector implements WorkflowProgressCardService {
  private readonly logger = createLogger({ module: "workflow-progress-projector" });
  private readonly timers = new Map<string, WorkflowProgressProjectionTimer>();
  private readonly lastEditAt = new Map<string, number>();
  /**
   * Whether a write that nobody has heard of can still change the card of a run. For a card of an earlier life of
   * Core, which has no entry, it always can.
   */
  private readonly unheardWrites = new Map<string, boolean>();
  private readonly recheckAt = new Map<string, number>();
  /** How often in a row the projection of a run has failed without a stored date for the next attempt. */
  private readonly unstoredFailures = new Map<string, number>();
  private readonly actions = new Map<string, CachedActions>();
  private readonly actionRotationTimers = new Map<string, WorkflowProgressScheduledTimeout>();
  private readonly projectionInFlight = new Map<
    string,
    Promise<WorkflowProgressProjectionResult<MsgRef | null>>
  >();
  private subscription: WorkflowProgressProjectorSubscription | null = null;
  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private actionOutboxDrain: Promise<void> | null = null;
  private reconciliationDrain: Promise<void> | null = null;
  private reconciliationRetryTimer: WorkflowProgressScheduledTimeout | null = null;
  private reconciliationPosition: WorkflowProgressReconciliationPosition | null = null;
  private reconciliationRetryCount = 0;
  private readonly reportedFatalPanics = new WeakSet<Panic>();
  private stopping = false;

  constructor(
    private readonly input: {
      bus: LilacBus;
      store: DurableWorkflowStore;
      ports: ReadonlyMap<RegisteredSurfacePlatform, RegisteredSurfaceWorkflowProgressRegistration>;
      subscriptionId: string;
      now?: () => number;
      coalesceMs?: number;
      minEditIntervalMs?: number;
      retryIntervalMs?: number;
      reconciliationBatchSize?: number;
      scheduleTimeout?: (callback: () => void, delayMs: number) => WorkflowProgressScheduledTimeout;
      reportFatalError: (error: Error) => void;
    },
  ) {}

  private superviseDetached(effect: () => Promise<void>, event: string): void {
    const operation = Promise.resolve().then(effect);
    void Promise.allSettled([operation]).then(([settled]) => {
      if (settled.status !== "rejected") return;
      if (isPanic(settled.reason)) {
        if (this.reportedFatalPanics.has(settled.reason)) return;
        this.reportedFatalPanics.add(settled.reason);
        this.input.reportFatalError(settled.reason);
        return;
      }
      const error =
        settled.reason instanceof Error
          ? settled.reason
          : new Error("Opaque detached workflow progress failure");
      this.logger.error(event, formatWorkflowErrorForLog(error));
    });
  }

  private scheduleTimeout(callback: () => void, delayMs: number): WorkflowProgressScheduledTimeout {
    const boundedDelayMs = boundedTimerDelay(delayMs);
    if (this.input.scheduleTimeout) return this.input.scheduleTimeout(callback, boundedDelayMs);
    const timer = setTimeout(callback, boundedDelayMs);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  }

  private startWorkflowProgressSubscriptionResult(): Promise<
    ResultType<WorkflowProgressProjectorSubscription, EventDeliveryStartFailed>
  > {
    return this.input.bus.subscribeTopic(
      "evt.workflow",
      {
        mode: "fanout",
        subscriptionId: this.input.subscriptionId,
        consumerId: workflowConsumerId(this.input.subscriptionId),
        batch: { maxWaitMs: 1_000 },
      },
      async (message): Promise<ResultType<void, WorkflowProgressProjectorStopping>> => {
        if (this.stopping) {
          return Result.err(
            new WorkflowProgressProjectorStopping({
              message: "Workflow progress projector is stopping",
            }),
          );
        }
        if (
          message.type === lilacEventTypes.EvtWorkflowRunChanged ||
          message.type === lilacEventTypes.EvtWorkflowOperationChanged ||
          message.type === lilacEventTypes.EvtWorkflowProgressRequested ||
          message.type === lilacEventTypes.EvtWorkflowUsageChanged ||
          message.type === lilacEventTypes.EvtWorkflowResultReady
        ) {
          this.requestProjection(message.data.runId);
        }
        return Result.ok(undefined);
      },
      workflowProgressProjectorDeliveryPolicy,
    );
  }

  private stopWorkflowProgressSubscriptionResult(
    subscription: WorkflowProgressProjectorSubscription,
  ): Promise<ResultType<void, EventDeliveryStopFailed>> {
    return subscription.stop();
  }

  async start(): Promise<void> {
    this.stopping = false;
    const subscription = adaptWorkflowProgressSubscriptionStartResultToHost(
      await this.startWorkflowProgressSubscriptionResult(),
    );
    this.subscription = subscription;
    this.superviseDetached(async () => {
      const done = await subscription.done;
      if (this.stopping) return;
      done.match({
        ok: () =>
          this.logger.error("Workflow progress projector subscription terminated unexpectedly", {
            error: "Subscription completed without being stopped",
          }),
        err: (error) => {
          this.logger.error(
            "Workflow progress projector subscription terminated unexpectedly",
            formatTaggedErrorForLog(error),
          );
          this.input.reportFatalError(error);
        },
      });
    }, "Workflow progress projector subscription observer failed");

    await this.drainActionOutboxProjections();
    const reconciliationCursor = await this.reconcilePage();
    if (reconciliationCursor) {
      this.reconciliationPosition = { kind: "after", cursor: reconciliationCursor };
      this.startReconciliationDrain();
    }
    this.retryTimer = setInterval(() => {
      this.superviseDetached(async () => {
        this.retryDue();
        await this.drainActionOutboxProjections();
      }, "Workflow progress retry cycle failed");
    }, this.input.retryIntervalMs ?? 1_000);
    this.retryTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.retryTimer) clearInterval(this.retryTimer);
    this.retryTimer = null;
    for (const timer of this.timers.values()) timer.cancel();
    for (const timer of this.actionRotationTimers.values()) timer.cancel();
    this.reconciliationRetryTimer?.cancel();
    this.reconciliationRetryTimer = null;
    this.timers.clear();
    this.actionRotationTimers.clear();
    const subscription = this.subscription;
    this.subscription = null;
    if (subscription) {
      adaptWorkflowProgressSubscriptionStopResultToHost(
        await this.stopWorkflowProgressSubscriptionResult(subscription),
      );
      const done = await subscription.done;
      done.match({
        ok: () => undefined,
        err: (error) => {
          if (error._tag !== "EventDeliveryStopped") {
            this.logger.error(
              "Workflow progress projector subscription terminated",
              formatTaggedErrorForLog(error),
            );
          }
        },
      });
    }
    await this.actionOutboxDrain;
    await this.reconciliationDrain;
    this.reconciliationDrain = null;
    this.reconciliationPosition = null;
    this.reconciliationRetryCount = 0;
    while (this.projectionInFlight.size > 0) {
      await Promise.allSettled(this.projectionInFlight.values());
    }
  }

  requestProjection(runId: string): void {
    if (this.stopping || this.timers.has(runId)) return;
    const now = this.input.now?.() ?? Date.now();
    const last = this.lastEditAt.get(runId) ?? 0;
    const delay = Math.max(
      this.input.coalesceMs ?? 250,
      last + (this.input.minEditIntervalMs ?? 1_000) - now,
    );
    this.scheduleProjectionAfter(runId, Math.max(0, delay));
  }

  resolveTarget(platform: string): RegisteredSurfacePlatform | null {
    return findWorkflowProgressPort(this.input.ports, platform)?.platform ?? null;
  }

  private scheduleProjectionAfter(runId: string, delayMs: number): void {
    if (this.stopping) return;
    const now = this.input.now?.() ?? Date.now();
    const boundedDelayMs = boundedTimerDelay(delayMs);
    const at = now + boundedDelayMs;
    const existing = this.timers.get(runId);
    if (existing && existing.at <= at) return;
    existing?.cancel();
    const timeout = this.scheduleTimeout(() => {
      this.timers.delete(runId);
      this.superviseDetached(async () => {
        const projected = await this.project(runId);
        projected.match({
          ok: () => undefined,
          err: (error) =>
            this.logger.warn("Workflow projection failed", {
              runId,
              ...formatTaggedErrorForLog(error),
            }),
        });
      }, "Workflow projection timer failed");
    }, boundedDelayMs);
    const timer = { at, cancel: timeout.cancel };
    this.timers.set(runId, timer);
  }

  private scheduleProjectionAt(runId: string, attemptAt: number, now: number): void {
    this.scheduleProjectionAfter(runId, Math.max(0, attemptAt - now));
  }

  async ensureInitialCard(runId: string): Promise<MsgRef> {
    const messageRef = adaptWorkflowProgressProjectionResultToHost(await this.project(runId, true));
    if (!messageRef) {
      return adaptWorkflowProgressProjectionResultToHost(
        Result.err(
          workflowProgressProjectionFailure(
            `Workflow run ${runId} has no supported durable progress target`,
          ),
        ),
      );
    }
    return messageRef;
  }

  async reconcile(): Promise<void> {
    if (this.stopping) return;
    this.reconciliationRetryTimer?.cancel();
    this.reconciliationRetryTimer = null;
    if (this.reconciliationDrain) return await this.reconciliationDrain;
    if (!this.reconciliationPosition) this.reconciliationPosition = { kind: "start" };
    this.startReconciliationDrain();
    await this.reconciliationDrain;
  }

  private startReconciliationDrain(): void {
    if (this.stopping || this.reconciliationDrain || !this.reconciliationPosition) return;
    const operation = Promise.resolve().then(async () => this.drainReconciliationPages());
    const drain = Promise.allSettled([operation]).then(([settled]) => {
      this.reconciliationDrain = null;
      if (settled.status === "fulfilled") return;
      if (isPanic(settled.reason)) {
        this.reconciliationPosition = null;
        this.reconciliationRetryCount = 0;
        if (this.reportedFatalPanics.has(settled.reason)) return;
        this.reportedFatalPanics.add(settled.reason);
        this.input.reportFatalError(settled.reason);
        return;
      }
      const error =
        settled.reason instanceof Error
          ? settled.reason
          : new Error("Opaque owned workflow progress failure");
      this.logger.error(
        "Workflow background projection reconciliation failed",
        formatWorkflowErrorForLog(error),
      );
      this.scheduleReconciliationRetry();
    });
    this.reconciliationDrain = drain;
  }

  private scheduleReconciliationRetry(): void {
    if (this.stopping || this.reconciliationRetryTimer || !this.reconciliationPosition) return;
    const delayMs = Math.min(
      MAX_WORKFLOW_PROGRESS_RECONCILIATION_RETRY_DELAY_MS,
      1_000 * 2 ** Math.min(this.reconciliationRetryCount, 6),
    );
    this.reconciliationRetryCount += 1;
    this.reconciliationRetryTimer = this.scheduleTimeout(() => {
      this.reconciliationRetryTimer = null;
      if (this.stopping) return;
      this.startReconciliationDrain();
    }, delayMs);
  }

  private async drainReconciliationPages(): Promise<void> {
    while (this.reconciliationPosition && !this.stopping) {
      const position = this.reconciliationPosition;
      const next = await this.reconcilePage(
        position.kind === "after" ? position.cursor : undefined,
      );
      this.reconciliationRetryCount = 0;
      this.reconciliationPosition = next ? { kind: "after", cursor: next } : null;
    }
  }

  private hasMatchingPermanentGate(run: WorkflowRun): boolean {
    const target = run.progressTarget;
    if (!target) return false;
    const binding = adaptToolResultToHost(this.input.store.getSurfaceBinding(run.runId));
    if (!binding?.permanentFailure || !sameWorkflowProgressTarget(binding.target, target)) {
      return false;
    }
    const registration = findWorkflowProgressPort(this.input.ports, target.platform);
    const configurationRevision = workflowProgressConfigurationRevision(target, registration);
    return binding.permanentFailure.configurationRevision === configurationRevision;
  }

  private async reconcilePage(
    after?: WorkflowProgressReconciliationCursor,
  ): Promise<WorkflowProgressReconciliationCursor | undefined> {
    const batchSize = Math.max(
      1,
      Math.floor(
        this.input.reconciliationBatchSize ?? WORKFLOW_PROGRESS_STARTUP_RECONCILIATION_BATCH_SIZE,
      ),
    );
    const pendingRuns = adaptToolResultToHost(
      this.input.store.listRunsNeedingProjectionReconciliation({
        limit: batchSize,
        ...(after === undefined ? {} : { after }),
      }),
    );
    for (const run of pendingRuns) {
      if (this.stopping) return undefined;
      if (this.hasMatchingPermanentGate(run)) continue;
      const projected = await this.project(run.runId, false, true);
      projected.match({
        ok: () => undefined,
        err: (error) =>
          this.logger.warn("Workflow projection reconciliation failed", {
            runId: run.runId,
            ...formatTaggedErrorForLog(error),
          }),
      });
    }
    if (pendingRuns.length < batchSize) return undefined;
    const last = pendingRuns.at(-1);
    return last ? { updatedAt: last.updatedAt, runId: last.runId } : undefined;
  }

  private retryDue(): void {
    const now = this.input.now?.() ?? Date.now();
    const bindings = this.input.store.listSurfaceBindings({ dueBefore: now, limit: 1_000 });
    if (bindings.isErr()) {
      this.logger.warn(
        "Workflow projection retry read failed",
        formatTaggedErrorForLog(bindings.error),
      );
      return;
    }
    for (const binding of bindings.value) {
      this.requestProjection(binding.runId);
    }
  }

  private async drainActionOutboxProjections(): Promise<void> {
    if (this.actionOutboxDrain) return await this.actionOutboxDrain;
    const drain = this.drainPendingActionOutboxProjections();
    this.actionOutboxDrain = drain;
    await drain.finally(() => {
      if (this.actionOutboxDrain === drain) this.actionOutboxDrain = null;
    });
  }

  private async drainPendingActionOutboxProjections(): Promise<void> {
    const entries = this.input.store.listPendingActionOutboxProjections();
    if (entries.isErr()) {
      this.logger.warn(
        "Workflow action outbox projection read failed",
        formatTaggedErrorForLog(entries.error),
      );
      return;
    }
    for (const entry of entries.value) {
      const projected = await this.project(entry.runId);
      if (projected.isErr()) {
        this.logger.warn("Workflow action outbox projection failed", {
          outboxId: entry.outboxId,
          runId: entry.runId,
          ...formatTaggedErrorForLog(projected.error),
        });
        continue;
      }
      if (
        !this.input.store.markActionOutboxProjected({
          outboxId: entry.outboxId,
          now: this.input.now?.() ?? Date.now(),
        })
      ) {
        this.logger.warn("Workflow action outbox projection was already completed", {
          outboxId: entry.outboxId,
          runId: entry.runId,
        });
      }
    }
  }

  private async project(
    runId: string,
    requireMessage = false,
    verifyExisting = false,
  ): Promise<WorkflowProgressProjectionResult<MsgRef | null>> {
    const previous = this.projectionInFlight.get(runId);
    let projection: Promise<WorkflowProgressProjectionResult<MsgRef | null>>;
    projection = (async () => {
      if (previous) await Promise.allSettled([previous]);
      return await this.projectUntilStored(runId, requireMessage, verifyExisting);
    })();
    this.projectionInFlight.set(runId, projection);
    return await projection.finally(() => {
      if (this.projectionInFlight.get(runId) === projection) {
        this.projectionInFlight.delete(runId);
      }
    });
  }

  private async projectUntilStored(
    runId: string,
    requireMessage: boolean,
    verifyExisting: boolean,
  ): Promise<WorkflowProgressProjectionResult<MsgRef | null>> {
    const projection = this.projectRun(runId, requireMessage, verifyExisting);
    const [settled] = await Promise.allSettled([projection]);
    const isStored =
      settled.status === "fulfilled" && settled.value.match({ ok: () => true, err: () => false });
    if (isStored) this.unstoredFailures.delete(runId);
    else this.retryUnstored(runId);
    return await projection;
  }

  /** The store can refuse the card of a run together with the date of the next attempt, also after the card was sent. */
  private retryUnstored(runId: string): void {
    if (this.timers.has(runId)) return;
    const isGone = this.input.store.getRun(runId).match({
      ok: (run) => run === null,
      err: () => false,
    });
    if (isGone) return;
    const now = this.input.now?.() ?? Date.now();
    const failures = (this.unstoredFailures.get(runId) ?? 0) + 1;
    this.unstoredFailures.set(runId, failures);
    this.unheardWrites.set(runId, true);
    this.scheduleProjectionAt(runId, retryAt(now, failures), now);
  }

  /** The run can have left its state and come back to it since the last draw. */
  private areUnused({ ids }: CachedActions): boolean {
    return [...ids.values()].every((token) =>
      this.input.store.getSurfaceActionByTokenSha256(sha256(token)).match({
        ok: (action) => action?.consumedAt === null,
        err: () => false,
      }),
    );
  }

  private issueActions(
    runId: string,
    view: WorkflowProgressView,
    messageRef: MsgRef | null,
    now: number,
  ): CachedActions {
    const expectedUserId = view.run.origin.userId;
    const expectedPlatform = view.run.origin.client;
    const key = `${view.run.state}:${expectedPlatform}:${expectedUserId}:${view.availableActions.join(",")}`;
    const cached = this.actions.get(runId);
    if (cached?.key === key && cached.expiresAt > now + 60_000 && this.areUnused(cached))
      return cached;

    const ids = new Map<WorkflowSurfaceActionKind, string>();
    const recordIds: string[] = [];
    const expiresAt = now + 86_400_000;
    if (
      expectedUserId &&
      expectedPlatform &&
      findWorkflowProgressPort(this.input.ports, expectedPlatform) !== undefined &&
      expectedPlatform === view.run.progressTarget?.platform
    ) {
      for (const kind of view.availableActions) {
        const token = crypto.randomUUID();
        const actionId = `wfaction:${crypto.randomUUID()}`;
        if (
          !this.input.store.createSurfaceAction({
            actionId,
            tokenSha256: sha256(token),
            runId,
            kind,
            expectedPlatform,
            expectedUserId,
            expectedMessageRef: messageRef,
            expiresAt: now + 86_400_000,
            consumedAt: null,
            consumedByPlatform: null,
            consumedByUserId: null,
            createdAt: now,
          })
        ) {
          continue;
        }
        ids.set(kind, token);
        recordIds.push(actionId);
      }
    }
    const next = { key, ids, recordIds, expiresAt };
    this.actions.set(runId, next);
    return next;
  }

  private writeRetryableFailure(
    binding: WorkflowSurfaceBinding,
    message: string,
    now: number,
    retryAfterMs?: number,
    overrides?: Partial<Pick<typeof binding, "messageRef" | "lastRenderedSha256">>,
  ): void {
    const retryCount = binding.retryCount + 1;
    const nextAttemptAt = retryAt(now, retryCount, retryAfterMs);
    this.input.store.upsertSurfaceBinding({
      ...binding,
      ...overrides,
      lastError: message,
      retryCount,
      nextAttemptAt,
      permanentFailure: null,
      updatedAt: now,
    });
    this.scheduleProjectionAt(binding.runId, nextAttemptAt, now);
  }

  /** A card whose run cannot be read is due as well, but not each second. */
  private deferUnreadableRun(runId: string, message: string, now: number): void {
    const binding = this.input.store.getSurfaceBinding(runId).unwrapOr(null);
    if (binding?.nextAttemptAt === 0) this.writeRetryableFailure(binding, message, now);
  }

  private writePermanentFailure(
    binding: WorkflowSurfaceBinding,
    failure: WorkflowProgressPermanentFailure,
    now: number,
    overrides?: Partial<Pick<typeof binding, "messageRef" | "lastRenderedSha256">>,
  ): void {
    const nextBinding = {
      ...binding,
      ...overrides,
      lastError: failure.message,
      nextAttemptAt: null,
      permanentFailure: failure,
      updatedAt: now,
    };
    this.input.store.commitSurfaceBindingWithActionRevocation(nextBinding, now);
    this.invalidateActionCache(binding.runId);
  }

  private invalidateActionCache(runId: string): void {
    this.actions.delete(runId);
    const timer = this.actionRotationTimers.get(runId);
    timer?.cancel();
    this.actionRotationTimers.delete(runId);
  }

  private scheduleActionRotation(runId: string, issued: CachedActions, now: number): void {
    const prior = this.actionRotationTimers.get(runId);
    prior?.cancel();
    this.actionRotationTimers.delete(runId);
    if (this.stopping || issued.recordIds.length === 0) return;
    const timer = this.scheduleTimeout(
      () => {
        this.actionRotationTimers.delete(runId);
        this.superviseDetached(async () => {
          this.requestProjection(runId);
        }, "Workflow action rotation timer failed");
      },
      Math.max(1_000, issued.expiresAt - now - 60_000),
    );
    this.actionRotationTimers.set(runId, timer);
  }

  private commitProjection(
    binding: WorkflowSurfaceBinding,
    shownRun: WorkflowRun,
    nextAttemptAt: number | null,
    actionIds: readonly string[],
  ): void {
    this.input.store.commitSurfaceProjection({
      binding: {
        ...binding,
        lastError: null,
        retryCount: 0,
        nextAttemptAt,
        permanentFailure: null,
        updatedAt: this.input.now?.() ?? Date.now(),
      },
      actionIds,
      shownRun,
    });
  }

  /** When to write the card again although it seems to be right. */
  private nextLookAt(runId: string, isEdit: boolean, startedAt: number): number | null {
    const now = this.input.now?.() ?? Date.now();
    const duration = now - startedAt;
    const isSlow = duration < 0 || duration >= SLOW_EDIT_MS;
    const isUnsure = this.unheardWrites.get(runId) ?? true;
    this.unheardWrites.set(runId, false);
    // The surface can have returned the message of an earlier attempt, which shows what the run was then.
    if (!isEdit) return isUnsure ? 0 : null;
    if (isUnsure || isSlow) this.recheckAt.set(runId, now + RECHECK_AFTER_MS);
    const recheckAt = this.recheckAt.get(runId);
    if (recheckAt !== undefined && recheckAt > now) return recheckAt;
    this.recheckAt.delete(runId);
    return null;
  }

  /** Throws while the store cannot say it, because "no" lets Core post the card again. */
  private isActionOf(runId: string, token: string): boolean {
    const read = this.input.store.getSurfaceActionByTokenSha256(sha256(token));
    const action = read.tryRecover((error) =>
      error instanceof DurableWorkflowSqliteDriverFailure ? Result.err(error) : Result.ok(null),
    );
    return adaptToolResultToHost(action)?.runId === runId;
  }

  /** A card can be there although Core has not heard of it, and the surface forgets its key after a while. */
  private async findPostedCard(
    { platform, port }: RegisteredSurfaceWorkflowProgressRegistration,
    { runId, target, createdAt }: WorkflowSurfaceBinding,
    view: WorkflowProgressView,
  ): Promise<ResultType<MsgRef | null, WorkflowProgressSurfaceCallFailed>> {
    if (!port.findCard) return Result.ok(null);
    const { store } = this.input;
    const { requestId } = view.run.origin;
    const heading = workflowProgressHeading(view);
    const shown = renderWorkflowProgressView({ view, platform, actions: [] }).text;
    const found: ResultType<MsgRef | null, WorkflowProgressCheckFailure> = await port.findCard(
      target.channelId,
      {
        postedAfter: createdAt,
        ...(requestId === null ? {} : { requestId }),
        isCard: ({ messageId, text, actionIds, isDated }) => {
          if (actionIds.length > 0) return actionIds.some((token) => this.isActionOf(runId, token));
          // The card of an ended run does not change, so its text tells which one it is when the clock of Core was wrong.
          const isLikeIt = isDated ? text.startsWith(heading) : showsSameEnd(text, shown);
          return isLikeIt && store.getSurfaceMessageOwner(target.channelId, messageId) === null;
        },
      },
    );
    return found.match<ResultType<MsgRef | null, WorkflowProgressSurfaceCallFailed>>({
      ok: (ref) => Result.ok(ref),
      err: ({ error }) =>
        error.reason === "unavailable" || error.reason === "rate-limited"
          ? Result.err(progressSurfaceCallFailed(error))
          : Result.ok(null),
    });
  }

  private async projectRun(
    runId: string,
    requireMessage: boolean,
    verifyExisting: boolean,
  ): Promise<WorkflowProgressProjectionResult<MsgRef | null>> {
    const now = this.input.now?.() ?? Date.now();
    const runResult = this.input.store.getRun(runId);
    if (runResult.isErr()) {
      this.deferUnreadableRun(runId, runResult.error.message, now);
      return Result.err(workflowProgressProjectionFailure(runResult.error.message));
    }
    const run = runResult.value;
    if (run?.progressTarget === null) {
      if (requireMessage) {
        return Result.err(
          workflowProgressProjectionFailure(
            `Workflow run ${runId} has no supported durable progress target`,
          ),
        );
      }
      return Result.ok(null);
    }

    const viewResult = await buildWorkflowProgressViewResult({
      store: this.input.store,
      runId,
      now,
    });
    if (viewResult.isErr()) {
      this.deferUnreadableRun(runId, viewResult.error.message, now);
      return Result.err(workflowProgressProjectionFailure(viewResult.error.message));
    }
    const view = viewResult.value;
    const target = view.run.progressTarget;
    if (!target) {
      return Result.err(
        workflowProgressProjectionFailure(
          `Workflow run ${runId} has no supported durable progress target`,
        ),
      );
    }
    const registration = findWorkflowProgressPort(this.input.ports, target.platform);
    const existingResult = this.input.store.getSurfaceBinding(runId);
    if (existingResult.isErr())
      return Result.err(workflowProgressProjectionFailure(existingResult.error.message));
    let existing = existingResult.value;
    let messageRef: MsgRef | null = null;
    if (existing && !sameWorkflowProgressTarget(existing.target, target)) {
      existing = {
        ...existing,
        target,
        messageRef: null,
        lastRenderedSha256: null,
        lastError: null,
        retryCount: 0,
        nextAttemptAt: DUE,
        permanentFailure: null,
        updatedAt: now,
      };
      this.input.store.commitSurfaceBindingWithActionRevocation(existing, now);
      this.invalidateActionCache(runId);
    }
    if (existing?.messageRef && registration) {
      const correlated = correlateWorkflowProgressMessageRef({
        registration,
        runTargetChannelId: target.channelId,
        bindingTarget: existing.target,
        messageRef: existing.messageRef,
      });
      switch (correlated.kind) {
        case "correlated":
          messageRef = correlated.ref;
          break;
        case "mismatch":
          existing = {
            ...existing,
            target,
            messageRef: null,
            lastRenderedSha256: null,
            lastError: null,
            retryCount: 0,
            nextAttemptAt: DUE,
            permanentFailure: null,
            updatedAt: now,
          };
          this.input.store.commitSurfaceBindingWithActionRevocation(existing, now);
          this.invalidateActionCache(runId);
          break;
      }
    }
    if (!existing) {
      existing = {
        runId,
        target,
        messageRef: null,
        lastRenderedSha256: null,
        lastError: null,
        retryCount: 0,
        nextAttemptAt: DUE,
        permanentFailure: null,
        createdAt: now,
        updatedAt: now,
      };
      this.input.store.upsertSurfaceBinding(existing);
      this.unheardWrites.set(runId, false);
    }
    const { nextAttemptAt } = existing;
    const isDue = nextAttemptAt !== null && nextAttemptAt <= now;
    if (existing.retryCount > 0 && nextAttemptAt !== null && !isDue) {
      this.scheduleProjectionAt(runId, nextAttemptAt, now);
      if (!requireMessage) return Result.ok(messageRef);
      return Result.err(
        workflowProgressProjectionFailure(
          `Workflow progress retry is deferred until ${nextAttemptAt}`,
        ),
      );
    }
    const configurationRevision = workflowProgressConfigurationRevision(target, registration);
    if (existing.permanentFailure) {
      if (existing.permanentFailure.configurationRevision === configurationRevision) {
        if (!requireMessage) return Result.ok(messageRef);
        return Result.err(workflowProgressProjectionFailure(existing.permanentFailure.message));
      }
      existing = {
        ...existing,
        lastError: null,
        retryCount: 0,
        nextAttemptAt: DUE,
        permanentFailure: null,
        updatedAt: now,
      };
      this.input.store.commitSurfaceBindingWithActionRevocation(existing, now);
      this.invalidateActionCache(runId);
    }
    if (!registration) {
      const message = `Workflow run ${runId} has no declared durable progress port`;
      this.writePermanentFailure(
        existing,
        {
          operation: "check-message",
          reason: "missing-port",
          configurationRevision,
          message,
          failedAt: now,
        },
        now,
      );
      if (!requireMessage) return Result.ok(messageRef);
      return Result.err(workflowProgressProjectionFailure(message));
    }
    const { platform, port } = registration;
    let replacedMessageId: string | null = null;
    if (messageRef && (verifyExisting || (isDue && existing.retryCount > 0))) {
      const checked = await port.checkMessage({
        channelId: messageRef.channelId,
        messageId: messageRef.messageId,
      });
      if (checked.isErr()) {
        const error = progressSurfaceCallFailed(checked.error.error);
        switch (error.failure.disposition) {
          case "retryable":
            this.writeRetryableFailure(existing, error.message, now, error.failure.retryAfterMs);
            break;
          case "permanent":
            this.writePermanentFailure(
              existing,
              {
                operation: error.failure.operation,
                reason: error.failure.reason,
                configurationRevision: port.configurationRevision,
                message: error.message,
                failedAt: now,
              },
              now,
            );
            if (!requireMessage) return Result.ok(messageRef);
            break;
        }
        return Result.err(error);
      }
      if (checked.value === "missing") {
        replacedMessageId = messageRef.messageId;
        messageRef = null;
      }
    }

    let cardKeySince = existing.createdAt;
    if (!messageRef && isCardKeyForgotten(cardKeySince, now)) {
      const found = await this.findPostedCard(registration, existing, view);
      if (found.isErr()) {
        const { error } = found;
        this.writeRetryableFailure(existing, error.message, now, error.failure.retryAfterMs);
        return Result.err(error);
      }
      if (found.value) {
        messageRef = found.value;
        existing = { ...existing, lastRenderedSha256: null };
      }
      cardKeySince = now;
    }

    const issued = this.issueActions(runId, view, messageRef, now);
    const content: WorkflowProgressContent = {
      ...renderWorkflowProgressView({
        view,
        platform,
        actions: toSurfaceActions({ view, actionIds: issued.ids }),
      }),
      workflow: buildWorkflowProgressCard(view),
    };
    const renderedSha256 = workflowProgressRenderSha256(content, view.revision.sourceSha256);
    const isRendered = existing.lastRenderedSha256 === renderedSha256;
    if (messageRef && isRendered && !isDue) return Result.ok(messageRef);

    const isEdit = messageRef !== null;
    const cardKey = JSON.stringify(["workflow-card", runId, replacedMessageId]);
    const projected = await writeProgressMessage(port, messageRef, target, content, {
      cardKey,
      cardKeySince,
    });
    if (projected.isErr()) {
      const { error } = projected;
      switch (error._tag) {
        case "WorkflowProgressSurfaceCreated":
          this.writeRetryableFailure(existing, error.message, now, undefined, {
            messageRef: error.createdRef,
            lastRenderedSha256: existing.lastRenderedSha256,
          });
          if (requireMessage) return Result.ok(error.createdRef);
          return Result.err(error);
        case "WorkflowProgressSurfaceNotFound":
          // Someone has deleted the card of a run that has nothing more to say.
          if (messageRef && isRendered && view.run.terminalAt !== null) {
            this.commitProjection({ ...existing, messageRef }, view.run, null, []);
            return Result.ok(messageRef);
          }
          // The next attempt looks for the message, and names the new card after the one that it replaces.
          this.writeRetryableFailure(existing, error.message, now, undefined, {
            lastRenderedSha256: null,
          });
          break;
        case "WorkflowProgressSurfaceCallFailed":
          switch (error.failure.disposition) {
            case "retryable":
              if (error.failure.reason === "unavailable") this.unheardWrites.set(runId, true);
              this.writeRetryableFailure(existing, error.message, now, error.failure.retryAfterMs);
              break;
            case "permanent":
              this.writePermanentFailure(
                existing,
                {
                  operation: error.failure.operation,
                  reason: error.failure.reason,
                  configurationRevision: port.configurationRevision,
                  message: error.message,
                  failedAt: now,
                },
                now,
              );
              if (!requireMessage) return Result.ok(messageRef);
              break;
          }
          break;
      }
      if (requireMessage)
        return Result.err(
          workflowProgressProjectionFailure(
            `Workflow run ${runId} was persisted, but its initial progress card could not be created: ${error.message}`,
          ),
        );
      return Result.err(error);
    }
    const projectedRef = projected.value;
    this.commitProjection(
      { ...existing, target, messageRef: projectedRef, lastRenderedSha256: renderedSha256 },
      view.run,
      this.nextLookAt(runId, isEdit, now),
      issued.recordIds,
    );
    this.lastEditAt.set(runId, now);
    this.scheduleActionRotation(runId, issued, now);
    return Result.ok(projectedRef);
  }
}
