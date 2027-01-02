import { rethrowPanic } from "@stanley2058/lilac-utils/mcp-error-format";
import { captureError } from "@stanley2058/lilac-utils/error-capture";
import {
  RetryBudget,
  retryTemporary,
  type RetryClock,
} from "@stanley2058/lilac-utils/retry-temporary";
import {
  EventDeliveryStartFailed,
  EventFetchContractInvalid,
  lilacEventTypes,
  outReqTopic,
  type Cursor,
  type DecodedLilacMessageForTopic,
  type DeliveryDisposition,
  type EventDeliveryDoneError,
  type EventDeliveryStopFailed,
  type EventFetchTransportFailed,
  type LilacBus,
  type LilacDataForType,
} from "@stanley2058/lilac-event-bus";
import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import { Panic, Result, TaggedError, type Result as ResultType } from "better-result";

import { createLogger, env, formatTaggedErrorForLog } from "@stanley2058/lilac-utils";
import type { Logger } from "@stanley2058/simple-module-logger";

import { surfaceRetryAfterMs } from "@stanley2058/lilac-surface-contracts/adapter";
import type {
  SurfaceAdapter,
  SurfaceOutputPart,
  SurfaceOutputPartDisposition,
  SurfaceOutputResult,
  SurfaceOutputStream,
  SurfaceOperationError,
  SurfaceOperationResult,
  StartOutputOpts,
  TypingIndicatorSubscription,
} from "@stanley2058/lilac-surface-contracts/adapter";
import type {
  MsgRef,
  SessionRef,
  SurfaceAttachment,
} from "@stanley2058/lilac-surface-contracts/types";
import type {
  RegisteredSurfacePlatform,
  SurfaceIngressAcknowledgementCleanupFailed,
  SurfaceRelayPolicy,
  SurfaceReplyTargetInvalid,
  SurfaceRefInvalid,
} from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import { requireSurfaceRelayPolicyRefs } from "@stanley2058/lilac-surface-contracts/produced-ref-guard";

import { parseRequestControlFromRaw } from "./bus-agent-runner/raw";
import { resolveReplyDeliveryFromFinalText } from "@stanley2058/lilac-surface-contracts/reply-directive";

import { withBlankLineBetweenTextParts } from "@stanley2058/lilac-transcript/assistant-text-history";
import {
  TranscriptStoreSqliteDriverFailure,
  type TranscriptStore,
} from "@stanley2058/lilac-transcript/transcript-store";
import { consumerId } from "@stanley2058/lilac-event-bus/event-bus-consumer";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import { formatBridgeTaggedErrorForLog } from "@stanley2058/lilac-surface-contracts/bridge-log";
import {
  createRelayStreamState,
  reduceRelayStreamEvent,
  withoutStreamPhaseBoundary,
} from "./relay-output-reducer";
import {
  finishDiscordMessageLatencyTrace,
  recordRequestLatencyStage,
} from "@stanley2058/lilac-surface-contracts/request-latency-trace";
import type { AnswerMessage } from "@stanley2058/lilac-surface-contracts/answer-messages";
import {
  ANSWER_REPAIR_MS,
  AnswerWrites,
  answerValueOr,
  changedLanes,
  shortenLanes,
  continueDelayMs,
  repairDeadline,
  openAnswerMessages,
  missingFilesNotice,
  withAddedText,
  type EndedLane,
  type RelayAnswerStore,
} from "./relay-answer";
import {
  AnswerStoreFailed,
  type StoredAnswer,
} from "@stanley2058/lilac-request-delivery/answer-store";
import {
  isTemporaryMaterializationFailure,
  materializeSurfaceOutputAttachment,
} from "./generated-output-materialization";

class CmdRequestRequiredHeadersMissing extends TaggedError("CmdRequestRequiredHeadersMissing")<{
  readonly message: string;
}> {}

class CmdRequestCancelFailed extends TaggedError("CmdRequestCancelFailed")<{
  readonly cause: BusToAdapterEffectFailed;
  readonly message: string;
}> {}

class RelayEventCorrelationInvalid extends TaggedError("RelayEventCorrelationInvalid")<{
  readonly message: string;
}> {}

type CmdRequestDeliveryError =
  | AnswerStoreFailed
  | CmdRequestRequiredHeadersMissing
  | CmdRequestCancelFailed
  | RelayEventCorrelationInvalid;

function applyCmdRequestDeliveryPolicy(error: CmdRequestDeliveryError): DeliveryDisposition {
  switch (error._tag) {
    case "AnswerStoreFailed":
      return "retry";
    case "CmdRequestRequiredHeadersMissing":
      return "dead-letter";
    case "CmdRequestCancelFailed":
      return "commit";
    case "RelayEventCorrelationInvalid":
      return "dead-letter";
  }
}

class CmdSurfaceRequiredHeadersMissing extends TaggedError("CmdSurfaceRequiredHeadersMissing")<{
  readonly message: string;
}> {}

class CmdSurfaceReanchorFailed extends TaggedError("CmdSurfaceReanchorFailed")<{
  readonly cause: BusToAdapterEffectFailed;
  readonly message: string;
}> {}

class CmdSurfaceReplyTargetInvalid extends TaggedError("CmdSurfaceReplyTargetInvalid")<{
  readonly cause: SurfaceRefInvalid;
  readonly message: string;
}> {}

type CmdSurfaceDeliveryError =
  | AnswerStoreFailed
  | CmdSurfaceRequiredHeadersMissing
  | CmdSurfaceReanchorFailed
  | CmdSurfaceReplyTargetInvalid
  | RelayEventCorrelationInvalid;

function applyCmdSurfaceDeliveryPolicy(error: CmdSurfaceDeliveryError): DeliveryDisposition {
  switch (error._tag) {
    case "AnswerStoreFailed":
      return "retry";
    case "CmdSurfaceRequiredHeadersMissing":
      return "dead-letter";
    case "CmdSurfaceReanchorFailed":
    case "CmdSurfaceReplyTargetInvalid":
      return "commit";
    case "RelayEventCorrelationInvalid":
      return "dead-letter";
  }
}

class EvtRequestRequiredHeadersMissing extends TaggedError("EvtRequestRequiredHeadersMissing")<{
  readonly message: string;
}> {}

class EvtRequestStopTypingFailed extends TaggedError("EvtRequestStopTypingFailed")<{
  readonly cause: BusToAdapterEffectFailed;
  readonly message: string;
}> {}

class EvtRequestReplyTargetInvalid extends TaggedError("EvtRequestReplyTargetInvalid")<{
  readonly cause: SurfaceReplyTargetInvalid;
  readonly message: string;
}> {}

class EvtRequestRelayStartFailed extends TaggedError("EvtRequestRelayStartFailed")<{
  readonly cause:
    | EventDeliveryStartFailed
    | EventFetchTransportFailed
    | AnswerStoreFailed
    | BusToAdapterEffectFailed;
  readonly deferred?: boolean;
  readonly message: string;
}> {}

type EvtRequestDeliveryError =
  | EvtRequestRequiredHeadersMissing
  | EvtRequestStopTypingFailed
  | EvtRequestReplyTargetInvalid
  | EvtRequestRelayStartFailed
  | RelayEventCorrelationInvalid;

function applyEvtRequestDeliveryPolicy(error: EvtRequestDeliveryError): DeliveryDisposition {
  switch (error._tag) {
    case "EvtRequestRequiredHeadersMissing":
      return "dead-letter";
    case "EvtRequestReplyTargetInvalid":
      return "dead-letter";
    case "EvtRequestStopTypingFailed":
      return "commit";
    case "EvtRequestRelayStartFailed":
      // The stored answer has its own continuation, even if this event is never delivered again.
      return error.deferred ? "commit" : "retry";
    case "RelayEventCorrelationInvalid":
      return "dead-letter";
  }
}

class OutReqPushFailed extends TaggedError("OutReqPushFailed")<{
  readonly cause: BusToAdapterEffectFailed;
  readonly message: string;
}> {}

class OutReqFinishFailed extends TaggedError("OutReqFinishFailed")<{
  readonly cause: BusToAdapterEffectFailed;
  readonly message: string;
}> {}

type OutReqDeliveryError = OutReqPushFailed | OutReqFinishFailed | RelayEventCorrelationInvalid;

type BusToAdapterEffect =
  | "abort-output"
  | "cancel-active-relay"
  | "cleanup-skipped-output"
  | "clear-ingress-acknowledgement"
  | "continue-answer"
  | "delete-transcript-checkpoint"
  | "finish-output"
  | "link-transcript"
  | "publish-output-created"
  | "push-output"
  | "read-answer"
  | "reanchor-output"
  | "find-failure-notice"
  | "send-failure-notice"
  | "start-output"
  | "start-typing"
  | "stop-output-subscription"
  | "stop-relay"
  | "stop-typing"
  | "unlink-output";

export class BusToAdapterEffectFailed extends TaggedError("BusToAdapterEffectFailed")<{
  readonly operation: BusToAdapterEffect;
  readonly cause: unknown;
  /** Set for a plain throw only, so provider text from a surface error stays out of the logs. */
  readonly causeErrorMessage?: string;
  readonly message: string;
}> {}

function applyOutReqDeliveryPolicy(error: OutReqDeliveryError): DeliveryDisposition {
  switch (error._tag) {
    case "OutReqPushFailed":
    case "OutReqFinishFailed":
      return "stop";
    case "RelayEventCorrelationInvalid":
      return "dead-letter";
  }
}

const RELAY_START_RETRY_MS = 500;
/** For how long a surface can still apply a write of a process that has ended. */
const LATE_WRITE_LIMIT_MS = 75_000;
/** How often Core looks whether a relay still waits for output although its request has ended. */
const WAITING_RELAY_LOOK_MS = 60_000;
/** For how long the last output of a request that has ended can take to arrive. */
const LAST_OUTPUT_LIMIT_MS = 30_000;
const FAILURE_PART = "failure";
const OUTPUT_SCAN_BATCH = 1_000;
const FAILED_OUTPUT_NOTICE = "This answer could not be posted in full. Ask me to send it again.";

/** Whether the message has text that stays. A preview goes when the final reply is there. */
function isTextPart(part: string): boolean {
  return part.startsWith("text:") || part.startsWith("final:");
}

/** The output as text, without what a surface adds to it or takes from it. */
function lettersOf(text: string): string {
  return text.replaceAll(/[^\p{L}\p{N}]+/gu, "");
}

/** Whether the output has the text, also when the run has taken it back. */
function hasSaid(events: readonly OutputEvent[], text: string): boolean {
  const said: string[] = [];
  let state = createRelayStreamState();
  for (const { msg } of events) {
    if (msg.type === lilacEventTypes.EvtAgentOutputResponseBinary) continue;
    if (msg.type === lilacEventTypes.EvtAgentOutputResponseText) {
      said.push(msg.data.finalText);
      continue;
    }
    if (msg.type === lilacEventTypes.EvtAgentOutputTextReset) said.push(state.fullText);
    state = reduceRelayStreamEvent(state, msg).state;
  }
  const letters = lettersOf(text);
  return [...said, state.fullText].some((known) => lettersOf(known).includes(letters));
}

/** Messages and embeds can lose the whitespace at their ends. */
function withoutWhitespace(text: string): string {
  return text.replaceAll(/\s+/g, "");
}

type OutputEvent = {
  readonly msg: DecodedLilacMessageForTopic<ReturnType<typeof outReqTopic>>;
  readonly cursor: Cursor;
};

/** The output of an answer as a relay has read it. */
type ReadOutput = {
  readonly start: Cursor | undefined;
  readonly events: readonly OutputEvent[];
  /** By the ID of their blobs. */
  readonly files: Map<string, SurfaceAttachment>;
  /** Set when the text is the one that the run has stored, because that does not name the files. */
  readonly mayLackFiles?: boolean;
};

function endOfReadOutput({ start, events }: ReadOutput) {
  const finalRuns = events.flatMap(({ msg }) =>
    msg.type === lilacEventTypes.EvtAgentOutputResponseText ? [msg.data.run ?? 0] : [],
  );
  return { start, last: events.at(-1)?.cursor ?? null, finalRun: Math.max(0, ...finalRuns) };
}

/** A reset can move the same text below a steer. Replaying its old position would post it twice. */
function replayTextLimits(events: readonly OutputEvent[], firstRun: number | undefined) {
  let newest = firstRun ?? 0;
  const current = events.filter(({ msg }) => {
    const run = "run" in msg.data ? msg.data.run : undefined;
    if (run !== undefined && run < newest) return false;
    newest = run ?? newest;
    return (
      msg.type === lilacEventTypes.EvtAgentOutputTextReset ||
      msg.type === lilacEventTypes.EvtAgentOutputDeltaText
    );
  });
  const limits = new Map<Cursor, number>();
  let length = Infinity;
  for (const { msg, cursor } of current.reverse()) {
    if (length !== Infinity) limits.set(cursor, length);
    if (msg.type === lilacEventTypes.EvtAgentOutputTextReset)
      length = Math.min(length, msg.data.text.length);
  }
  return limits;
}

type ResultSubscription = {
  readonly done: Promise<ResultType<void, EventDeliveryDoneError>>;
  stop(): Promise<ResultType<void, EventDeliveryStopFailed>>;
};

export async function captureBusToAdapterEffect<T>(
  operation: BusToAdapterEffect,
  effect: () => Promise<T>,
): Promise<ResultType<T, BusToAdapterEffectFailed>> {
  const attempt = await Result.tryPromise({
    try: async () => {
      return Result.ok(await effect());
    },
    catch: captureError,
  });

  if (attempt.isErr()) {
    const cause = attempt.error.cause;
    rethrowPanic(cause);
    if (cause instanceof BusToAdapterEffectFailed) return Result.err(cause);
    return Result.err(
      new BusToAdapterEffectFailed({
        operation,
        cause,
        causeErrorMessage: cause.message,
        message: `Bus-to-adapter effect failed: ${operation}`,
      }),
    );
  }
  return attempt.value;
}

/** Whether the output event comes before the other one. Redis numbers the events of a stream upwards. */
function isCursorBefore(cursor: Cursor, other: Cursor): boolean {
  const [time = 0, sequence = 0] = cursor.split("-").map(Number);
  const [otherTime = 0, otherSequence = 0] = other.split("-").map(Number);
  return time < otherTime || (time === otherTime && sequence < otherSequence);
}

class SurfaceErrorTag extends Error {
  constructor(readonly errorTag: SurfaceOperationError["_tag"]) {
    super("The surface refused the operation");
    this.name = errorTag;
  }
}

/** Keeps only the tag, because the message of a surface error can hold provider text. */
function relaySurfaceOperationFailure(
  operation: BusToAdapterEffect,
  error: SurfaceOperationError,
): BusToAdapterEffectFailed {
  return new BusToAdapterEffectFailed({
    operation,
    cause: new SurfaceErrorTag(error._tag),
    message: `Surface relay operation '${operation}' failed (${error._tag})`,
  });
}

export function adaptSurfaceOperationToRelay<T>(
  operation: BusToAdapterEffect,
  result: SurfaceOperationResult<T>,
): T {
  return adaptToolResultToHost(
    result.mapError((error) => relaySurfaceOperationFailure(operation, error)),
  );
}

export async function superviseBusToAdapterCleanup(
  effects: readonly (() => Promise<void>)[],
): Promise<void> {
  let failureCause: unknown;
  let failureIsPanic = false;
  let hasFailure = false;
  for (const effect of effects) {
    await Result.tryPromise({
      try: effect,
      catch: (cause) => {
        const panic = Panic.is(cause);
        if (!hasFailure || (panic && !failureIsPanic)) {
          failureCause = cause;
          failureIsPanic = panic;
          hasFailure = true;
        }
      },
    });
  }
  if (hasFailure) throw failureCause;
}

async function runBusToAdapterBestEffort(input: {
  operation: BusToAdapterEffect;
  effect: () => Promise<void>;
  logger?: Logger;
  logLevel?: "debug" | "warn" | "error";
  logMessage?: string;
  context?: Readonly<Record<string, string | number | boolean | undefined>>;
}): Promise<void> {
  const result = await captureBusToAdapterEffect(input.operation, input.effect);
  result.match({
    ok: () => undefined,
    err: (error) => {
      if (!input.logger || !input.logLevel || !input.logMessage) return;
      input.logger[input.logLevel](
        input.logMessage,
        formatBridgeTaggedErrorForLog(error, {
          ...input.context,
          causeErrorMessage: error.causeErrorMessage,
        }),
      );
    },
  });
}

export function logIngressAcknowledgementCleanupFailure(input: {
  readonly logger: Pick<Logger, "warn">;
  readonly error: SurfaceIngressAcknowledgementCleanupFailed;
  readonly requestId: string;
  readonly sessionId: string;
}): void {
  input.logger.warn(
    "failed to clear ingress acknowledgement",
    formatBridgeTaggedErrorForLog(input.error, {
      requestId: input.requestId,
      sessionId: input.sessionId,
      causeErrorTag: input.error.cause.errorTag,
      causeErrorMessage: input.error.cause.errorMessage,
    }),
  );
}

function observeSubscriptionDone(
  subscription: ResultSubscription,
  topic: string,
  logger: Logger,
  onFailure?: (error: Error) => void,
): void {
  const observe = async () => {
    const settled = await Result.tryPromise({ try: () => subscription.done, catch: captureError });
    if (settled.isErr()) {
      const { cause } = settled.error;
      logger.error("event subscription rejected", { topic, errorTag: cause.name });
      onFailure?.(cause);
      return;
    }
    settled.value.match({
      ok: () => undefined,
      err: (error) => {
        logger.error("event subscription stopped", formatBridgeTaggedErrorForLog(error, { topic }));
        onFailure?.(error);
      },
    });
  };
  void observe();
}

async function stopResultSubscription(subscription: ResultSubscription): Promise<void> {
  adaptToolResultToHost(await subscription.stop());
}

function scheduleTimeout(callback: () => void, delayMs: number): () => void {
  const timeout = setTimeout(callback, delayMs);
  return () => clearTimeout(timeout);
}

function parseRouterSessionMode(raw: string | undefined): "mention" | "active" | undefined {
  if (raw === "mention" || raw === "active") return raw;
  return undefined;
}

type ActiveRelay = {
  sessionId: string;
  stopTyping(): Promise<void>;
  stop(): Promise<void>;
  cancel(): Promise<ResultType<void, AnswerStoreFailed>>;
  hasEnded(): boolean;
  /** Whether it has not read the end of the answer, and nothing has come for a while. */
  isWaiting(): boolean;
  /** Leaves the end of the answer to whoever comes back to it. */
  stopWaiting(): void;
  reanchor(input: {
    inheritReplyTo: boolean;
    mode?: "steer" | "interrupt";
    replyTo?: MsgRef;
  }): Promise<ResultType<void, AnswerStoreFailed>>;
};

export function mergeContinuationText(existing: string, continuation: string): string {
  if (existing.length === 0) return continuation;
  if (continuation.length === 0) return existing;
  if (continuation.startsWith(existing)) return continuation;

  const overlap = longestSuffixPrefixOverlap(existing, continuation);
  if (overlap === 0) {
    return `${existing}${withBlankLineBetweenTextParts({
      accumulatedText: existing,
      delta: continuation,
      partChanged: true,
    })}`;
  }
  return `${existing}${continuation.slice(overlap)}`;
}

/** Linear time (KMP). */
function longestSuffixPrefixOverlap(text: string, pattern: string): number {
  const maxOverlap = Math.min(text.length, pattern.length);
  const prefix = pattern.slice(0, maxOverlap);
  const failure = new Int32Array(prefix.length);
  for (let index = 1, matched = 0; index < prefix.length; index += 1) {
    while (matched > 0 && prefix[index] !== prefix[matched]) matched = failure[matched - 1] ?? 0;
    if (prefix[index] === prefix[matched]) matched += 1;
    failure[index] = matched;
  }
  let matched = 0;
  for (let index = text.length - maxOverlap; index < text.length; index += 1) {
    while (matched > 0 && (matched === prefix.length || text[index] !== prefix[matched])) {
      matched = failure[matched - 1] ?? 0;
    }
    if (text[index] === prefix[matched]) matched += 1;
  }
  return matched;
}

export async function bridgeBusToAdapter<P extends RegisteredSurfacePlatform>(params: {
  adapter: SurfaceAdapter;
  blobStore: BlobStore;
  bus: LilacBus;
  platform: P;
  policy: SurfaceRelayPolicy<P>;
  subscriptionId: string;
  idleTimeoutMs?: number;
  scheduleIdleTimeout?: (callback: () => void, delayMs: number) => () => void;
  /** How long after the start a write of the process before this one can still arrive. */
  lateWriteLimitMs?: number;
  retryClock?: RetryClock;
  transcriptStore?: TranscriptStore;
  answers?: RelayAnswerStore;
  reportFatalError: (error: Error) => void;
}) {
  const logger = createLogger({
    module: "bridge:bus-to-adapter",
  });

  const {
    adapter,
    bus,
    platform,
    subscriptionId,
    idleTimeoutMs = 60 * 60 * 1000,
    scheduleIdleTimeout = scheduleTimeout,
    lateWriteLimitMs = LATE_WRITE_LIMIT_MS,
  } = params;
  const policy = requireSurfaceRelayPolicyRefs(platform, params.policy);

  const activeRelays = new Map<string, ActiveRelay>();
  const terminalLifecycleByRequestId = new Map<
    string,
    {
      readonly sessionId: string;
      readonly at: number;
    }
  >();
  const TERMINAL_LIFECYCLE_TTL_MS = 5 * 60 * 1000;
  // A request has one relay, also when its reply event is repeated or a later run goes on with its answer.
  const relayedByRequestId = new Map<string, { at: number; run: number | undefined }>();
  const startingRelays = new Map<string, Promise<void>>();
  const startedAt = Date.now();
  const readUnsettled = params.answers?.listUnsettled(platform);
  const isUnsettledUnread = readUnsettled?.match({ ok: () => false, err: () => true }) ?? false;
  const unsettled = answerValueOr(readUnsettled, [], logger);
  const unsettledIds = new Set(unsettled.map(({ requestId }) => requestId));
  /** Whether an earlier start of Core has begun the answer. */
  const wasBegunBefore = (requestId: string): boolean =>
    isUnsettledUnread || unsettledIds.has(requestId);
  const continuationTimers = new Map<string, () => void>();
  /**
   * For the answers that the relay comes back to. The output and its files expire after a day, and a computer can sleep
   * for longer than that.
   */
  const readOutputs = new Map<string, ReadOutput>();
  /** By request, until when a late write can still change its answer. An earlier look must not settle it. */
  const lateWriteTimes = new Map<string, number>();
  const forgetAnswer = (requestId: string): void => {
    readOutputs.delete(requestId);
    lateWriteTimes.delete(requestId);
  };
  const answerWrites = params.answers
    ? new AnswerWrites({
        store: params.answers,
        logger,
        repeatLater: (requestId, attempt) =>
          scheduleOnce(`store ${requestId}`, continueDelayMs(attempt), () => {
            answerWrites?.repeat(requestId, attempt + 1);
          }),
      })
    : undefined;
  const cancelAnswer = (requestId: string, answer: StoredAnswer | null): boolean => {
    if (answer?.failed) return false;
    answerWrites?.add(requestId, {
      write: (store) => store.cancel(requestId),
      isOutdated: (current) =>
        current?.failed === true || (current?.run ?? 0) > (answer?.run ?? Infinity),
    });
    return true;
  };

  const pruneTerminalLifecycleCache = (nowMs: number) => {
    for (const [rid, terminal] of terminalLifecycleByRequestId) {
      if (nowMs - terminal.at > TERMINAL_LIFECYCLE_TTL_MS) {
        terminalLifecycleByRequestId.delete(rid);
      }
    }
    for (const [rid, relayed] of relayedByRequestId) {
      if (activeRelays.has(rid)) continue;
      if (nowMs - relayed.at > TERMINAL_LIFECYCLE_TTL_MS) relayedByRequestId.delete(rid);
    }
  };
  let ingressStopped = false;
  const failIngress = (error: Error) => {
    if (!ingressStopped) params.reportFatalError(error);
  };
  const correlationError = () =>
    Result.err(
      new RelayEventCorrelationInvalid({
        message: "Relay event platform or session does not match its request correlation",
      }),
    );

  const cmdRequestStarted = await bus.subscribeTopic(
    "cmd.request",
    {
      mode: "fanout",
      subscriptionId: `${subscriptionId}:cmd_request`,
      consumerId: consumerId(`${subscriptionId}:cmd_request`),
      startFrom: "beginning",
      batch: { maxWaitMs: 1000 },
    },
    async (msg): Promise<ResultType<void, CmdRequestDeliveryError>> => {
      if (msg.type !== lilacEventTypes.CmdRequestMessage) {
        return Result.ok(undefined);
      }

      const requestId = msg.headers?.request_id;
      const sessionId = msg.headers?.session_id;
      const requestClient = msg.headers?.request_client;

      if (!requestId || !sessionId || !requestClient) {
        if (requestId && activeRelays.has(requestId)) return correlationError();
        logger.warn("relay.event.rejected", {
          requestId,
          sessionId,
          platform,
          reason: "missing_headers",
          messageType: msg.type,
        });
        return Result.err(
          new CmdRequestRequiredHeadersMissing({
            message:
              "cmd.request.message missing required headers.request_id/session_id/request_client",
          }),
        );
      }

      if (requestClient !== platform) {
        const relay = activeRelays.get(requestId);
        if (relay) return correlationError();
        return Result.ok(undefined);
      }

      const cancel = parseRequestControlFromRaw(msg.data.raw).cancel;

      if (!cancel) {
        return Result.ok(undefined);
      }

      const relay = activeRelays.get(requestId);
      if (relay && relay.sessionId !== sessionId) return correlationError();
      const answer = params.answers?.get(requestId) ?? Result.ok(null);
      if (answer.isErr()) return Result.err(answer.error);
      if (!cancelAnswer(requestId, answer.value)) return Result.ok(undefined);
      if (!relay) {
        logger.debug("relay.event.ignored", {
          requestId,
          sessionId,
          platform,
          reason: "no_active_relay",
          messageType: msg.type,
        });
        return Result.ok(undefined);
      }

      const cancelled = await captureBusToAdapterEffect("cancel-active-relay", () =>
        relay.cancel(),
      );
      return cancelled.match<ResultType<void, CmdRequestDeliveryError>>({
        ok: (result) => result,
        err: (error) => {
          logger.error(
            "failed to cancel active relay",
            formatBridgeTaggedErrorForLog(error, { requestId, sessionId }),
          );
          return Result.err(
            new CmdRequestCancelFailed({
              cause: error,
              message: "Failed to cancel active relay",
            }),
          );
        },
      });
    },
    applyCmdRequestDeliveryPolicy,
  );
  const cmdRequestSub = adaptToolResultToHost(cmdRequestStarted);
  observeSubscriptionDone(cmdRequestSub, "cmd.request", logger, failIngress);

  const cmdSurfaceStarted = await bus.subscribeTopic(
    "cmd.surface",
    {
      mode: "fanout",
      subscriptionId: `${subscriptionId}:cmd_surface`,
      consumerId: consumerId(`${subscriptionId}:cmd_surface`),
      batch: { maxWaitMs: 1000 },
    },
    async (msg): Promise<ResultType<void, CmdSurfaceDeliveryError>> => {
      if (msg.type !== lilacEventTypes.CmdSurfaceOutputReanchor) {
        return Result.ok(undefined);
      }

      const requestId = msg.headers?.request_id;
      const sessionId = msg.headers?.session_id;
      const requestClient = msg.headers?.request_client;
      if (!requestId || !sessionId || !requestClient) {
        if (requestId && activeRelays.has(requestId)) return correlationError();
        return Result.err(
          new CmdSurfaceRequiredHeadersMissing({
            message:
              "cmd.surface.output.reanchor missing required headers.request_id/session_id/request_client",
          }),
        );
      }

      if (requestClient !== platform) {
        const relay = activeRelays.get(requestId);
        if (relay) return correlationError();
        return Result.ok(undefined);
      }

      const relay = activeRelays.get(requestId);
      if (!relay) {
        logger.debug("relay.event.ignored", {
          requestId,
          sessionId,
          platform,
          reason: "no_active_relay",
          messageType: msg.type,
        });
        return Result.ok(undefined);
      }
      if (relay.sessionId !== sessionId) return correlationError();

      let replyTo: MsgRef | undefined;
      if (msg.data.replyTo) {
        const decoded = policy.refs.decodeReanchorTarget({
          ref: msg.data.replyTo,
          expectedSessionId: sessionId,
        });
        if (decoded.isErr()) {
          logger.warn(
            "relay reanchor target rejected",
            formatBridgeTaggedErrorForLog(decoded.error, { requestId, sessionId, platform }),
          );
          return Result.err(
            new CmdSurfaceReplyTargetInvalid({
              cause: decoded.error,
              message: "Output reanchor target is invalid",
            }),
          );
        }
        replyTo = decoded.value;
      }

      const reanchored = await captureBusToAdapterEffect("reanchor-output", () =>
        relay.reanchor({
          inheritReplyTo: msg.data.inheritReplyTo,
          mode: msg.data.mode,
          replyTo,
        }),
      );
      return reanchored.match<ResultType<void, CmdSurfaceDeliveryError>>({
        ok: (result) => result,
        err: (error) => {
          logger.error(
            "reanchor failed",
            formatBridgeTaggedErrorForLog(error, {
              requestId,
              sessionId,
              causeErrorMessage: error.causeErrorMessage,
            }),
          );
          return Result.err(
            new CmdSurfaceReanchorFailed({
              cause: error,
              message: "Output reanchor failed",
            }),
          );
        },
      });
    },
    applyCmdSurfaceDeliveryPolicy,
  );
  if (cmdSurfaceStarted.isErr()) {
    await runBusToAdapterBestEffort({
      operation: "stop-output-subscription",
      effect: () => stopResultSubscription(cmdRequestSub),
    });
  }
  const cmdSurfaceSub = adaptToolResultToHost(cmdSurfaceStarted);
  observeSubscriptionDone(cmdSurfaceSub, "cmd.surface", logger, failIngress);

  const subStarted = await bus.subscribeTopic(
    "evt.request",
    {
      mode: "fanout",
      subscriptionId,
      consumerId: consumerId(subscriptionId),
      batch: { maxWaitMs: 1000 },
    },
    async (msg, ctx): Promise<ResultType<void, EvtRequestDeliveryError>> => {
      if (
        msg.type !== lilacEventTypes.EvtRequestReply &&
        msg.type !== lilacEventTypes.EvtRequestLifecycleChanged
      ) {
        return Result.ok(undefined);
      }

      const requestId = msg.headers?.request_id;
      const sessionId = msg.headers?.session_id;
      const requestClient = msg.headers?.request_client;
      const routerSessionMode = parseRouterSessionMode(msg.headers?.router_session_mode);

      if (!requestId || !sessionId || !requestClient) {
        if (
          requestId &&
          (activeRelays.has(requestId) || terminalLifecycleByRequestId.has(requestId))
        ) {
          return correlationError();
        }
        // Do not ack malformed messages: they need investigation.
        logger.error("relay.event.rejected", {
          requestId,
          sessionId,
          platform,
          reason: "missing_headers",
          messageType: msg.type,
        });
        return Result.err(
          new EvtRequestRequiredHeadersMissing({
            message:
              "evt.request event missing required headers.request_id/session_id/request_client",
          }),
        );
      }

      if (requestClient !== platform) {
        if (activeRelays.has(requestId) || terminalLifecycleByRequestId.has(requestId)) {
          return correlationError();
        }
        return Result.ok(undefined);
      }

      pruneTerminalLifecycleCache(Date.now());

      const activeRelay = activeRelays.get(requestId);
      if (activeRelay && activeRelay.sessionId !== sessionId) {
        return correlationError();
      }
      const terminalLifecycle = terminalLifecycleByRequestId.get(requestId);
      if (terminalLifecycle && terminalLifecycle.sessionId !== sessionId) {
        return correlationError();
      }

      if (msg.type === lilacEventTypes.EvtRequestLifecycleChanged) {
        if (
          msg.data.state === "resolved" ||
          msg.data.state === "failed" ||
          msg.data.state === "cancelled"
        ) {
          terminalLifecycleByRequestId.set(requestId, {
            sessionId,
            at: Date.now(),
          });

          const relay = activeRelays.get(requestId);
          if (relay) {
            const stoppedTyping = await captureBusToAdapterEffect("stop-typing", () =>
              relay.stopTyping(),
            );
            if (stoppedTyping.isErr()) {
              logger.debug(
                "failed to stop relay typing from lifecycle event",
                formatBridgeTaggedErrorForLog(stoppedTyping.error, {
                  requestId,
                  sessionId,
                  lifecycleState: msg.data.state,
                }),
              );
              return Result.err(
                new EvtRequestStopTypingFailed({
                  cause: stoppedTyping.error,
                  message: "Failed to stop relay typing from lifecycle event",
                }),
              );
            }
            terminalLifecycleByRequestId.delete(requestId);
          }
          // A request can end in the queue after an earlier start of Core has begun its answer.
          if (!relay && findUnsettledAnswer(requestId) !== null) scheduleContinuation(requestId);
        }

        return Result.ok(undefined);
      }

      // A delivery that lost its lease can still start the relay while the event comes again.
      while (startingRelays.has(requestId)) await startingRelays.get(requestId);

      const { run, firstRun } = msg.data;
      const relayed = relayedByRequestId.get(requestId);
      const isRepeated = relayed && (run === undefined || run <= (relayed.run ?? 0));
      const read = params.answers?.get(requestId) ?? Result.ok(null);
      if (read.isErr()) {
        scheduleContinuation(requestId);
        if (run !== undefined || unsettledIds.has(requestId)) return Result.ok(undefined);
        return Result.err(
          new EvtRequestRelayStartFailed({
            cause: read.error,
            message: "The reply relay could not read its stored answer",
          }),
        );
      }
      const answer = read.value;
      const isSettled = run !== undefined && run <= (answer?.settledRun ?? 0);
      if (isSettled || (relayed && (isRepeated || activeRelays.has(requestId)))) {
        if (relayed && !isRepeated) relayed.run = run;
        logger.debug("relay.event.ignored", {
          requestId,
          sessionId,
          platform,
          requestClient,
          reason: "already_relayed",
          messageType: msg.type,
        });
        return Result.ok(undefined);
      }
      if (answer && endExpiredRepair(answer)) return Result.ok(undefined);
      using _starting = markStarting(requestId);
      const outputStart = await findRunOutputStart(requestId, { replyTs: msg.ts, firstRun });
      if (outputStart.isErr()) return Result.err(outputStart.error);
      const { start, last, repeatedText } = outputStart.value;

      if (requestClient === "discord") {
        recordRequestLatencyStage(requestId, "replyPublishedAt", msg.ts);
        recordRequestLatencyStage(requestId, "relayReceivedAt");
      }

      if (env.perf.log) {
        const lagMs = Date.now() - msg.ts;
        const shouldWarn = lagMs >= env.perf.lagWarnMs;
        const shouldSample = env.perf.sampleRate > 0 && Math.random() < env.perf.sampleRate;
        if (shouldWarn || shouldSample) {
          if (shouldWarn) {
            logger.warn("perf.bus_lag", {
              stage: "evt.request.reply->bus_to_adapter",
              lagMs,
              requestId,
              sessionId,
              requestClient,
            });
          } else {
            logger.info("perf.bus_lag", {
              stage: "evt.request.reply->bus_to_adapter",
              lagMs,
              requestId,
              sessionId,
              requestClient,
            });
          }
        }
      }

      logger.debug("starting reply relay", {
        requestId,
        sessionId,
        requestClient,
      });

      const initialReplyTarget = policy.refs.resolveInitialReplyTarget({ requestId, sessionId });
      if (initialReplyTarget.kind === "invalid") {
        logger.error(
          "relay initial reply target rejected",
          formatBridgeTaggedErrorForLog(initialReplyTarget.error, {
            requestId,
            sessionId,
            platform,
          }),
        );
        return Result.err(
          new EvtRequestReplyTargetInvalid({
            cause: initialReplyTarget.error,
            message: "Initial output reply target is invalid",
          }),
        );
      }

      const relayInput: RelayInput = {
        requestId,
        sessionId,
        adapter,
        bus,
        platform,
        requestStartedAtMs: msg.ts,
        routerSessionMode,
        requestClient,
        idleTimeoutMs,
        initialReplyTo: initialReplyTarget.kind === "target" ? initialReplyTarget.ref : undefined,
        outputStart: start,
        textLimits: replayTextLimits(outputStart.value.events, firstRun),
        repeatsUntil: last,
        repeatedText,
        run,
        firstRun,
      };

      const relayStarted = await launchRelay(
        relayInput,
        ctx.mode === "tail" ? undefined : ctx.signal,
      );
      if (relayStarted.isErr()) return Result.err(relayStarted.error);
      const relay = relayStarted.value;

      if (terminalLifecycleByRequestId.has(requestId)) {
        const stoppedTyping = await captureBusToAdapterEffect("stop-typing", () =>
          relay.stopTyping(),
        );
        if (stoppedTyping.isErr()) {
          logger.debug(
            "failed to stop relay typing after delayed terminal lifecycle",
            formatBridgeTaggedErrorForLog(stoppedTyping.error, { requestId, sessionId }),
          );
          return Result.err(
            new EvtRequestStopTypingFailed({
              cause: stoppedTyping.error,
              message: "Failed to stop relay typing after delayed terminal lifecycle",
            }),
          );
        }
        terminalLifecycleByRequestId.delete(requestId);
      }

      return Result.ok(undefined);
    },
    applyEvtRequestDeliveryPolicy,
  );
  if (subStarted.isErr()) {
    await superviseBusToAdapterCleanup([
      () =>
        runBusToAdapterBestEffort({
          operation: "stop-output-subscription",
          effect: () => stopResultSubscription(cmdRequestSub),
        }),
      () =>
        runBusToAdapterBestEffort({
          operation: "stop-output-subscription",
          effect: () => stopResultSubscription(cmdSurfaceSub),
        }),
    ]);
  }
  const sub = adaptToolResultToHost(subStarted);
  observeSubscriptionDone(sub, "evt.request", logger, failIngress);

  const stopIngress = async () => {
    if (ingressStopped) return;
    ingressStopped = true;
    for (const cancel of continuationTimers.values()) cancel();
    continuationTimers.clear();
    await superviseBusToAdapterCleanup([
      () => stopResultSubscription(sub),
      () => stopResultSubscription(cmdSurfaceSub),
      () => stopResultSubscription(cmdRequestSub),
    ]);
  };

  type RelayStartupResources = {
    output?: SurfaceOutputStream;
    subscription?: ResultSubscription;
    typing?: TypingIndicatorSubscription;
  };

  type RelayInput = {
    adapter: SurfaceAdapter;
    bus: LilacBus;
    platform: P;
    requestId: string;
    sessionId: string;
    requestStartedAtMs?: number;
    routerSessionMode?: "mention" | "active";
    requestClient?: string;
    idleTimeoutMs: number;
    initialReplyTo?: MsgRef;
    /**
     * The final answer of the run before this one. Only an earlier version gave a request a second
     * run, which a restart can still resume.
     */
    outputStart?: Cursor;
    textLimits: ReadonlyMap<Cursor, number>;
    /**
     * The last output event from before this relay. What an earlier one has shown can be ahead of all events up to
     * it. Undefined when the output has an entry that cannot be read.
     */
    repeatsUntil: Cursor | null | undefined;
    /** The final text of a run that could not be stored, which this answer repeats. */
    repeatedText: string | undefined;
    run: number | undefined;
    /** The run that began this answer. Output of the ones before it belongs to an earlier answer. */
    firstRun: number | undefined;
    /** Set when no run writes more of the answer, and only its end is missing. */
    ended?: {
      readonly cancelled: boolean;
      /** The last output event, unless the last text ends the answer. */
      readonly endsAfter: Cursor | null | undefined;
      /** The end as the run has stored it. A run that failed stores only what comes below its earlier text. */
      readonly storedEnd: string | undefined;
      readonly attempt: number;
    };
    /** All that there is to show, when Redis has lost some of it. */
    known?: ReadOutput;
  };

  /**
   * Finds the last text of the answer before this one. Without run numbers, that is the last one from
   * before the reply event. A run whose number could not be stored has none, and the numbered run after
   * it repeats its work, so its last text ends nothing.
   */
  async function findRunOutputStart(
    requestId: string,
    { replyTs, firstRun }: { readonly replyTs: number; readonly firstRun: number | undefined },
  ): Promise<
    ResultType<
      {
        readonly start: Cursor | undefined;
        /** Undefined when the output has an entry that cannot be read. */
        readonly last: Cursor | null | undefined;
        readonly finalRun: number;
        /** The final text of a run without a number, which the numbered run after it repeats. */
        readonly repeatedText?: string;
        /** What comes after the start. */
        readonly events: readonly OutputEvent[];
      },
      EvtRequestRelayStartFailed
    >
  > {
    let outputStart: Cursor | undefined;
    let last: Cursor | null = null;
    let finalRun = 0;
    let newestRun = 0;
    let unnumberedFinal: { readonly at: Cursor; readonly text: string } | undefined;
    let repeatedText: string | undefined;
    let cursor: Cursor | undefined;
    const events: OutputEvent[] = [];
    const eventsAfterStart = () =>
      events.slice(events.findIndex(({ cursor: at }) => at === outputStart) + 1);
    while (true) {
      const fetched = await bus.fetchTopic(outReqTopic(requestId), {
        offset: cursor ? { type: "cursor", cursor } : { type: "begin" },
        limit: OUTPUT_SCAN_BATCH,
      });
      if (fetched.isErr()) {
        // The relay's own subscription skips an invalid entry, so it must not hold the answer back.
        if (EventFetchContractInvalid.is(fetched.error)) {
          return Result.ok({
            start: outputStart,
            last: undefined,
            finalRun,
            events: eventsAfterStart(),
          });
        }
        return Result.err(
          new EvtRequestRelayStartFailed({
            cause: fetched.error,
            message: "The reply relay could not read its output",
          }),
        );
      }
      const { messages, next } = fetched.value;
      last = messages.at(-1)?.cursor ?? last;
      events.push(...messages);
      for (const { msg, cursor: at } of messages) {
        // These two can lack the number of a run that has one.
        if (msg.type === lilacEventTypes.EvtAgentOutputActivity) continue;
        if (msg.type === lilacEventTypes.EvtAgentOutputResponseBinary) continue;
        const { run } = msg.data;
        const isFinal = msg.type === lilacEventTypes.EvtAgentOutputResponseText;
        if (run === undefined) {
          if (!isFinal) continue;
          unnumberedFinal = { at, text: msg.data.finalText };
          if (msg.ts >= replyTs) continue;
          outputStart = at;
          repeatedText = unnumberedFinal.text;
          continue;
        }
        // Late output of an older run repeats nothing.
        if (run > newestRun) {
          newestRun = run;
          outputStart = unnumberedFinal?.at ?? outputStart;
          repeatedText = unnumberedFinal?.text ?? repeatedText;
          unnumberedFinal = undefined;
        }
        if (!isFinal) continue;
        finalRun = Math.max(finalRun, run);
        const isEarlier = firstRun === undefined ? msg.ts < replyTs : run < firstRun;
        if (isEarlier) outputStart = at;
      }
      if (messages.length < OUTPUT_SCAN_BATCH || !next || next === cursor) {
        return Result.ok({
          start: outputStart,
          last,
          finalRun,
          repeatedText,
          events: eventsAfterStart(),
        });
      }
      cursor = next;
    }
  }

  async function startRelayUnchecked(
    input: RelayInput,
    startupResources: RelayStartupResources,
  ): Promise<ActiveRelay> {
    const { requestId, sessionId } = input;
    let stopped = false;

    const relayStartedAt = Date.now();
    const requestStartedAtMs = Math.max(0, input.requestStartedAtMs ?? relayStartedAt);

    const events: OutputEvent[] = [];
    const readSoFar: ReadOutput = input.known ?? {
      start: input.outputStart,
      events,
      files: new Map(),
    };
    const comeBack = (attempt = 0, minDelayMs = 0): void => {
      readOutputs.set(requestId, readSoFar);
      const recheckAt = Date.now() + (messages.recheckDelayMs() ?? 0);
      lateWriteTimes.set(requestId, Math.max(lateWritesUntil, recheckAt));
      scheduleContinuation(requestId, attempt, minDelayMs, stored && repairDeadline(stored));
    };

    const sessionRef: SessionRef = policy.refs.createSessionRef(sessionId);
    const baseReplyTo = input.initialReplyTo;
    let currentReplyTo: MsgRef | undefined = baseReplyTo;

    const resolveRecoveredOutputRefs = (): MsgRef[] => {
      const listSurfaceMessages = params.transcriptStore?.listSurfaceMessagesForRequest;
      if (!listSurfaceMessages || !params.transcriptStore) return [];
      const listed = Result.try({
        try: () =>
          listSurfaceMessages.call(params.transcriptStore, {
            requestId,
            firstRunOnly: true,
          }),
        catch: captureError,
      });
      if (listed.isErr()) {
        rethrowPanic(listed.error.cause);
        logger.warn("failed to resolve recovered surface output", {
          requestId,
          sessionId,
          errorTag: listed.error.cause.name,
        });
        return [];
      }

      const refs: MsgRef[] = [];
      for (const ref of listed.value) {
        if (ref.platform !== platform || ref.channelId !== sessionId) continue;
        const decoded = policy.refs.decodeReanchorTarget({
          ref,
          expectedSessionId: sessionId,
        });
        if (decoded.isErr()) continue;
        refs.push(decoded.value);
      }
      return refs;
    };
    // Only the first run takes its messages over. A late reply event of it must not edit a later answer.
    const isUnstored = input.run === undefined;
    const beginUnnumberedRun = (store: RelayAnswerStore) =>
      store.beginUnstoredRun({ requestId, platform, sessionId, now: requestStartedAtMs });
    /** The run that output without a number belongs to, or the one that repeats it once that has begun. */
    const findUnnumberedRun = () => {
      const begun = params.answers && beginUnnumberedRun(params.answers);
      return answerValueOr(begun, undefined, logger, requestId);
    };
    let { run, firstRun } = input;
    if (isUnstored) {
      answerWrites?.add(requestId, {
        write: (store) =>
          beginUnnumberedRun(store).map((begun) => {
            run = begun?.run;
            firstRun = begun?.firstRun;
          }),
        isOutdated: () => false,
      });
    }
    /** Without a run, the answer has settled, or belongs to another delivery of the request. */
    const writeAnswer = (
      write: (store: RelayAnswerStore) => ResultType<void, AnswerStoreFailed>,
    ): void =>
      answerWrites?.add(requestId, {
        write: (store) => (run === undefined ? Result.ok(undefined) : write(store)),
        isOutdated: (answer) =>
          answer !== null && firstRun !== undefined && answer.firstRun !== firstRun,
      });
    /** A store that has refused the run can still take it. */
    const mayHaveRun = (): boolean =>
      answerWrites !== undefined && (run !== undefined || !answerWrites.repeat(requestId));
    const store = run === undefined ? undefined : params.answers;
    const read = store?.get(requestId);
    const stored = read ? adaptToolResultToHost(read) : null;
    const goesOn = Math.max(stored?.run ?? 0, input.run ?? 0) > (input.firstRun ?? 0);
    /** Then an earlier relay can have posted a message without a record of it. */
    const mayBePosted =
      params.answers !== undefined &&
      (isUnstored ||
        goesOn ||
        stored?.ended === true ||
        relayedByRequestId.has(requestId) ||
        wasBegunBefore(requestId));
    const unlinkOutputRef = (ref: MsgRef): void => {
      const unlinked = params.transcriptStore?.unlinkSurfaceMessage?.({
        requestId,
        platform: ref.platform,
        channelId: ref.channelId,
        messageId: ref.messageId,
      });
      if (!unlinked?.isErr()) return;
      logger.warn("failed to unlink discarded surface output", {
        requestId,
        sessionId,
        messageId: ref.messageId,
        ...formatTaggedErrorForLog(unlinked.error),
      });
    };
    const linkedRefs = input.outputStart ? [] : resolveRecoveredOutputRefs();
    const messages = openAnswerMessages({
      write: writeAnswer,
      stored,
      requestId,
      toRef: (messageId) => ({ ...sessionRef, messageId }) as MsgRef,
      onRemoved: unlinkOutputRef,
    });
    /** A write of the process before this one can still arrive: an edit of a message, or one that posts it again. */
    const earlierWritesUntil =
      messages.list().length > 0 || mayBePosted ? startedAt + lateWriteLimitMs : 0;
    const lateWritesUntil = Math.max(earlierWritesUntil, lateWriteTimes.get(requestId) ?? 0);
    const moves = stored?.moves ?? [];
    // Without output to repeat, a move would only write over the text above it.
    const isAtEnd = input.ended?.endsAfter === null;
    let lane = isAtEnd ? moves.length : 0;
    const pendingMoves = isAtEnd ? [] : [...moves];
    let lastCursor: Cursor | null = null;
    let isCaughtUp = input.repeatsUntil === null;
    let endedLanes: readonly EndedLane[] = [];
    /** The files that wait for the end of the answer, because an output that is given up loses its own. */
    let files: SurfaceAttachment[] = [];
    let missingFiles: string[] = [];
    /** The files that the storage has not given yet. The end of the answer waits for them, and its preview does not. */
    let unreadFiles: LilacDataForType<typeof lilacEventTypes.EvtAgentOutputResponseBinary>[] = [];
    const fileRetries = new RetryBudget(params.retryClock);
    let recoveredOutputRefs = messages.list().length > 0 ? [] : linkedRefs;
    const recoveredOutputRef = recoveredOutputRefs.at(-1);
    // The database can have refused the record of a message, and only the transcript then knows it.
    if (input.firstRun === 1 && platform === "discord") {
      messages.discardUnrecorded(linkedRefs.filter((ref) => ref !== recoveredOutputRef));
    }

    let relayStream = createRelayStreamState();
    /** The newest run whose output has come. A file of a tool has no number and belongs to that run. */
    let outputRun: number | undefined;
    const isLaterRunKnown = (run: number | undefined): boolean => {
      // A run that repeats one without a number counts it, and its own output begins with its number.
      if (run === undefined) {
        const unnumbered = findUnnumberedRun();
        return unnumbered !== undefined && unnumbered.run > unnumbered.firstRun;
      }
      const current = answerValueOr(params.answers?.get(requestId), null, logger, requestId);
      const relayedRun = relayedByRequestId.get(requestId)?.run ?? 0;
      return run < Math.max(current?.run ?? 0, relayedRun, input.run ?? 0);
    };
    let streamShouldFinish = false;
    const createdOutputRefs: MsgRef[] = [];
    const createdOutputRefKeys = new Set<string>();
    // Messages that an earlier lane posted while it ended. They are linked just before the next
    // message, because a recovered relay turns the last linked message into its preview.
    let endedLaneOutputRefs: MsgRef[] = [];
    let activeOutputRefs: MsgRef[] = recoveredOutputRef ? [recoveredOutputRef] : [];
    let activeOutputRefKeys = new Set(
      activeOutputRefs.map((ref) => `${ref.platform}:${ref.channelId}:${ref.messageId}`),
    );

    const recordCreatedOutputRef = (msgRef: MsgRef) => {
      const key = `${msgRef.platform}:${msgRef.channelId}:${msgRef.messageId}`;
      if (createdOutputRefKeys.has(key)) return;
      createdOutputRefKeys.add(key);
      createdOutputRefs.push(msgRef);
    };

    // Serialize all mutations to the active output stream so reanchor doesn't race.
    let op = Promise.resolve();
    const enqueue = async (fn: () => Promise<void>) => {
      op = op.then(fn);
      await op;
    };

    let streamToken = 0;

    const publishOutputCreated = (msgRef: MsgRef) =>
      runBusToAdapterBestEffort({
        operation: "publish-output-created",
        effect: async () => {
          adaptToolResultToHost(
            await bus.publish(
              lilacEventTypes.EvtSurfaceOutputMessageCreated,
              {
                msgRef: {
                  platform: msgRef.platform,
                  channelId: msgRef.channelId,
                  messageId: msgRef.messageId,
                },
              },
              {
                headers: {
                  request_id: requestId,
                  session_id: sessionId,
                  request_client: platform,
                },
              },
            ),
          );
        },
        logger,
        logLevel: "debug",
        logMessage: "failed to publish output message created",
        context: { requestId },
      });

    const publishCreatedForToken = (token: number) => (msgRef: MsgRef) => {
      recordCreatedOutputRef(msgRef);

      // Prevents a reanchor from temporarily treating "frozen" follow-up messages (e.g. attachment
      // flushes) as the active streaming target.
      if (token !== streamToken) {
        endedLaneOutputRefs.push(msgRef);
        return;
      }
      const transcriptStore = params.transcriptStore;
      if (transcriptStore) {
        const linked = Result.try({
          try: () =>
            transcriptStore.linkSurfaceMessagesToRequest({
              requestId,
              created: [...endedLaneOutputRefs, msgRef],
              last: msgRef,
              outputStart: input.outputStart,
            }),
          catch: captureError,
        });
        endedLaneOutputRefs = [];
        if (linked.isErr()) {
          rethrowPanic(linked.error.cause);
          logger.warn("failed to persist active surface output", {
            requestId,
            sessionId,
            errorTag: linked.error.cause.name,
          });
        }
      }
      const key = `${msgRef.platform}:${msgRef.channelId}:${msgRef.messageId}`;
      if (!activeOutputRefKeys.has(key)) {
        activeOutputRefKeys.add(key);
        activeOutputRefs.push(msgRef);
      }
      if (!stopped) void publishOutputCreated(msgRef);
    };

    const ownership = (ref: MsgRef): "own" | "other" | "unknown" | "unread" => {
      // The answer of a request that never ran has no transcript.
      const answered =
        params.answers?.requestOfMessage(platform, ref.messageId, requestId) ?? Result.ok(null);
      if (answered.isErr()) {
        messages.recheckIn(0);
        return "unread";
      }
      const linked = params.transcriptStore?.getTranscriptBySurfaceMessage(ref) ?? Result.ok(null);
      if (linked.isErr()) {
        messages.recheckIn(0);
        return "unread";
      }
      const owners = [answered.value, linked.value?.requestId];
      if (owners.some((owner) => owner != null && owner !== requestId)) return "other";
      return owners.includes(requestId) ? "own" : "unknown";
    };
    const isOfOtherRequest = (ref: MsgRef): boolean => {
      const owner = ownership(ref);
      return owner === "other" || owner === "unread";
    };

    /** An earlier attempt can have posted the notice without hearing of it, and the output discards what has no message. */
    const findUnheardNotice = async (): Promise<void> => {
      const unheard = messages.find(FAILURE_PART);
      if (!unheard || unheard.ref) return;
      let unread = false;
      const searched = await adapter.findCard?.(sessionRef, {
        postedAfter: unheard.createdAt,
        isCard: ({ messageId, text, isDated }) => {
          if (!isDated || text !== FAILED_OUTPUT_NOTICE) return false;
          const owner = ownership({ ...sessionRef, messageId } as MsgRef);
          if (owner === "unread") unread = true;
          return owner === "own" || owner === "unknown";
        },
      });
      const found = searched?.tryRecover((error) =>
        surfaceRetryAfterMs(error) === null ? Result.ok(null) : Result.err(error),
      );
      const ref = found && adaptSurfaceOperationToRelay("find-failure-notice", found);
      if (unread) {
        return adaptToolResultToHost(
          Result.err(
            new BusToAdapterEffectFailed({
              operation: "find-failure-notice",
              cause: new Error("Notice ownership is unavailable"),
              message: "Could not confirm ownership of an earlier failure notice",
            }),
          ),
        );
      }
      if (ref) messages.created(unheard.key, ref);
    };

    /** The answer is there, so nothing has to say that it is not. */
    const forgetUnheardNotice = async (): Promise<void> => {
      const notice = messages.find(FAILURE_PART);
      if (notice && !notice.ref) messages.removed(notice.key);
    };

    // A clock rollback can put the delivery's end before relay startup. Only its receipt sets the deadline.
    const readWritePermission = (): ResultType<boolean, AnswerStoreFailed> => {
      if (!params.answers) return Result.ok(true);
      const read = params.answers.get(requestId);
      if (read.isErr()) return Result.err(read.error);
      const current = read.value;
      // The first live run can still be waiting for the store to take its number.
      if (current === null || current.settledRun >= current.run)
        return Result.ok(run === undefined && Date.now() < requestStartedAtMs + ANSWER_REPAIR_MS);
      if (firstRun !== undefined && current.firstRun !== firstRun) return Result.ok(false);
      return Result.ok(!endExpiredRepair(current));
    };
    const mayStillWrite = (): boolean => {
      const allowed = answerValueOr(readWritePermission(), undefined, logger, requestId);
      if (allowed === undefined) scheduleContinuation(requestId);
      return allowed === true;
    };

    const buildStartOpts = (
      overrideReplyTo: MsgRef | undefined,
      token: number,
      resumeAt?: MsgRef,
      ofLane = lane,
    ): StartOutputOpts => {
      const startOpts: StartOutputOpts = {
        replyTo: overrideReplyTo,
        ...(resumeAt ? { resumeAt } : {}),
        requestId,
        requestStartedAtMs,
        messages,
        mayBePosted,
        // The text before a later run that began an answer can be the end of another delivery.
        repeatedText: goesOn && input.firstRun === 1 ? input.repeatedText : undefined,
        mayLackFiles: readSoFar.mayLackFiles,
        isOfOtherRequest,
        messageOwnership: ownership,
        mayStillWrite,
        lane: ofLane,
        withoutPreview: input.ended !== undefined || pendingMoves.length > 0,
        onMessageCreated: publishCreatedForToken(token),
      };
      if (input.routerSessionMode) {
        startOpts.sessionMode = input.routerSessionMode;
      }
      return startOpts;
    };

    await findUnheardNotice();
    streamToken += 1;
    let out = adaptSurfaceOperationToRelay(
      "start-output",
      await adapter.startOutput(
        sessionRef,
        buildStartOpts(baseReplyTo, streamToken, recoveredOutputRef),
      ),
    );
    startupResources.output = out;
    const recordOutputPartDisposition = (disposition: SurfaceOutputPartDisposition): void => {
      if (disposition === "visible" || disposition === "terminal") {
        streamShouldFinish = true;
      }
    };

    const pushToOutput = async (part: SurfaceOutputPart): Promise<void> => {
      recordOutputPartDisposition(
        adaptSurfaceOperationToRelay("push-output", await out.push(part)),
      );
    };

    const abortOut = async (reason: string): Promise<void> => {
      const aborted = await out.abort(reason);
      const isTemporary = (error: SurfaceOperationError) => surfaceRetryAfterMs(error) !== null;
      // What the abort did not reach can still offer to cancel.
      if (aborted.match({ ok: () => false, err: isTemporary })) messages.recheckIn(0);
      adaptSurfaceOperationToRelay("abort-output", aborted);
    };

    /** Gives a new output what the one before it had. */
    const repeatOutput = async (): Promise<void> => {
      const { visibleTextAcc: text, textPhase: phase, commentaryText } = relayStream;
      if (out.postsWholeText && text) {
        if (phase === "final_answer" && commentaryText)
          await pushToOutput({ type: "text.set", text: commentaryText, phase: "commentary" });
        await pushToOutput({ type: "text.set", text, phase });
      }
      if (typeof relayStream.reasoningStartedAtMs === "number") {
        await pushToOutput({
          type: "reasoning.status",
          update: {
            startedAtMs: relayStream.reasoningStartedAtMs,
            detailText: relayStream.reasoningDetailText,
          },
        });
      }
      for (const update of relayStream.toolStatusById.values())
        await pushToOutput({ type: "tool.status", update });
      for (const attachment of files) await pushToOutput({ type: "attachment.add", attachment });
    };

    /** An inline output leaves its text above the steering message, and the next one shows only the rest. */
    const splitText = (): void => {
      const start = relayStream.streamTextPrefixChars;
      const end = Math.max(0, relayStream.totalTextChars - relayStream.pendingNoReplyPrefix.length);
      const text = relayStream.fullText.slice(start, end);
      endedLanes = [...endedLanes, { lane, replyTo: currentReplyTo, start, end, text }];
      files = [];
      relayStream = {
        ...relayStream,
        streamTextPrefixChars: end,
        streamPhaseBoundaryPrefixChars: 0,
        streamPhaseBoundaryOffsetChars: 0,
        streamPhaseBoundaryPrefix: undefined,
        awaitingFinalPhaseBoundaryPrefix: false,
        textPhase: undefined,
        commentaryText: "",
        finalAnswerText: "",
        phaseSegmentsValid: true,
        visibleTextAcc: "",
      };
    };

    const switchOutputLane = async (
      nextReplyTo: MsgRef | undefined,
      abortReason: "reanchor" | "reanchor_interrupt",
    ): Promise<void> => {
      // Make the new stream active before abort can create follow-up messages.
      streamToken += 1;
      recoveredOutputRefs = [];
      activeOutputRefs = [];
      activeOutputRefKeys = new Set();
      await runBusToAdapterBestEffort({
        operation: "abort-output",
        effect: async () => {
          await abortOut(abortReason);
        },
      });

      if (!out.postsWholeText) splitText();
      lane += 1;
      currentReplyTo = nextReplyTo;
      streamShouldFinish = false;
      out = adaptSurfaceOperationToRelay(
        "start-output",
        await adapter.startOutput(sessionRef, buildStartOpts(nextReplyTo, streamToken)),
      );
      await repeatOutput();
    };

    /** Repeats the moves of an earlier start of Core that come after the output so far. */
    const repeatMoves = async (
      isDue: (afterCursor: string) => boolean = () => false,
    ): Promise<void> => {
      // A move made before a restarted relay has read anything follows the preceding move immediately.
      while (
        pendingMoves[0] &&
        (pendingMoves[0].afterCursor === null || isDue(pendingMoves[0].afterCursor))
      ) {
        const { replyTo } = pendingMoves.shift()!;
        const ref =
          replyTo === null ? undefined : ({ ...sessionRef, messageId: replyTo } as MsgRef);
        await switchOutputLane(ref, "reanchor");
      }
    };

    /** Corrects the inline text above the steering messages when the run has changed it since. */
    const correctEndedLanes = async (fullText: string): Promise<void> => {
      for (const changed of changedLanes(endedLanes, fullText)) {
        await runBusToAdapterBestEffort({
          operation: "abort-output",
          effect: async () => {
            const stream = adaptSurfaceOperationToRelay(
              "start-output",
              await adapter.startOutput(
                sessionRef,
                buildStartOpts(changed.replyTo, streamToken - 1, undefined, changed.lane),
              ),
            );
            const text = changed.text;
            adaptSurfaceOperationToRelay(
              "push-output",
              await stream.push({ type: "text.set", text }),
            );
            adaptSurfaceOperationToRelay("abort-output", await stream.abort("reanchor"));
            endedLanes = endedLanes.map((shown) => (shown.lane === changed.lane ? changed : shown));
          },
          logger,
          logLevel: "warn",
          logMessage: "failed to correct an earlier part of an answer",
          context: { requestId, sessionId },
        });
      }
    };

    let typing: TypingIndicatorSubscription | null = null;
    let typingAttempted = false;

    const stopTyping = async () => {
      const currentTyping = typing;
      typing = null;
      if (!currentTyping) return;
      await runBusToAdapterBestEffort({
        operation: "stop-typing",
        effect: async () => {
          adaptSurfaceOperationToRelay("stop-typing", await currentTyping.stop());
        },
      });
    };

    let lastOutputAt = relayStartedAt;
    let hasReadEnd = false;
    let cancelTimeout: (() => void) | null = null;
    const stopWaiting = () => {
      if (stopped) return;
      if (!mayStillWrite()) {
        void relayStop();
        return;
      }
      logger.warn("reply relay idle timeout", {
        requestId,
        sessionId,
        idleTimeoutMs,
      });

      const abortOutput = runBusToAdapterBestEffort({
        operation: "abort-output",
        effect: async () => {
          await abortOut("timeout");
        },
        logger,
        logLevel: "error",
        logMessage: "failed to abort output stream",
        context: { requestId },
      });
      const stopRelay = runBusToAdapterBestEffort({
        operation: "stop-relay",
        effect: relayStop,
        logger,
        logLevel: "error",
        logMessage: "failed to stop relay",
        context: { requestId },
      });
      // The run can have ended without the output that ends the answer.
      const goOnLater = async () => {
        if (mayHaveRun()) comeBack();
      };
      void superviseBusToAdapterCleanup([() => abortOutput, () => stopRelay, goOnLater]);
    };
    const bumpTimeout = () => {
      lastOutputAt = Date.now();
      cancelTimeout?.();
      cancelTimeout = scheduleIdleTimeout(stopWaiting, idleTimeoutMs);
    };

    let outputSub: ResultSubscription | null = null;
    let firstOutLogged = false;

    const cleanupSkippedOutput = async (refs: readonly MsgRef[]) => {
      const cleanup = policy.finalization?.cleanupSkippedOutput;
      if (!cleanup) return;
      const deletions: Array<() => Promise<void>> = [];
      for (let i = refs.length - 1; i >= 0; i--) {
        const ref = refs[i];
        if (!ref || messages.wasRemoved(ref) || messages.hasActiveRef(ref)) continue;
        if (isOfOtherRequest(ref)) continue;
        const decoded = policy.refs.decodeReanchorTarget({
          ref,
          expectedSessionId: sessionId,
        });
        if (decoded.isErr()) {
          logger.warn(
            "skipped output cleanup ref rejected",
            formatBridgeTaggedErrorForLog(decoded.error, { requestId, sessionId, platform }),
          );
          continue;
        }
        deletions.push(() =>
          runBusToAdapterBestEffort({
            operation: "cleanup-skipped-output",
            effect: async () => {
              if (!mayStillWrite()) return;
              await cleanup({ ref: decoded.value, mayStillWrite });
              messages.removedRef(ref);
              const unlinked = params.transcriptStore?.unlinkSurfaceMessage?.({
                requestId,
                platform: ref.platform,
                channelId: ref.channelId,
                messageId: ref.messageId,
              });
              if (unlinked) adaptToolResultToHost(unlinked);
            },
            logger,
            logLevel: "debug",
            logMessage: "failed to delete skipped output message",
            context: { requestId, sessionId, messageId: ref.messageId },
          }),
        );
      }
      await superviseBusToAdapterCleanup(deletions);
    };

    const recoveredPreviewParents = async (): Promise<MsgRef[]> => {
      let child = recoveredOutputRefs.at(-1);
      if (!child || recoveredOutputRefs.length < 2) return [];
      // Split chunks reply to one another. A reanchored preview starts at a new user message.
      const linked = new Set(recoveredOutputRefs.slice(0, -1).map((ref) => ref.messageId));
      const parents: MsgRef[] = [];
      while (linked.size) {
        const chain = await adapter.planReplyChain(child, { maxDepth: 2 });
        if (chain.isErr()) {
          logger.warn(
            "failed to recover skipped preview chunks",
            formatBridgeTaggedErrorForLog(chain.error, { requestId, sessionId }),
          );
          break;
        }
        const parent = chain.value.at(-2);
        if (
          parent?.platform !== "discord" ||
          parent.channelId !== sessionId ||
          !linked.delete(parent.messageId)
        )
          break;
        parents.push(parent);
        child = parent;
      }
      return parents.reverse();
    };

    /** Makes the output delete what it shows of this lane when it is aborted. */
    const discardLane = () =>
      messages.discard(({ part }) =>
        out.postsWholeText
          ? part!.startsWith(`preview:${lane}:`)
          : part!.split(":")[1] === String(lane),
      );

    const discardCurrentPreview = async (discard = discardLane) => {
      discard();
      await abortOut("skip");
      await cleanupSkippedOutput([...(await recoveredPreviewParents()), ...activeOutputRefs]);
      recoveredOutputRefs = [];
      for (let i = createdOutputRefs.length - 1; i >= 0; i--) {
        const ref = createdOutputRefs[i]!;
        const key = `${ref.platform}:${ref.channelId}:${ref.messageId}`;
        if (!activeOutputRefKeys.has(key)) continue;
        createdOutputRefs.splice(i, 1);
        createdOutputRefKeys.delete(key);
      }
      activeOutputRefs = [];
      activeOutputRefKeys = new Set();
      streamShouldFinish = false;
      relayStream = {
        ...relayStream,
        reasoningStartedAtMs: undefined,
        reasoningDetailText: "",
      };
      out = adaptSurfaceOperationToRelay(
        "start-output",
        await adapter.startOutput(sessionRef, buildStartOpts(currentReplyTo, ++streamToken)),
      );
      for (const attachment of files) await pushToOutput({ type: "attachment.add", attachment });
    };

    const unlinkDiscardedFinishedOutputRefs = async (
      result: SurfaceOutputResult,
    ): Promise<void> => {
      const unlink = params.transcriptStore?.unlinkSurfaceMessage;
      if (!unlink || !params.transcriptStore) return;
      const retainedKeys = new Set(
        [...result.created, result.last].map(
          (ref) => `${ref.platform}:${ref.channelId}:${ref.messageId}`,
        ),
      );
      const discarded = activeOutputRefs.filter(
        (ref) => !retainedKeys.has(`${ref.platform}:${ref.channelId}:${ref.messageId}`),
      );
      await superviseBusToAdapterCleanup(
        discarded.map(
          (ref) => () =>
            runBusToAdapterBestEffort({
              operation: "unlink-output",
              effect: async () => {
                adaptToolResultToHost(
                  unlink.call(params.transcriptStore, {
                    requestId,
                    platform: ref.platform,
                    channelId: ref.channelId,
                    messageId: ref.messageId,
                  }),
                );
              },
              logger,
              logLevel: "warn",
              logMessage: "failed to unlink discarded surface output",
              context: { requestId, sessionId, messageId: ref.messageId },
            }),
        ),
      );
    };

    const linkOutputRefs = (created: readonly MsgRef[], last = created.at(-1)): boolean => {
      const { transcriptStore } = params;
      if (!transcriptStore || !last) return true;
      const { outputStart } = input;
      const linked = Result.try({
        try: () =>
          transcriptStore.linkSurfaceMessagesToRequest({ requestId, created, last, outputStart }),
        catch: captureError,
      });
      if (linked.isErr()) {
        const { cause } = linked.error;
        rethrowPanic(cause);
        const error = new BusToAdapterEffectFailed({
          operation: "link-transcript",
          cause,
          message: "Bus-to-adapter effect failed: link-transcript",
        });
        logger.error(
          "failed to link transcript to surface messages",
          formatBridgeTaggedErrorForLog(error, {
            requestId,
            sessionId,
            causeErrorMessage: cause.message,
          }),
        );
        return false;
      }
      return true;
    };

    /** Only a link gives a later prompt the work behind the answer, and the store can have refused an earlier one. */
    const linkShownMessages = () =>
      linkOutputRefs(
        messages.list().flatMap(({ part, ref }) => (part !== null && ref ? [ref] : [])),
      );

    const clearIngressAcknowledgement = async () => {
      const clear = policy.finalization?.clearIngressAcknowledgement;
      if (!clear) return;
      const cleared = await captureBusToAdapterEffect("clear-ingress-acknowledgement", () =>
        clear({ requestId, sessionId }),
      );
      if (cleared.isErr()) {
        logger.warn(
          "failed to clear ingress acknowledgement",
          formatBridgeTaggedErrorForLog(cleared.error, {
            requestId,
            sessionId,
            causeErrorMessage: cleared.error.causeErrorMessage,
          }),
        );
        return;
      }
      const clearResult = cleared.value;
      if (clearResult.isErr()) {
        logIngressAcknowledgementCleanupFailure({
          logger,
          error: clearResult.error,
          requestId,
          sessionId,
        });
      }
    };

    const deleteUnlinkedCheckpointCandidate = async () => {
      const deleted = params.transcriptStore?.deleteUnlinkedCheckpointCandidate?.({ requestId });
      if (!deleted) return;
      deleted.match({
        ok: (wasDeleted) => {
          if (!wasDeleted) return;
          logger.info("compaction checkpoint deleted", {
            requestId,
            sessionId,
            reason: "unlinked_candidate_cleanup",
          });
        },
        err: (error) => {
          logger.warn(
            "failed to delete unlinked transcript checkpoint",
            formatBridgeTaggedErrorForLog(error, { requestId, sessionId }),
          );
        },
      });
    };

    let outputStopped = Promise.resolve();
    const stopOutputSubscription = () => {
      const subToStop = outputSub;
      if (!subToStop) return;
      outputStopped = runBusToAdapterBestEffort({
        operation: "stop-output-subscription",
        effect: () => stopResultSubscription(subToStop),
      });
    };
    /** Does not wait for the subscription, because its handler can wait for the caller. */
    const relayStop = async () => {
      if (stopped) return;
      stopped = true;
      fileRetries.cancel();
      activeRelays.delete(requestId);
      terminalLifecycleByRequestId.delete(requestId);

      cancelTimeout?.();
      cancelTimeout = null;

      stopOutputSubscription();
      await stopTyping();
    };

    /** Whether the surface takes no message at all, so that coming back to the answer is of no use. */
    let isRefused = false;
    /** Records that the surface shows the end of the answer, or comes back to it later. */
    const settleAnswer = (): void => {
      if (!mayHaveRun()) return;
      const now = Date.now();
      if (lateWritesUntil > now) messages.recheckIn(lateWritesUntil - now);
      const isLinked = linkShownMessages();
      if (!isLinked) messages.recheckIn(0);
      const recheckDelayMs = isRefused && isLinked ? null : messages.recheckDelayMs();
      if (recheckDelayMs !== null) {
        comeBack((input.ended?.attempt ?? 0) + 1, recheckDelayMs);
        return;
      }
      writeAnswer((store) => store.settle({ requestId, run: Math.max(outputRun ?? 0, run ?? 0) }));
      forgetAnswer(requestId);
    };

    const endAnswer = async () => {
      await relayStop();
      settleAnswer();
    };

    const abortForCancel = () =>
      runBusToAdapterBestEffort({
        operation: "abort-output",
        effect: async () => {
          await abortOut("cancel");
          // A cancel does not wait for the storage, so a later relay attaches these files.
          if (unreadFiles.length > 0) messages.recheckIn(0);
        },
        logger,
        logLevel: "error",
        logMessage: "failed to abort output stream on cancel",
        context: { requestId },
      });

    /** Whether the surface shows the stored end of the run. All that comes above was posted before it. */
    const lookForEnd = async (): Promise<"whole" | "cut" | "unread"> => {
      const end = withoutWhitespace(input.ended?.storedEnd ?? "");
      if (!end) return "cut";
      const shown = await readShownText(messages.list());
      if (shown.isErr()) return surfaceRetryAfterMs(shown.error) === null ? "cut" : "unread";
      // A message that still streams has an indicator behind its text.
      const text = withoutWhitespace(shown.value);
      return text.endsWith(end) || (platform === "discord" && text.endsWith(end + "⚪"))
        ? "whole"
        : "cut";
    };

    /** Stops the output without a note that something is lost. */
    const stopOutput = (reason: "skip" | "timeout") =>
      runBusToAdapterBestEffort({
        operation: "abort-output",
        effect: () => abortOut(reason),
        logger,
        logLevel: "error",
        logMessage: "failed to abort output stream of an ended answer",
        context: { requestId },
      });

    const keepWholeAnswer = async () => {
      messages.discard(({ part }) => part!.startsWith("preview:"));
      await stopOutput("skip");
      // What is left of the old output can have shortened a message until then.
      return await lookForEnd();
    };

    /** The run is over, and nothing in its output ends the answer. */
    const endWithoutFinalText = async () => {
      if (stopped) return;
      if (!mayStillWrite()) return await relayStop();
      await repeatMoves(() => true);
      if (input.ended?.cancelled)
        return await superviseBusToAdapterCleanup([abortForCancel, endAnswer]);
      const found = await lookForEnd();
      const end = found === "whole" ? await keepWholeAnswer() : found;
      if (end === "cut") return await giveUpOutput();
      if (end === "unread") messages.recheckIn(0);
      await superviseBusToAdapterCleanup([
        async () => {
          if (found === "unread") await stopOutput("timeout");
        },
        endAnswer,
        clearIngressAcknowledgement,
      ]);
    };

    const finishOutputEvent = async (cursor: Cursor) => {
      if (stopped) return;
      lastCursor = cursor;
      await repeatMoves(
        (afterCursor) => afterCursor === cursor || isCursorBefore(afterCursor, cursor),
      );
      if (input.ended?.endsAfter === cursor) await endWithoutFinalText();
    };

    /** A tool that ran when Core ended never tells its end. */
    const endOpenTools = async () => {
      const open = [...relayStream.toolStatusById.values()].filter(
        ({ status }) => status !== "end",
      );
      for (const update of open) {
        const ended = { ...update, status: "end", ok: false } as const;
        const toolStatusById = new Map(relayStream.toolStatusById).set(ended.toolCallId, ended);
        relayStream = { ...relayStream, toolStatusById };
        await pushToOutput({ type: "tool.status", update: ended });
      }
    };

    /** Whether a message can have the files of an answer without a text. */
    const isOfFiles = (part: string): boolean =>
      [`files:${lane}:`, `notice:${lane}`, "final:"].some((prefix) => part.startsWith(prefix));

    /** Takes back all that the answer has shown, and leaves only its files to post. */
    const withdrawText = async () => {
      // When an earlier start has posted the files, its messages stay, and the end finds them.
      const discardText = () => messages.discard(({ part }) => !isOfFiles(part!));
      const refs = [...createdOutputRefs];
      endedLanes = [];
      relayStream = { ...createRelayStreamState(), toolStatusById: new Map() };
      await discardCurrentPreview(discardText);
      await cleanupSkippedOutput(refs);
    };

    const giveUpOutput = async () => {
      if (!mayStillWrite()) return await relayStop();
      await superviseBusToAdapterCleanup([
        () =>
          runBusToAdapterBestEffort({
            operation: "abort-output",
            effect: async () => {
              await abortOut("failed");
            },
          }),
        () =>
          runBusToAdapterBestEffort({
            operation: "send-failure-notice",
            effect: async () => {
              if (messages.find(FAILURE_PART)?.ref || !mayStillWrite()) return;
              const { key } = messages.claim(FAILURE_PART);
              const notice = await adapter.sendMsg(
                sessionRef,
                { text: FAILED_OUTPUT_NOTICE, style: "plain" },
                { cardKey: key, mayStillWrite },
              );
              if (notice.isErr()) {
                isRefused = surfaceRetryAfterMs(notice.error) === null;
                if (isRefused) messages.removed(key);
                messages.recheckIn(0);
              }
              const ref = adaptSurfaceOperationToRelay("send-failure-notice", notice);
              messages.created(key, ref);
              publishCreatedForToken(streamToken)(ref);
            },
            logger,
            logLevel: "warn",
            logMessage: "failed to tell the user about incomplete output",
            context: { requestId, sessionId },
          }),
        endAnswer,
        clearIngressAcknowledgement,
      ]);
    };

    const pushOutputPart = async (
      part: SurfaceOutputPart,
    ): Promise<ResultType<SurfaceOutputPartDisposition, OutReqPushFailed>> => {
      const pushed = await out.push(part);
      return pushed.mapError((error) => {
        logger.error(
          "failed to push relay output",
          formatBridgeTaggedErrorForLog(error, { requestId, sessionId }),
        );
        return new OutReqPushFailed({
          cause: relaySurfaceOperationFailure("push-output", error),
          message: "Failed to push relay output",
        });
      });
    };

    const readFile = async (
      file: (typeof unreadFiles)[number],
    ): ReturnType<typeof materializeSurfaceOutputAttachment> => {
      const known = readSoFar.files.get(file.blob.objectId);
      if (known) return Result.ok(known);
      const materialized = await materializeSurfaceOutputAttachment({
        blobStore: params.blobStore,
        ...file,
      });
      return materialized.tap((attachment) => readSoFar.files.set(file.blob.objectId, attachment));
    };

    /** Returns the part that shows the file, or null if the answer has to say that the file is missing. */
    const recordFile = (
      { filename = "file" }: (typeof unreadFiles)[number],
      read: Awaited<ReturnType<typeof readFile>>,
    ): SurfaceOutputPart | null => {
      if (read.isErr()) {
        logger.error("failed to materialize generated surface output", {
          requestId,
          sessionId,
          ...formatTaggedErrorForLog(read.error),
        });
        missingFiles = [...missingFiles, filename];
        return null;
      }
      missingFiles = missingFiles.filter((missing) => missing !== filename);
      files = [...files, read.value];
      return { type: "attachment.add", attachment: read.value };
    };

    /** Resolves to false if the answer has ended while it waited for the storage. */
    const addUnreadFiles = async (): Promise<ResultType<boolean, OutReqPushFailed>> => {
      for (const file of unreadFiles) {
        const read = await retryTemporary(
          fileRetries,
          () => readFile(file),
          (error) => (isTemporaryMaterializationFailure(error) ? 0 : null),
        );
        if (stopped || cancelled) return Result.ok(false);
        if (!mayStillWrite()) {
          await relayStop();
          return Result.ok(false);
        }
        unreadFiles = unreadFiles.filter((unread) => unread !== file);
        const part = recordFile(file, read);
        if (!part) continue;
        const pushed = await pushOutputPart(part);
        if (pushed.isErr()) return Result.err(pushed.error);
        recordOutputPartDisposition(pushed.value);
      }
      return Result.ok(true);
    };

    // Redis can hold one publication twice, when the reply to the first was lost.
    const addedFiles = new Set<string>();
    let finishing = false;
    let cancelled = false;
    const finishOutput = async (): Promise<ResultType<SurfaceOutputResult, OutReqFinishFailed>> => {
      finishing = true;
      const finished = await out.finish();
      finishing = false;
      return finished.mapError((error) => {
        logger.error(
          "failed to finish relay output",
          formatBridgeTaggedErrorForLog(error, { requestId, sessionId }),
        );
        return new OutReqFinishFailed({
          cause: relaySurfaceOperationFailure("finish-output", error),
          message: "Failed to finish relay output",
        });
      });
    };

    const readOutput = async (
      options: Parameters<typeof bus.subscribeTopic>[1],
      handle: (
        msg: OutputEvent["msg"],
        context: Pick<OutputEvent, "cursor">,
      ) => Promise<ResultType<void, OutReqDeliveryError>>,
      deliveryPolicy: typeof applyOutReqDeliveryPolicy,
    ) => {
      const topic = outReqTopic(requestId);
      const subscribed = await bus.subscribeTopic(topic, options, handle, deliveryPolicy);
      if (subscribed.isErr()) return subscribed;
      for (const { msg, cursor } of input.known?.events ?? []) {
        const handled = await handle(msg, { cursor });
        if (handled.isErr()) break;
      }
      return subscribed;
    };

    const subStart = Date.now();
    if (mayStillWrite()) await repeatMoves();
    else await relayStop();
    const readAfter = input.known?.events.at(-1)?.cursor ?? input.outputStart;
    const outputStarted = await readOutput(
      {
        mode: "tail",
        offset: readAfter ? { type: "cursor", cursor: readAfter } : { type: "begin" },
        batch: { maxWaitMs: 250 },
      },
      async (outMsg, { cursor }): Promise<ResultType<void, OutReqDeliveryError>> => {
        isCaughtUp ||= cursor === input.repeatsUntil;
        if (
          outMsg.headers?.request_id !== requestId ||
          outMsg.headers?.session_id !== sessionId ||
          outMsg.headers?.request_client !== input.platform
        ) {
          return correlationError();
        }
        if (stopped) return Result.ok(undefined);
        if (!mayStillWrite()) {
          await relayStop();
          return Result.ok(undefined);
        }
        events.push({ msg: outMsg, cursor });
        const eventRun = "run" in outMsg.data ? outMsg.data.run : undefined;
        // Output of an ended run can reach the bus after that of its successor.
        const isLate = eventRun !== undefined && eventRun < (outputRun ?? input.firstRun ?? 0);
        // A run that goes on after a crash takes back text first. The store can have refused its number.
        const isLaterRun =
          (eventRun ?? 0) > (outputRun ?? 0) ||
          (eventRun === undefined && outMsg.type === lilacEventTypes.EvtAgentOutputTextReset);
        if (!isLate) outputRun = eventRun ?? outputRun;
        // The run ended before its end was stored, so a later one repeats or goes on with the answer.
        const isRepeatedLater =
          outMsg.type === lilacEventTypes.EvtAgentOutputResponseText && isLaterRunKnown(outputRun);
        if (isLate || isRepeatedLater) {
          await enqueue(() => finishOutputEvent(cursor));
          return Result.ok(undefined);
        }
        await startTyping();

        if (env.perf.log && !firstOutLogged) {
          firstOutLogged = true;
          const now = Date.now();
          const sinceRelayStartMs = now - relayStartedAt;
          const outBusLagMs = now - outMsg.ts;
          const shouldWarn =
            sinceRelayStartMs >= env.perf.lagWarnMs || outBusLagMs >= env.perf.lagWarnMs;
          const shouldSample = env.perf.sampleRate > 0 && Math.random() < env.perf.sampleRate;
          if (shouldWarn || shouldSample) {
            if (shouldWarn) {
              logger.warn("perf.output_first_event", {
                requestId,
                sessionId,
                sinceRelayStartMs,
                outBusLagMs,
                outType: outMsg.type,
              });
            } else {
              logger.info("perf.output_first_event", {
                requestId,
                sessionId,
                sinceRelayStartMs,
                outBusLagMs,
                outType: outMsg.type,
              });
            }
          }
        }

        bumpTimeout();

        let processingError: OutReqDeliveryError | undefined;
        await enqueue(async () => {
          if (stopped) {
            return;
          }

          // Redis can have lost the event of a move, and then the move comes before this one.
          await repeatMoves((after) => isCursorBefore(after, cursor));
          lastCursor = cursor;
          const outcome = await (async () => {
            let part: SurfaceOutputPart | null = null;
            if (isLaterRun) await endOpenTools();

            switch (outMsg.type) {
              case lilacEventTypes.EvtAgentOutputActivity:
              case lilacEventTypes.EvtAgentOutputDeltaReasoning:
              case lilacEventTypes.EvtAgentOutputDeltaText:
              case lilacEventTypes.EvtAgentOutputTextReset:
              case lilacEventTypes.EvtAgentOutputToolCall: {
                const limit =
                  moves.length && !out.postsWholeText ? input.textLimits.get(cursor) : undefined;
                if (
                  limit !== undefined &&
                  outMsg.type === lilacEventTypes.EvtAgentOutputDeltaText
                ) {
                  const delta = outMsg.data.delta.slice(
                    0,
                    Math.max(0, limit - relayStream.totalTextChars),
                  );
                  if (!delta) break;
                  outMsg = { ...outMsg, data: { ...outMsg.data, delta } };
                }
                if (limit !== undefined && outMsg.type === lilacEventTypes.EvtAgentOutputTextReset)
                  outMsg = {
                    ...outMsg,
                    data: { ...outMsg.data, text: outMsg.data.text.slice(0, limit) },
                  };
                const reduced = reduceRelayStreamEvent(relayStream, outMsg);
                relayStream = reduced.state;
                part = reduced.part;
                if (outMsg.type === lilacEventTypes.EvtAgentOutputTextReset) {
                  endedLanes = shortenLanes(endedLanes, outMsg.data.text.length);
                  await correctEndedLanes(outMsg.data.text);
                }
                // With text left, the message can have the whole answer to what came before the skipped reply. While
                // the relay repeats old output, the message can have what came after it. What an older run takes
                // back can arrive when a later one has answered.
                if (
                  outMsg.type === lilacEventTypes.EvtAgentOutputTextReset &&
                  outMsg.data.discardPreview &&
                  !relayStream.visibleTextAcc.trim() &&
                  isCaughtUp &&
                  !(eventRun !== undefined && isLaterRunKnown(eventRun)) &&
                  platform === "discord"
                ) {
                  const discarded = await captureBusToAdapterEffect(
                    "abort-output",
                    discardCurrentPreview,
                  );
                  if (discarded.isErr()) {
                    logger.error(
                      "failed to discard relay preview",
                      formatBridgeTaggedErrorForLog(discarded.error, {
                        requestId,
                        sessionId,
                        causeErrorMessage: discarded.error.causeErrorMessage,
                      }),
                    );
                    processingError = new OutReqPushFailed({
                      cause: discarded.error,
                      message: "Failed to discard relay preview",
                    });
                    return { status: "return", value: undefined } as const;
                  }
                  part = null;
                }
                break;
              }

              case lilacEventTypes.EvtAgentOutputResponseBinary: {
                if (addedFiles.has(outMsg.data.blob.objectId)) break;
                addedFiles.add(outMsg.data.blob.objectId);
                const read = await readFile(outMsg.data);
                const isReadLater = read.match({
                  ok: () => false,
                  err: isTemporaryMaterializationFailure,
                });
                if (isReadLater) {
                  unreadFiles = [...unreadFiles, outMsg.data];
                  break;
                }
                part = recordFile(outMsg.data, read);
                break;
              }

              case lilacEventTypes.EvtAgentOutputResponseText: {
                hasReadEnd = true;
                await repeatMoves(() => true);
                if (input.ended?.cancelled) {
                  await endWithoutFinalText();
                  return { status: "return", value: undefined } as const;
                }
                const added = await addUnreadFiles();
                if (added.isErr()) {
                  processingError = added.error;
                  return { status: "return", value: undefined } as const;
                }
                if (!added.value) return { status: "return", value: undefined } as const;
                const delivery =
                  outMsg.data.delivery ?? resolveReplyDeliveryFromFinalText(outMsg.data.finalText);
                const hasFiles = files.length > 0 || missingFiles.length > 0;
                const postsOnlyFiles = delivery === "skip" && platform === "discord" && hasFiles;
                if (postsOnlyFiles) await withdrawText();

                if (delivery === "skip" && !postsOnlyFiles) {
                  // The agent can have sent only files, and then these are its answer.
                  messages.discard(({ part }) => !readSoFar.mayLackFiles || !isOfFiles(part!));
                  await superviseBusToAdapterCleanup([
                    () =>
                      runBusToAdapterBestEffort({
                        operation: "abort-output",
                        effect: async () => {
                          await abortOut("skip");
                        },
                      }),
                    () => cleanupSkippedOutput(createdOutputRefs),
                    deleteUnlinkedCheckpointCandidate,
                    endAnswer,
                    clearIngressAcknowledgement,
                  ]);

                  logger.info("reply relay skipped final surface reply", {
                    requestId,
                    sessionId,
                  });
                  return { status: "return", value: undefined } as const;
                }

                if (
                  policy.finalization?.isFinalResponseSuperseded?.({
                    requestId,
                    sessionId,
                  }) === true
                ) {
                  logger.info("surface reply suppressed (superseded)", {
                    requestId,
                    sessionId,
                    platform,
                  });
                  await superviseBusToAdapterCleanup([
                    () =>
                      runBusToAdapterBestEffort({
                        operation: "abort-output",
                        effect: async () => {
                          await abortOut("superseded");
                        },
                      }),
                    endAnswer,
                    clearIngressAcknowledgement,
                  ]);
                  return { status: "return", value: undefined } as const;
                }

                const statsLineRaw = outMsg.data.statsForNerdsLine;
                const statsLine =
                  typeof statsLineRaw === "string" && !postsOnlyFiles ? statsLineRaw.trim() : "";

                const previousVisibleText = relayStream.visibleTextAcc;
                const finalText = postsOnlyFiles ? "" : outMsg.data.finalText;
                const clampedStreamPrefixChars = Math.max(
                  0,
                  Math.min(relayStream.streamTextPrefixChars, finalText.length),
                );
                const isContinuationOnlyFinal =
                  outputRun === undefined
                    ? finalText.length < relayStream.totalTextChars
                    : outMsg.data.adds === true;
                let streamFinalText = finalText;
                if (!isContinuationOnlyFinal) {
                  streamFinalText = finalText.slice(clampedStreamPrefixChars);
                }

                const hasTrackedPhasedText =
                  relayStream.commentaryText.trim().length > 0 &&
                  relayStream.finalAnswerText.trim().length > 0;
                if (!hasTrackedPhasedText) {
                  streamFinalText = withoutStreamPhaseBoundary(relayStream, streamFinalText);
                }

                // On recovery resumes, the agent may emit only the continuation suffix instead of
                // the full final text.
                if (isContinuationOnlyFinal) {
                  streamFinalText =
                    outputRun === undefined
                      ? mergeContinuationText(previousVisibleText, streamFinalText)
                      : withAddedText(previousVisibleText, streamFinalText);
                }
                await correctEndedLanes(isContinuationOnlyFinal ? relayStream.fullText : finalText);
                if (missingFiles.length > 0)
                  streamFinalText = withAddedText(
                    streamFinalText,
                    missingFilesNotice(missingFiles),
                  );

                // The lanes above have all of the text, whatever else the last one has shown.
                const hasNothingLeft = endedLanes.length > 0 && files.length === 0;
                if (
                  streamFinalText.trim().length === 0 &&
                  (hasNothingLeft || !streamShouldFinish)
                ) {
                  discardLane();
                  await superviseBusToAdapterCleanup([
                    () =>
                      runBusToAdapterBestEffort({
                        operation: "abort-output",
                        effect: async () => {
                          await abortOut("skip");
                        },
                      }),
                    () => cleanupSkippedOutput(activeOutputRefs),
                    async () => {
                      const isLinked = linkOutputRefs(endedLaneOutputRefs) && linkShownMessages();
                      if (isLinked) await deleteUnlinkedCheckpointCandidate();
                    },
                    endAnswer,
                    clearIngressAcknowledgement,
                  ]);

                  logger.info("reply relay skipped empty post-reanchor stream", {
                    requestId,
                    sessionId,
                  });
                  return { status: "return", value: undefined } as const;
                }

                if (statsLine.length > 0) {
                  const pushedStats = await pushOutputPart({
                    type: "meta.stats",
                    line: statsLine,
                  });
                  if (pushedStats.isErr()) {
                    processingError = pushedStats.error;
                    return { status: "return", value: undefined } as const;
                  }
                }

                relayStream = {
                  ...relayStream,
                  totalTextChars: Math.max(
                    relayStream.totalTextChars,
                    finalText.length,
                    clampedStreamPrefixChars + streamFinalText.length,
                  ),
                  visibleTextAcc: streamFinalText,
                  pendingNoReplyPrefix: "",
                  bufferNoReplyPrefix: false,
                };
                const preservesCommentaryPrefix = streamFinalText.startsWith(
                  relayStream.commentaryText,
                );
                const authoritativeFinalAnswer = preservesCommentaryPrefix
                  ? withoutStreamPhaseBoundary(
                      relayStream,
                      streamFinalText.slice(relayStream.commentaryText.length),
                      relayStream.commentaryText.length,
                    )
                  : "";
                const preservesKnownPhaseBoundary =
                  preservesCommentaryPrefix &&
                  relayStream.streamPhaseBoundaryPrefixChars > 0 &&
                  relayStream.streamPhaseBoundaryPrefix !== undefined &&
                  streamFinalText.slice(
                    relayStream.commentaryText.length,
                    relayStream.commentaryText.length + relayStream.streamPhaseBoundaryPrefixChars,
                  ) === relayStream.streamPhaseBoundaryPrefix;
                const preservesFinalAnswerSplit =
                  authoritativeFinalAnswer.startsWith(relayStream.finalAnswerText) ||
                  preservesKnownPhaseBoundary;
                const finalSegments =
                  relayStream.phaseSegmentsValid &&
                  relayStream.commentaryText.trim().length > 0 &&
                  relayStream.finalAnswerText.trim().length > 0 &&
                  preservesFinalAnswerSplit &&
                  authoritativeFinalAnswer.trim().length > 0
                    ? [relayStream.commentaryText, authoritativeFinalAnswer]
                    : undefined;
                const pushedFinal = await pushOutputPart({
                  type: "text.set",
                  text: streamFinalText,
                  phase: relayStream.textPhase,
                  ...(finalSegments === undefined ? {} : { finalSegments }),
                });
                if (pushedFinal.isErr()) {
                  processingError = pushedFinal.error;
                  return { status: "return", value: undefined } as const;
                }
                recordOutputPartDisposition(pushedFinal.value);
                const finished = await finishOutput();
                if (finished.isErr()) {
                  processingError = finished.error;
                  return { status: "return", value: undefined } as const;
                }
                const res = finished.value;

                await superviseBusToAdapterCleanup([
                  () => unlinkDiscardedFinishedOutputRefs(res),
                  async () => void linkOutputRefs(res.created, res.last),
                  forgetUnheardNotice,
                  endAnswer,
                  clearIngressAcknowledgement,
                ]);

                logger.info("reply relay finished", {
                  requestId,
                  sessionId,
                  finalTextChars: streamFinalText.length,
                });
                return { status: "return", value: undefined } as const;
              }

              default:
                return { status: "return", value: undefined } as const;
            }

            if (part) {
              const pushed = await pushOutputPart(part);
              if (pushed.isErr()) {
                processingError = pushed.error;
                return { status: "return", value: undefined } as const;
              }
              recordOutputPartDisposition(pushed.value);
            }

            return { status: "continue" } as const;
          })();
          if (processingError && !cancelled) await giveUpOutput();
          if (outcome.status === "return") return outcome.value;
          await finishOutputEvent(cursor);
        });

        if (processingError) return Result.err(processingError);
        return Result.ok(undefined);
      },
      applyOutReqDeliveryPolicy,
    );
    outputSub = adaptToolResultToHost(outputStarted);
    startupResources.subscription = outputSub;
    // Output that was already complete can end the relay before it knows its subscription.
    if (stopped) stopOutputSubscription();
    if (!stopped) bumpTimeout();
    if (input.ended?.endsAfter === null) await enqueue(endWithoutFinalText);
    observeSubscriptionDone(outputSub, outReqTopic(requestId), logger);

    if (env.perf.log) {
      const setupMs = Date.now() - subStart;
      const shouldWarn = setupMs >= env.perf.lagWarnMs;
      const shouldSample = env.perf.sampleRate > 0 && Math.random() < env.perf.sampleRate;
      if (shouldWarn || shouldSample) {
        if (shouldWarn) {
          logger.warn("perf.subscription_setup", {
            stage: "bus_to_adapter.output_subscribe",
            requestId,
            sessionId,
            setupMs,
          });
        } else {
          logger.info("perf.subscription_setup", {
            stage: "bus_to_adapter.output_subscribe",
            requestId,
            sessionId,
            setupMs,
          });
        }
      }
    }

    async function startTyping(): Promise<void> {
      if (typing || typingAttempted || input.ended || stopped) return;
      typingAttempted = true;
      recordRequestLatencyStage(requestId, "typingRequestedAt");
      const captured = await captureBusToAdapterEffect("start-typing", () =>
        adapter.startTyping(sessionRef, {
          onStarted: () => {
            const timing = finishDiscordMessageLatencyTrace(requestId);
            if (!timing || !env.perf.log) return;

            const shouldWarn = timing.totalMs >= env.perf.lagWarnMs;
            const shouldSample = env.perf.sampleRate > 0 && Math.random() < env.perf.sampleRate;
            if (shouldWarn) {
              logger.warn("perf.discord_message_to_typing", timing);
              return;
            }
            if (shouldSample) logger.info("perf.discord_message_to_typing", timing);
          },
        }),
      );
      if (captured.isErr()) {
        logger.warn(
          "surface typing indicator unavailable",
          formatBridgeTaggedErrorForLog(captured.error, {
            requestId,
            sessionId,
            causeErrorMessage: captured.error.causeErrorMessage,
          }),
        );
        return;
      }
      captured.value.match({
        ok: (subscription) => {
          typing = subscription;
          startupResources.typing = typing;
        },
        err: (error) => {
          typing = null;
          logger.warn("surface typing indicator unavailable", {
            requestId,
            sessionId,
            ...formatTaggedErrorForLog(error),
          });
        },
      });
    }
    await startTyping();
    if (stopped) await stopTyping();

    // The bus can redeliver a control. Keep its relay alive until the receipt can be read.
    const applyControl = async (
      apply: () => Promise<void>,
    ): Promise<ResultType<void, AnswerStoreFailed>> => {
      let result: ResultType<void, AnswerStoreFailed> = Result.ok(undefined);
      await enqueue(async () => {
        if (stopped) return;
        const allowed = readWritePermission();
        if (allowed.isErr()) {
          result = Result.err(allowed.error);
          return;
        }
        if (!allowed.value) return await relayStop();
        await repeatMoves(() => true);
        await apply();
      });
      return result;
    };

    return {
      sessionId,
      stopTyping,
      stop: async () => {
        await relayStop();
        await outputStopped;
      },
      hasEnded: () => stopped,
      isWaiting: () => !hasReadEnd && Date.now() - lastOutputAt >= LAST_OUTPUT_LIMIT_MS,
      stopWaiting,
      cancel: async () => {
        cancelled = true;
        fileRetries.cancel();
        // An output that waits to repeat a write holds the queue until it is aborted.
        const aborted = finishing ? abortForCancel() : null;
        const applied = await applyControl(async () => {
          await superviseBusToAdapterCleanup([() => aborted ?? abortForCancel(), endAnswer]);
        });
        if (applied.isErr()) return applied;
        await outputStopped;
        return applied;
      },
      reanchor: (reanchorInput) =>
        applyControl(async () => {
          const nextReplyTo = reanchorInput.inheritReplyTo ? currentReplyTo : reanchorInput.replyTo;
          const move = {
            requestId,
            lane: lane + 1,
            replyTo: nextReplyTo?.messageId ?? null,
            afterCursor: lastCursor,
          };
          writeAnswer((store) => store.recordMove(move));
          await switchOutputLane(
            nextReplyTo,
            reanchorInput.mode === "interrupt" ? "reanchor_interrupt" : "reanchor",
          );
        }),
    };
  }

  async function startRelay(
    input: Parameters<typeof startRelayUnchecked>[0],
  ): Promise<ResultType<ActiveRelay, EvtRequestRelayStartFailed>> {
    const resources: RelayStartupResources = {};
    {
      const attempt = await Result.tryPromise({
        try: async () => {
          return await startRelayUnchecked(input, resources);
        },
        catch: captureError,
      });

      if (attempt.isErr()) {
        const cause = attempt.error.cause;
        const settled = await Promise.allSettled([
          resources.output
            ? resources.output
                .abort("relay_start_failed")
                .then((result) => result.match({ ok: () => true, err: () => false }))
            : Promise.resolve(true),
          resources.subscription
            ? resources.subscription.stop().then(async (stopped) => {
                const stoppedCleanly = stopped.match({ ok: () => true, err: () => false });
                if (!stoppedCleanly) return false;
                const done = await resources.subscription?.done;
                return done?.match({ ok: () => true, err: () => false }) ?? false;
              })
            : Promise.resolve(true),
          resources.typing
            ? resources.typing
                .stop()
                .then((result) => result.match({ ok: () => true, err: () => false }))
            : Promise.resolve(true),
        ]);
        if (settled.some((result) => result.status === "rejected" || result.value === false)) {
          throw new Panic({
            message: "Relay startup cleanup left atomicity unknown",
            cause,
          });
        }
        if (
          EventDeliveryStartFailed.is(cause) ||
          AnswerStoreFailed.is(cause) ||
          (BusToAdapterEffectFailed.is(cause) && cause.operation === "find-failure-notice")
        ) {
          const deferred = params.answers !== undefined && !EventDeliveryStartFailed.is(cause);
          if (deferred) scheduleContinuation(input.requestId);
          return Result.err(
            new EvtRequestRelayStartFailed({
              cause,
              deferred,
              message: "The reply relay could not start",
            }),
          );
        }
        throw cause;
      }
      return Result.ok(attempt.value);
    }
  }

  /** Until it is disposed, a continuation starts no other relay, and a reply event waits. */
  function markStarting(requestId: string): Disposable {
    const { promise, resolve } = Promise.withResolvers<void>();
    startingRelays.set(requestId, promise);
    return {
      [Symbol.dispose]: () => {
        startingRelays.delete(requestId);
        resolve();
      },
    };
  }

  /** Its output can already be complete, so the relay may end while it starts. */
  async function launchRelay(
    input: RelayInput,
    signal: AbortSignal | undefined,
  ): ReturnType<typeof startRelay> {
    const { requestId, run } = input;
    const started = await startRelayWhenConnected(input, signal);
    return started.map((relay) => {
      if (!relay.hasEnded()) {
        activeRelays.set(requestId, relay);
        if (params.answers) scheduleContinuation(requestId, 0, WAITING_RELAY_LOOK_MS);
      }
      relayedByRequestId.set(requestId, { at: Date.now(), run });
      return relay;
    });
  }

  /** Undefined when the store cannot tell. */
  function findUnsettledAnswer(requestId: string): StoredAnswer | null | undefined {
    if (!params.answers) return null;
    const answer = answerValueOr(params.answers.get(requestId), undefined, logger, requestId);
    return answer && answer.settledRun >= answer.run ? null : answer;
  }

  function endExpiredRepair(answer: StoredAnswer): boolean {
    const deadline = repairDeadline(answer);
    if (Date.now() < deadline) return false;
    const { requestId, sessionId, run, terminalAt } = answer;
    if (answer.settledRun >= run) return true;
    const progress =
      terminalAt === null
        ? "The delivery receipt is unavailable."
        : `The delivery ended at ${new Date(terminalAt).toISOString()}.`;
    const notice = `Automatic repair of answer ${requestId} ended at ${new Date(deadline).toISOString()}. ${progress} Delivery to ${platform} is unconfirmed. Check the conversation and attachments before sending again.`;
    answerWrites?.add(requestId, {
      isOutdated: (current) => !current || current.run !== run || current.settledRun >= run,
      write: (store) => {
        const recorded =
          store.recordDisruption?.(sessionId, `answer:${requestId}:${run}`, notice) ??
          Result.ok(undefined);
        if (recorded.isErr()) return recorded;
        return store.settle({ requestId, run });
      },
    });
    forgetAnswer(requestId);
    return true;
  }

  function rememberInterruptedAnswer(answer: StoredAnswer): void {
    const { requestId, sessionId, run, terminalAt } = answer;
    if (!wasBegunBefore(requestId) || terminalAt === null || terminalAt > startedAt) return;
    const notice = `The run for answer ${requestId} ended at ${new Date(terminalAt).toISOString()}. Core restarted before verification of delivery to ${platform} finished. Check the conversation and attachments before sending again.`;
    answerWrites?.add(requestId, {
      isOutdated: () => false,
      write: (store) =>
        store.recordDisruption?.(sessionId, `answer:${requestId}:${run}:verify`, notice) ??
        Result.ok(undefined),
    });
  }

  function scheduleContinuation(
    requestId: string,
    attempt = 0,
    minDelayMs = 0,
    deadline: number | null = null,
  ): void {
    const delayMs = Math.min(
      (deadline ?? Infinity) - Date.now(),
      Math.max(minDelayMs, continueDelayMs(attempt)),
    );
    scheduleOnce(requestId, delayMs, () => void continueAnswer(requestId, attempt));
  }

  function scheduleOnce(key: string, delayMs: number, run: () => void): void {
    if (ingressStopped) return;
    continuationTimers.get(key)?.();
    const timeout = setTimeout(() => {
      continuationTimers.delete(key);
      run();
    }, delayMs);
    timeout.unref();
    continuationTimers.set(key, () => clearTimeout(timeout));
  }

  function continueAnswers(answers: readonly StoredAnswer[]): void {
    void Promise.all(answers.map(({ requestId }) => continueAnswer(requestId, 0)));
  }

  /** Without the list, nobody would come back to an answer of an earlier start. */
  function readUnsettledAgain(attempt: number): void {
    scheduleOnce("unsettled answers", continueDelayMs(attempt), () => {
      const read = answerValueOr(params.answers?.listUnsettled(platform), null, logger);
      if (read) continueAnswers(read);
      else readUnsettledAgain(attempt + 1);
    });
  }

  /** Redis can lose the end of an answer, and nothing else tells the relay that no more comes. */
  async function endLostWait(requestId: string, relay: ActiveRelay): Promise<void> {
    const answer = findUnsettledAnswer(requestId);
    if (answer && endExpiredRepair(answer)) return await relay.stop();
    if (answer?.ended && relay.isWaiting()) {
      const { run, firstRun } = answer;
      const found = await findRunOutputStart(requestId, { replyTs: 0, firstRun });
      const isLost = found.match({
        ok: ({ last, events }) =>
          last !== undefined &&
          !events.some(({ msg }) => {
            const isEnd = msg.type === lilacEventTypes.EvtAgentOutputResponseText;
            return isEnd && (msg.data.run ?? run) >= run;
          }),
        err: () => false,
      });
      if (isLost && relay.isWaiting()) return relay.stopWaiting();
    }
    if (activeRelays.get(requestId) === relay)
      scheduleContinuation(requestId, 0, WAITING_RELAY_LOOK_MS);
  }

  /** What the messages show that stay. A preview goes in any case. */
  async function readShownText(
    messages: readonly Pick<AnswerMessage, "part" | "ref">[],
  ): Promise<SurfaceOperationResult<string>> {
    let shown = "";
    for (const { part, ref } of messages) {
      if (!ref || !part || !isTextPart(part)) continue;
      const read = await adapter.readMsg(ref);
      if (read.isErr()) return Result.err(read.error);
      shown += read.value?.text ?? "";
    }
    return Result.ok(shown);
  }

  /**
   * Whether the surface shows text that the output does not have any more. It can be the only place that has the answer,
   * so nothing that is left of the output may be repeated over it.
   */
  async function showsLostText(
    { sessionId, messages }: StoredAnswer,
    events: readonly OutputEvent[],
  ): Promise<boolean> {
    const sessionRef: SessionRef = policy.refs.createSessionRef(sessionId);
    const shown = await readShownText(
      messages.map(({ part, messageId }) => ({
        part,
        ref: messageId === null ? undefined : ({ ...sessionRef, messageId } as MsgRef),
      })),
    );
    const isLost = shown
      .map((text) => lettersOf(text) !== "" && !hasSaid(events, text))
      .tryRecover((error) =>
        surfaceRetryAfterMs(error) === null ? Result.ok(true) : Result.err(error),
      );
    return adaptSurfaceOperationToRelay("read-answer", isLost);
  }

  /** The final text that the run has stored. Only a run that completed has all of its answer in it. */
  function findStoredEnd(answer: StoredAnswer, use: "replay" | "compare"): string | undefined {
    const { requestId, cancelled, completed, startedAt, terminalAt } = answer;
    const read = params.transcriptStore?.getRequestTranscript?.({ requestId });
    if ((cancelled && !completed) || !read) return undefined;
    const transcript = adaptToolResultToHost(
      read.tryRecover((error) =>
        TranscriptStoreSqliteDriverFailure.is(error) ? Result.err(error) : Result.ok(null),
      ),
    );
    // The request can have had an answer before this one.
    if (!transcript) return undefined;
    if (terminalAt === null || terminalAt >= startedAt)
      return transcript.updatedTs >= startedAt ? transcript.finalText : undefined;
    // The clock can move back before or after the transcript is saved. Only the first answer
    // rules out another delivery's transcript. A save on the new clock can only confirm visible text.
    if (
      !completed ||
      answer.firstRun !== 1 ||
      answer.requestDeliveryId === null ||
      transcript.requestId !== requestId ||
      transcript.sessionId !== answer.sessionId ||
      transcript.requestClient !== answer.platform
    )
      return undefined;
    if (transcript.updatedTs >= startedAt) return transcript.finalText;
    if (use === "compare" && transcript.updatedTs <= terminalAt) return transcript.finalText;
    return undefined;
  }

  /** What Redis has lost of an answer, from what this process has read and what the run has stored. */
  function completeOutput(
    answer: StoredAnswer,
    found: ReadOutput & { readonly last: Cursor | null | undefined; readonly finalRun: number },
  ): ReadOutput | undefined {
    const { requestId, sessionId, run, completed } = answer;
    const known = found.last === null ? readOutputs.get(requestId) : undefined;
    const { last, finalRun } = known ? endOfReadOutput(known) : found;
    const isLost = completed && last !== undefined && finalRun < run;
    const finalText = isLost ? findStoredEnd(answer, "replay") : undefined;
    if (finalText === undefined) return known;
    const { start, events, files } = known ?? found;
    const cursor = last ?? "0-0";
    const msg: OutputEvent["msg"] = {
      topic: outReqTopic(requestId),
      key: requestId,
      id: cursor,
      type: lilacEventTypes.EvtAgentOutputResponseText,
      ts: Date.now(),
      headers: { request_id: requestId, session_id: sessionId, request_client: platform },
      data: { run, finalText, delivery: finalText ? "reply" : "skip" },
    };
    return { start, events: [...events, { msg, cursor }], files, mayLackFiles: true };
  }

  /** Brings the surface to the end of an answer that no run writes any more. */
  async function continueAnswer(requestId: string, attempt: number): Promise<void> {
    if (ingressStopped || startingRelays.has(requestId)) return;
    const relay = activeRelays.get(requestId);
    if (relay) return await endLostWait(requestId, relay);
    // The record can lack a message that the surface shows.
    const isStored = answerWrites?.repeat(requestId) ?? true;
    if (!isStored) return scheduleContinuation(requestId, attempt + 1);
    const answer = findUnsettledAnswer(requestId);
    if (answer === null) {
      forgetAnswer(requestId);
      return;
    }
    if (!answer) return scheduleContinuation(requestId, attempt + 1);
    if (endExpiredRepair(answer)) return;
    if (!answer.ended) return scheduleContinuation(requestId, 0, WAITING_RELAY_LOOK_MS);
    rememberInterruptedAnswer(answer);
    const { sessionId, run, firstRun, cancelled, completed } = answer;
    using _starting = markStarting(requestId);
    const continued = await captureBusToAdapterEffect("continue-answer", async () => {
      const found = adaptToolResultToHost(
        await findRunOutputStart(requestId, { replyTs: 0, firstRun }),
      );
      const known = completeOutput(answer, { ...found, files: new Map() });
      const output = known ? endOfReadOutput(known) : found;
      const isEndKnown = output.finalRun >= run;
      const hasLostEnd = !isEndKnown || known?.mayLackFiles;
      // A cancel after the run had completed must not replace the text that only the surface has now.
      const isCancelled = cancelled && !(completed && hasLostEnd);
      const mayBeAhead = !isEndKnown && !isCancelled && output.last !== undefined;
      const isAhead = mayBeAhead && (await showsLostText(answer, (known ?? found).events));
      const endsAfter = isAhead ? null : output.last;
      const target = policy.refs.resolveInitialReplyTarget({ requestId, sessionId });
      const relayInput: RelayInput = {
        requestId,
        sessionId,
        adapter,
        bus,
        platform,
        requestClient: platform,
        idleTimeoutMs,
        initialReplyTo: target.kind === "target" ? target.ref : undefined,
        outputStart: isAhead ? (output.last ?? undefined) : output.start,
        textLimits: replayTextLimits((known ?? found).events, firstRun),
        // The end replaces what it has to, so nothing before it takes a message back.
        repeatsUntil: isEndKnown ? undefined : endsAfter,
        repeatedText: found.repeatedText,
        run,
        firstRun,
        ended: {
          cancelled: isCancelled,
          endsAfter: isEndKnown ? undefined : endsAfter,
          storedEnd: isEndKnown ? undefined : findStoredEnd(answer, "compare"),
          attempt,
        },
        known: isAhead ? undefined : known,
      };
      if (!endExpiredRepair(answer))
        adaptToolResultToHost(await launchRelay(relayInput, undefined));
    });
    if (continued.isErr()) {
      logger.warn(
        "failed to go on with an answer",
        formatBridgeTaggedErrorForLog(continued.error, {
          requestId,
          sessionId,
          attempt,
          causeErrorMessage: continued.error.causeErrorMessage,
        }),
      );
      scheduleContinuation(requestId, attempt + 1, 0, repairDeadline(answer));
    }
  }

  /** Waits for a connection, because agents can hold all of them for longer than a delivery is retried. */
  async function startRelayWhenConnected(
    input: Parameters<typeof startRelay>[0],
    signal: AbortSignal | undefined,
  ): ReturnType<typeof startRelay> {
    const failureOf = (result: Awaited<ReturnType<typeof startRelay>>) =>
      result.match({ ok: () => null, err: (error) => error });
    let started = await startRelay(input);
    const failure = failureOf(started);
    if (!failure || !signal || !EventDeliveryStartFailed.is(failure.cause)) return started;
    logger.warn("reply relay waits for a connection", {
      requestId: input.requestId,
      sessionId: input.sessionId,
      ...formatTaggedErrorForLog(failure),
    });
    while (EventDeliveryStartFailed.is(failureOf(started)?.cause) && !signal.aborted) {
      await Bun.sleep(RELAY_START_RETRY_MS);
      if (!signal.aborted) started = await startRelay(input);
    }
    return started;
  }

  // A run that has not ended starts again and gets a relay. A late cancel of an ended one starts nothing.
  if (isUnsettledUnread) readUnsettledAgain(0);
  else continueAnswers(unsettled);

  const handle = {
    platform,
    beginDrain: async (opts?: { deadlineMs?: number }) => {
      await stopIngress();

      const deadlineMs = Math.max(1, opts?.deadlineMs ?? 3_000);
      const startedAt = Date.now();

      while (activeRelays.size > 0 && Date.now() - startedAt < deadlineMs) {
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    stop: async () => {
      await stopIngress();
      await superviseBusToAdapterCleanup(
        [...activeRelays.values()].map((relay) => () => relay.stop()),
      );
    },
  };
  return handle;
}
