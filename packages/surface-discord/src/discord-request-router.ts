import type { ScheduledWake } from "@stanley2058/lilac-surface-contracts/events";
import { OperationAndCleanupFailed } from "@stanley2058/lilac-utils/error-capture";
import { holdsEarlierConversation, holdsSummary } from "./request-composition/checkpoint-selection";
import { discordInputMessageIds, joinPromptMessageIds } from "./discord-input";
import { readWakeHistory } from "./wake-history";
import { completedSkipReply, toolCallIds, discordSkippedReply } from "./skip-reply";
import type { JobWakeDelivery } from "@stanley2058/lilac-execution/jobs/job-service";
import { createFreshOnlyLineage } from "@stanley2058/lilac-event-bus/run-primary-lineage";
import { deriveRequestDeliveryId } from "@stanley2058/lilac-event-bus/request-delivery-id";
import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import { consumerId } from "@stanley2058/lilac-event-bus/event-bus-consumer";
import {
  RetryBudget,
  retryTemporary,
  type RetryClock,
} from "@stanley2058/lilac-utils/retry-temporary";
import {
  createLogger,
  extractAiErrorLogDetails,
  formatTaggedErrorForLog,
  getCoreConfig,
  env,
  isPanic,
  type CoreConfig,
} from "@stanley2058/lilac-utils";
import {
  EventFetchContractInvalid,
  lilacEventTypes,
  type DeliveryDisposition,
  type EventDeliveryDoneError,
  type EventDeliveryStartFailed,
  type EventDeliveryStopFailed,
  type EvtAdapterMessageCreatedData,
  type LilacBus,
  type RequestQueueMode,
} from "@stanley2058/lilac-event-bus";
import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import { Panic, Result, TaggedError, type Result as ResultType } from "better-result";
import type { Logger } from "@stanley2058/simple-module-logger";
import type {
  SurfaceAdapter,
  SurfaceOperationError,
} from "@stanley2058/lilac-surface-contracts/adapter";
import type { MsgRefFor } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import type {
  MsgRef,
  SessionRef,
  SurfaceMessage,
  SurfaceSelf,
} from "@stanley2058/lilac-surface-contracts/types";
import {
  normalizeDiscordRaw,
  type NormalizedDiscordRaw,
} from "@stanley2058/lilac-discord-store/discord-raw-normalizer";
import {
  CORE_SURFACE_PROJECTION_FORMAT_VERSION,
  type TranscriptStore,
} from "@stanley2058/lilac-transcript/transcript-store";
import { composeRecentChannelMessages, type RequestCompositionError } from "./request-composition";
import { prepareStoredMessagesForBus } from "@stanley2058/lilac-request-delivery/prepare-bus-messages";
import {
  formatDiscordJobWakeRequestId,
  formatDiscordMessageRequestId,
  parseRequestId,
} from "@stanley2058/lilac-surface-contracts/request-ids";
import { recordRequestLatencyStage } from "@stanley2058/lilac-surface-contracts/request-latency-trace";

import {
  type SessionMode,
  combineTextTransforms,
  previewText,
  resolveBotMentionNames,
  normalizeGateText,
  parseLeadingModelOverride,
  stripLeadingModelOverrideDirective,
  parseSteerDirectiveMode,
  stripCurrentContinueDirective,
  stripLeadingInterruptDirective,
  stripRoutingDirectives,
  shouldRunDirectReplyMentionGate,
  randomRequestId,
  bufferedPromptRequestIdForActiveRequest,
  parseDiscordMsgRefFromAdapterEvent,
  resolveSessionConfigId,
  getSessionMode,
  resolveSessionGateEnabled,
  resolveSessionModelOverride,
  buildDiscordUserAliasById,
  getDiscordFlags,
} from "./discord-request-router/common";

import {
  type BufferedMessage,
  type RouterGateInput,
  type RouterGateDecision,
  shouldForwardByGate,
} from "./discord-request-router/gate";
import {
  adapterSubscriptionId,
  cursorBefore,
  type DiscordEventDeadLetters,
} from "./discord-request-router/dead-letters";
import {
  type PublishBusRequestInput,
  DiscordRequestDeliveryFailed,
  type DiscordMessageKey,
  type DiscordRequestDeliveryPort,
  DiscordRequestPublishAndCleanupFailed,
  type DiscordRequestPublication,
  type DiscordRequestPublishError,
  publishActiveChannelPrompt as publishActiveChannelPromptImpl,
  publishBusRequest as publishBusRequestImpl,
  publishComposedRequest as publishComposedRequestImpl,
  publishSingleMessage as publishSingleMessageImpl,
  publishSurfaceOutputReanchor,
  requestFinder,
} from "./discord-request-router/publish";
import type { DiscordMessageCacheAccess } from "@stanley2058/lilac-discord-store/discord-search-store";
import {
  ResourceIdCollisionExhausted,
  ResourceStoreFailure,
  type ResourceRegistry,
} from "@stanley2058/lilac-transcript/resource";
import {
  resolvePreviousBatchMessageText as resolvePreviousBatchMessageTextImpl,
  resolvePreviousMessageText as resolvePreviousMessageTextImpl,
  resolveRepliedToMessageText as resolveRepliedToMessageTextImpl,
} from "./discord-request-router/context";
import { decideActiveRequestRoute } from "./discord-request-router/decisions";
import { type CustomCommandManager } from "@stanley2058/lilac-utils/custom-command-manager";
import {
  formatBridgeLogContext,
  formatBridgeTaggedErrorForLog,
} from "@stanley2058/lilac-surface-contracts/bridge-log";
import {
  relayJoinsActiveRequest,
  type DiscordRelayAdmission,
  type DiscordRelayOutputRecorder,
  type DiscordRelayRaw,
} from "@stanley2058/lilac-discord-store/discord-relay";
import { deleteRequestBlobHandles } from "@stanley2058/lilac-request-delivery/request-blob-handles";
import { compareMessagePosition } from "./discord-message-position";
import { parseLeadingContinueDirective } from "@stanley2058/lilac-discord-store/directives";
import {
  isDiscordContextTextCommand,
  type DiscordContextReportProvider,
} from "./discord-context-command";

export type DiscordRequestCompositionFailurePolicy = {
  readonly disposition:
    | "drop-integrity-failure"
    | "drop-permanent-gateway-event"
    | "drop-transient-gateway-event";
  readonly level: "error" | "warn";
  readonly retryable: boolean;
};

export function discordRequestCompositionFailurePolicy(
  error: RequestCompositionError,
): DiscordRequestCompositionFailurePolicy {
  if (error instanceof ResourceStoreFailure || error instanceof ResourceIdCollisionExhausted) {
    return {
      disposition: "drop-transient-gateway-event",
      level: "warn",
      retryable: true,
    };
  }
  if (
    error._tag === "DiscordRequestCompositionAndCleanupFailed" ||
    error._tag === "OperationAndCleanupFailed" ||
    error._tag === "DiscordStoredBlobPreparationFailed"
  ) {
    return { disposition: "drop-integrity-failure", level: "error", retryable: true };
  }
  if (error._tag === "StoredMessageValidationError") {
    return { disposition: "drop-integrity-failure", level: "error", retryable: false };
  }
  return discordSurfaceCompositionFailurePolicy(error);
}

function discordSurfaceCompositionFailurePolicy(
  error: SurfaceOperationError,
): DiscordRequestCompositionFailurePolicy {
  switch (error._tag) {
    case "SurfaceRateLimited":
    case "SurfaceUnavailable":
      return {
        disposition: "drop-transient-gateway-event",
        level: "warn",
        retryable: true,
      };
    case "SurfaceOperationUnsupported":
    case "SurfacePlatformMismatch":
    case "SurfaceSessionMismatch":
    case "SurfaceInvalidInput":
    case "SurfaceOperationPartiallyCompleted":
    case "SurfaceMessageNotFound":
    case "SurfacePermissionDenied":
      return {
        disposition: "drop-permanent-gateway-event",
        level: "warn",
        retryable: false,
      };
  }
}

function logDiscordRequestCompositionFailure(
  logger: Logger,
  requestId: string,
  sessionId: string,
  error: RequestCompositionError,
): void {
  const policy = discordRequestCompositionFailurePolicy(error);
  logCompositionFailureWithPolicy(logger, { requestId, sessionId }, error, policy);
}

function logCompositionFailureWithPolicy(
  logger: Logger,
  request: { readonly requestId: string; readonly sessionId: string },
  error: RequestCompositionError,
  { level, disposition, retryable }: DiscordRequestCompositionFailurePolicy,
): void {
  logger[level]("request composition failed", {
    ...request,
    disposition,
    retryable,
    ...formatTaggedErrorForLog(error),
  });
}

function logDiscordRequestPublishFailure(
  logger: Logger,
  requestId: string,
  sessionId: string,
  error: DiscordRequestPublishError,
): void {
  if (
    error instanceof DiscordRequestDeliveryFailed ||
    error instanceof DiscordRequestPublishAndCleanupFailed
  ) {
    logger.error("request delivery failed", {
      requestId,
      sessionId,
      ...formatTaggedErrorForLog(error),
    });
    return;
  }
  logDiscordRequestCompositionFailure(logger, requestId, sessionId, error);
}

function requestPublishRoutingError(
  error: DiscordRequestPublishError,
): BusRequestRouterRoutingError {
  return new BusRequestRouterRoutingError({
    cause: error,
    retryable: discordRequestPublishFailureIsTemporary(error),
    message: "Bus request router failed while handling evt.adapter",
  });
}

function wakeLookupRoutingError(cause: SurfaceOperationError): BusRequestRouterRoutingError {
  return new BusRequestRouterRoutingError({
    cause,
    retryable: discordSurfaceCompositionFailurePolicy(cause).retryable,
    message: cause.message,
  });
}

function suppressionRoutingError(
  cause: BusRequestRouterSuppressionFailed,
): BusRequestRouterRoutingError {
  return new BusRequestRouterRoutingError({ cause, retryable: true, message: cause.message });
}

function messageLookupRoutingError(
  cause: DiscordRequestDeliveryFailed,
): BusRequestRouterRoutingError {
  return new BusRequestRouterRoutingError({
    cause,
    retryable: true,
    message: "Could not look up the request of a message",
  });
}

function discordRequestPublishFailureIsTemporary(error: DiscordRequestPublishError): boolean {
  if (error instanceof DiscordRequestDeliveryFailed) return true;
  if (error instanceof DiscordRequestPublishAndCleanupFailed) return true;
  return discordRequestCompositionFailurePolicy(error).retryable;
}

/** Without an ID, the delivery gets the one of its message. */
type MessageRequestInput<Publish extends (params: never) => unknown> = Omit<
  Parameters<Publish>[0]["input"],
  "requestDeliveryId"
> & { cfg: CoreConfig; requestDeliveryId?: string };

type ActiveSessionState = {
  requestId: string;
  publishing?: Promise<ResultType<DiscordRequestPublication, BusRequestRouterRoutingError>>;
  /** The messages that can reach the runner before the request that they are for. */
  sentAheadMessageIds: Set<string>;
  /** Set once the router knows which messages the prompt contains. */
  promptMessageIds?: readonly string[];
  activeOutputMessageIds: Set<string>;
};

export class BusRequestRouterMissingHeadersError extends TaggedError(
  "BusRequestRouterMissingHeadersError",
)<{
  readonly message: string;
}> {}

export class BusRequestRouterRoutingError extends TaggedError("BusRequestRouterRoutingError")<{
  readonly cause: unknown;
  /** False only when another attempt cannot change the outcome. */
  readonly retryable: boolean;
  readonly message: string;
}> {}

export class BusRequestRouterLifecycleCorrelationInvalid extends TaggedError(
  "BusRequestRouterLifecycleCorrelationInvalid",
)<{
  readonly message: string;
}> {}

export class BusRequestRouterActiveBatchGateFailed extends TaggedError(
  "BusRequestRouterActiveBatchGateFailed",
)<{
  readonly cause: unknown;
  readonly message: string;
}> {}

export class BusRequestRouterDebounceFlushFailed extends TaggedError(
  "BusRequestRouterDebounceFlushFailed",
)<{
  readonly cause: unknown;
  readonly message: string;
}> {}

class BusRequestRouterConfigReloadFailed extends TaggedError("BusRequestRouterConfigReloadFailed")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

class BusRequestRouterSuppressionFailed extends TaggedError("BusRequestRouterSuppressionFailed")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

type RouterDeliverySubscription = {
  readonly done: Promise<ResultType<void, EventDeliveryDoneError>>;
  stop(): Promise<ResultType<void, EventDeliveryStopFailed>>;
};

/** Who the wake is for, and the message that it answers. */
export type DiscordWakeOrigin = {
  readonly messageId: string | null;
  readonly userId: string | null;
};

export type DiscordJobWakeInput = {
  readonly wakeId: string;
  readonly sessionId: string;
  /** The first one whose message still exists is taken. */
  readonly origins: readonly DiscordWakeOrigin[];
  readonly promptText: string;
  /**
   * A scheduled run starts even when the session has no history, because its prompt says what to do.
   * Outside threads and DMs it takes no history, which by then can be another conversation. It has a
   * time to keep, so it joins a request that is at work.
   */
  readonly isScheduled?: boolean;
  readonly scheduledWake?: ScheduledWake;
};

/** An input that its request accepted but never read, or that arrived after the request ended. */
export type DiscordMissedInput = {
  readonly requestDeliveryId: string;
  readonly endedRequestId: string;
  readonly messageRef: MsgRef;
  readonly queue: RequestQueueMode;
  readonly modelOverride?: string;
  /** Another request that waits in the session. */
  readonly openRequestId?: string;
  /** Messages that the input took along. */
  readonly absorbedMessageRefs?: readonly MsgRef[];
  /** False once the user cancelled the input. */
  isWaiting(): boolean;
};

/** A scheduled run that joined a request which ended without reading it. */
export type DiscordMissedScheduledRun = Pick<
  DiscordJobWakeInput,
  "sessionId" | "origins" | "promptText" | "scheduledWake"
> &
  Pick<DiscordMissedInput, "requestDeliveryId" | "endedRequestId" | "isWaiting">;

/** A deferred input needs another try on the next start. A settled one needs nothing more. */
export type DiscordMissedInputOutcome = "settled" | "deferred";

export type DiscordCancelTarget =
  | { readonly kind: "request"; readonly requestId: string }
  /** The message had no request yet. */
  | { readonly kind: "withdrawn" }
  | { readonly kind: "none" };

export type DiscordRequestRouter = {
  /** A new request takes over the delivery of the input in the transaction that prepares it. */
  resubmitMissedInput(input: DiscordMissedInput): Promise<DiscordMissedInputOutcome>;
  resubmitMissedScheduledRun(input: DiscordMissedScheduledRun): Promise<DiscordMissedInputOutcome>;
  /** What a cancel at the message ends. A message without a request gets none from then on. */
  cancelMessage(
    message: DiscordMessageKey,
  ): ResultType<DiscordCancelTarget, DiscordRequestDeliveryFailed>;
  readonly done: Promise<ResultType<void, EventDeliveryDoneError>>;
  stop(): Promise<void>;
  publishJobWake(input: DiscordJobWakeInput): Promise<ResultType<JobWakeDelivery, Error>>;
  /** Output messages are oldest first. */
  activeRequest(
    sessionId: string,
  ): { readonly requestId: string; readonly outputMessageIds: readonly string[] } | undefined;
  relayAdmission(input: {
    readonly sessionId: string;
    readonly replyToMessageId?: string;
    readonly replyToBot: boolean;
    readonly steer?: boolean;
  }): DiscordRelayAdmission;
};

export type ResidualDiscordRequestRouter = {
  readonly done: Promise<ResultType<void, EventDeliveryDoneError>>;
  stop(): Promise<ResidualDiscordRequestRouterStopOutcome>;
};

export class DiscordRequestRouterSubscriptionStartRejected extends TaggedError(
  "DiscordRequestRouterSubscriptionStartRejected",
)<{
  readonly cause: unknown;
  readonly message: string;
}> {}

export class DiscordRequestRouterAdapterSelfLookupRejected extends TaggedError(
  "DiscordRequestRouterAdapterSelfLookupRejected",
)<{
  readonly cause: unknown;
  readonly message: string;
}> {}

export class DiscordRequestRouterSubscriptionStopRejected extends TaggedError(
  "DiscordRequestRouterSubscriptionStopRejected",
)<{
  readonly cause: unknown;
  readonly message: string;
}> {}

export type DiscordRequestRouterStartupFailure =
  | EventDeliveryStartFailed
  | DiscordRequestRouterSubscriptionStartRejected
  | DiscordRequestRouterAdapterSelfLookupRejected;

export type DiscordRequestRouterCleanupFailure =
  | EventDeliveryStopFailed
  | DiscordRequestRouterSubscriptionStopRejected;

export class ResidualDiscordRequestRouterStopFailed extends TaggedError(
  "ResidualDiscordRequestRouterStopFailed",
)<{
  readonly failures: readonly DiscordRequestRouterCleanupFailure[];
  readonly message: string;
}> {}

export type ResidualDiscordRequestRouterStopOutcome =
  | {
      readonly kind: "result";
      readonly result: ResultType<void, ResidualDiscordRequestRouterStopFailed>;
      readonly residualRouter: ResidualDiscordRequestRouter | null;
    }
  | {
      readonly kind: "panic";
      readonly panic: Panic;
      readonly additionalPanics: readonly Panic[];
      readonly ordinaryFailure: ResidualDiscordRequestRouterStopFailed | null;
      readonly residualRouter: ResidualDiscordRequestRouter;
    };

type DiscordRequestRouterStartError =
  | DiscordRequestRouterStartupFailure
  | OperationAndCleanupFailed;

export type DiscordRequestRouterStartOutcome =
  | {
      readonly kind: "result";
      readonly result: ResultType<DiscordRequestRouter, DiscordRequestRouterStartError>;
      readonly residualRouter: ResidualDiscordRequestRouter | null;
    }
  | {
      readonly kind: "panic";
      readonly panic: Panic;
      readonly additionalPanics: readonly Panic[];
      readonly startupFailure: DiscordRequestRouterStartupFailure | null;
      readonly ordinaryCleanupFailure: ResidualDiscordRequestRouterStopFailed | null;
      readonly residualRouter: ResidualDiscordRequestRouter | null;
    };

function lifecycleDeliveryPolicy(
  error: BusRequestRouterMissingHeadersError | BusRequestRouterLifecycleCorrelationInvalid,
): DeliveryDisposition {
  switch (error._tag) {
    case "BusRequestRouterLifecycleCorrelationInvalid":
    case "BusRequestRouterMissingHeadersError":
      return "dead-letter";
  }
}

function routingDeliveryPolicy(error: BusRequestRouterRoutingError): DeliveryDisposition {
  return error.retryable ? "retry" : "park-pending";
}

const INTERACTIVE_MESSAGE_LIMIT_MS = 24 * 60 * 60_000;
const EXPIRED_NOTICE =
  "I could not start on this message. It is at least 24 hours old. Please send it again if you still want me to handle it.";
const MISSING_CONTEXT_NOTICE =
  "System notice: The messages before this one could not be read. If you have the surface.messages.list tool, you can read them with it.";
const UNANSWERED_NOTICE =
  "I could not start on this message. Please send it again in a few minutes.";
/** About as long as the repeated deliveries of a message that is not part of a batch. */
const BATCH_RETRY_LIMIT_MS = 30_000;
/** These limits follow each other, up to the one of the store. Core gives a stopping router 2 s. */
const STOP_FLUSH_LIMIT_MS = 900;
const STOP_LEAVE_LIMIT_MS = 600;
const STOP_STORE_LIMIT_MS = 300;
/** Waiting messages have no other copy, so they go on without a gate that takes longer. */
const STOP_GATE_LIMIT_MS = 500;
const BATCHED_MESSAGE_LIMIT = 1_000;

function surfaceDeliveryPolicy(error: BusRequestRouterMissingHeadersError): DeliveryDisposition {
  switch (error._tag) {
    case "BusRequestRouterMissingHeadersError":
      return "dead-letter";
  }
}

function adapterDeliveryPolicy(error: BusRequestRouterRoutingError): DeliveryDisposition {
  switch (error._tag) {
    case "BusRequestRouterRoutingError":
      return routingDeliveryPolicy(error);
  }
}

async function captureRouterRouting<T>(
  operation: () => Promise<ResultType<T, BusRequestRouterRoutingError>>,
): Promise<ResultType<T, BusRequestRouterRoutingError>> {
  const attempt = await Result.tryPromise({ try: operation, catch: captureError });

  if (attempt.isErr()) {
    const cause = attempt.error.cause;
    if (isPanic(cause)) throw cause;
    return Result.err(
      new BusRequestRouterRoutingError({
        cause,
        retryable: true,
        message: "Bus request router failed while handling evt.adapter",
      }),
    );
  }
  return attempt.value;
}

async function captureRouterActiveBatchGate(
  operation: () => Promise<RouterGateDecision>,
): Promise<ResultType<RouterGateDecision, BusRequestRouterActiveBatchGateFailed>> {
  const attempt = await Result.tryPromise({
    try: async () => {
      return Result.ok(await operation());
    },
    catch: captureError,
  });

  if (attempt.isErr()) {
    const cause = attempt.error.cause;
    if (isPanic(cause)) throw cause;
    return Result.err(
      new BusRequestRouterActiveBatchGateFailed({
        cause,
        message: "Active-batch router gate failed",
      }),
    );
  }
  return attempt.value;
}

async function captureRouterDebounceFlush(input: {
  readonly operation: () => Promise<void>;
  readonly reportFatalPanic: (panic: Panic) => void;
}): Promise<ResultType<void, BusRequestRouterDebounceFlushFailed>> {
  const attempt = await Result.tryPromise({
    try: async () => {
      await input.operation();
      return Result.ok(undefined);
    },
    catch: captureError,
  });

  if (attempt.isErr()) {
    const cause = attempt.error.cause;
    if (isPanic(cause)) {
      input.reportFatalPanic(cause);
      return Result.ok(undefined);
    }
    return Result.err(
      new BusRequestRouterDebounceFlushFailed({
        cause,
        message: "Bus request router debounce flush failed",
      }),
    );
  }
  return attempt.value;
}

type RouterSubscriptionRollbackOutcome = {
  readonly failures: readonly DiscordRequestRouterCleanupFailure[];
  readonly panics: readonly Panic[];
  readonly residualSubscriptions: readonly RouterDeliverySubscription[];
};

async function stopRouterSubscriptionsAllSettled(
  subscriptions: readonly RouterDeliverySubscription[],
): Promise<RouterSubscriptionRollbackOutcome> {
  const failures: DiscordRequestRouterCleanupFailure[] = [];
  const panics: Panic[] = [];
  const residualSubscriptions: RouterDeliverySubscription[] = [];

  for (const subscription of subscriptions.toReversed()) {
    const [stopped] = await Promise.allSettled([Promise.resolve().then(() => subscription.stop())]);
    if (!stopped) continue;
    if (stopped.status === "rejected") {
      residualSubscriptions.push(subscription);
      if (isPanic(stopped.reason)) {
        panics.push(stopped.reason);
      } else {
        failures.push(
          new DiscordRequestRouterSubscriptionStopRejected({
            cause: stopped.reason,
            message: "Discord request router subscription stop rejected during cleanup",
          }),
        );
      }
      continue;
    }
    const result = stopped.value;
    if (result.isErr()) {
      residualSubscriptions.push(subscription);
      failures.push(result.error);
    }
  }

  return { failures, panics, residualSubscriptions };
}

async function adaptRouterSelfLookup(
  operation: () => Promise<SurfaceSelf>,
): Promise<ResultType<SurfaceSelf, DiscordRequestRouterAdapterSelfLookupRejected | Panic>> {
  return Result.tryPromise({
    try: operation,
    catch: <T>(cause: T) =>
      Panic.is(cause)
        ? cause
        : new DiscordRequestRouterAdapterSelfLookupRejected({
            cause,
            message: "Discord request router adapter self lookup rejected",
          }),
  });
}

async function rollbackRouterSubscriptionStartup(
  startedSubscriptions: readonly RouterDeliverySubscription[],
): Promise<RouterSubscriptionRollbackOutcome> {
  return stopRouterSubscriptionsAllSettled(startedSubscriptions);
}

async function adaptRouterSubscriptionStart(
  started: Promise<ResultType<RouterDeliverySubscription, EventDeliveryStartFailed>>,
): Promise<ResultType<RouterDeliverySubscription, DiscordRequestRouterStartupFailure | Panic>> {
  const captured = await Result.tryPromise({
    try: () => started,
    catch: <T>(cause: T) =>
      Panic.is(cause)
        ? cause
        : new DiscordRequestRouterSubscriptionStartRejected({
            cause,
            message: "Discord request router subscription start rejected",
          }),
  });
  return Result.flatten(captured);
}

function superviseRouterSubscriptionsDone(
  subscriptions: readonly RouterDeliverySubscription[],
): Promise<ResultType<void, EventDeliveryDoneError>> {
  return Promise.race(subscriptions.map((subscription) => subscription.done));
}

async function adaptRouterSubscriptionsStop(
  subscriptions: readonly RouterDeliverySubscription[],
): Promise<void> {
  const results = await Promise.all(subscriptions.map((subscription) => subscription.stop()));
  for (const result of results) adaptToolResultToHost(result);
}

function createResidualDiscordRequestRouter(
  subscriptions: readonly RouterDeliverySubscription[],
): ResidualDiscordRequestRouter {
  return {
    done: superviseRouterSubscriptionsDone(subscriptions),
    stop: async () => {
      const stopped = await stopRouterSubscriptionsAllSettled(subscriptions);
      const residualRouter =
        stopped.residualSubscriptions.length > 0
          ? createResidualDiscordRequestRouter(stopped.residualSubscriptions)
          : null;
      const ordinaryFailure =
        stopped.failures.length > 0
          ? new ResidualDiscordRequestRouterStopFailed({
              failures: stopped.failures,
              message: "Discord request router residual subscription cleanup failed",
            })
          : null;

      const panic = stopped.panics[0];
      if (panic && residualRouter) {
        return {
          kind: "panic",
          panic,
          additionalPanics: stopped.panics.slice(1),
          ordinaryFailure,
          residualRouter,
        };
      }
      if (ordinaryFailure) {
        return {
          kind: "result",
          result: Result.err(ordinaryFailure),
          residualRouter,
        };
      }
      return { kind: "result", result: Result.ok(undefined), residualRouter: null };
    },
  };
}

async function finishRouterSubscriptionStartFailure(
  startup: DiscordRequestRouterStartupFailure | Panic,
  startedSubscriptions: readonly RouterDeliverySubscription[],
): Promise<DiscordRequestRouterStartOutcome> {
  const rollback = await rollbackRouterSubscriptionStartup(startedSubscriptions);
  const residualRouter =
    rollback.residualSubscriptions.length > 0
      ? createResidualDiscordRequestRouter(rollback.residualSubscriptions)
      : null;
  const ordinaryCleanupFailure =
    rollback.failures.length > 0
      ? new ResidualDiscordRequestRouterStopFailed({
          failures: rollback.failures,
          message: "Discord request router startup rollback cleanup failed",
        })
      : null;

  if (isPanic(startup)) {
    return {
      kind: "panic",
      panic: startup,
      additionalPanics: rollback.panics,
      startupFailure: null,
      ordinaryCleanupFailure,
      residualRouter,
    };
  }
  const rollbackPanic = rollback.panics[0];
  if (rollbackPanic) {
    return {
      kind: "panic",
      panic: rollbackPanic,
      additionalPanics: rollback.panics.slice(1),
      startupFailure: startup,
      ordinaryCleanupFailure,
      residualRouter,
    };
  }
  if (rollback.failures.length === 0) {
    return { kind: "result", result: Result.err(startup), residualRouter: null };
  }
  return {
    kind: "result",
    result: Result.err(
      new OperationAndCleanupFailed({
        message: `${startup.message}; startup rollback also failed`,
      }),
    ),
    residualRouter,
  };
}

export function adaptDiscordRequestRouterStartOutcomeToHost(
  outcome: DiscordRequestRouterStartOutcome,
  retainResidualRouter: (router: ResidualDiscordRequestRouter) => void,
  recordPanicDiagnostics: (diagnostics: {
    readonly additionalPanicCount: number;
    readonly startupFailure: DiscordRequestRouterStartupFailure | null;
    readonly ordinaryCleanupFailure: ResidualDiscordRequestRouterStopFailed | null;
  }) => void,
): DiscordRequestRouter {
  if (outcome.residualRouter) retainResidualRouter(outcome.residualRouter);
  if (outcome.kind === "panic") {
    recordPanicDiagnostics({
      additionalPanicCount: outcome.additionalPanics.length,
      startupFailure: outcome.startupFailure,
      ordinaryCleanupFailure: outcome.ordinaryCleanupFailure,
    });
    throw outcome.panic;
  }
  return adaptToolResultToHost(outcome.result);
}

function resolveTriggerType(input: {
  replyToBot: boolean | undefined;
  mentionsBot: boolean | undefined;
}): "reply" | "mention" | undefined {
  if (input.replyToBot) return "reply";
  if (input.mentionsBot) return "mention";
  return undefined;
}

function surfaceMessageFromIngress(input: {
  event: EvtAdapterMessageCreatedData;
  raw: NormalizedDiscordRaw | null;
  parentChannelId?: string;
  guildId?: string;
}): SurfaceMessage {
  const normalizedRaw = input.raw;
  const reference = normalizedRaw?.reference ?? normalizedRaw?.replyReference;
  const relay = normalizedRaw?.relay;
  return {
    ref: parseDiscordMsgRefFromAdapterEvent(input.event),
    session: {
      platform: "discord",
      channelId: input.event.channelId,
      ...(input.guildId ? { guildId: input.guildId } : {}),
      ...(input.parentChannelId ? { parentChannelId: input.parentChannelId } : {}),
    },
    userId: input.event.userId,
    ...(input.event.userName ? { userName: input.event.userName } : {}),
    text: input.event.text,
    ts: input.event.ts,
    raw: normalizedRaw
      ? {
          ...(normalizedRaw.content ? { content: normalizedRaw.content } : {}),
          embeds: normalizedRaw.embeds,
          attachments: normalizedRaw.attachments,
          ...(reference ? { reference } : {}),
          ...(normalizedRaw.forwardSnapshot
            ? { messageSnapshots: [{ message: normalizedRaw.forwardSnapshot.raw }] }
            : {}),
          discord: {
            ...(normalizedRaw.isChat === undefined ? {} : { isChat: normalizedRaw.isChat }),
            ...(relay ? { relay } : {}),
          },
        }
      : {},
  };
}

type DebounceBuffer = {
  sessionId: string;
  sessionConfigId: string;
  parentChannelId?: string;
  guildId?: string;
  messages: BufferedMessage[];
  timer: ReturnType<typeof setTimeout> | null;
};

export type StartDiscordRequestRouterInput = {
  adapter: SurfaceAdapter;
  bus: LilacBus;
  blobStore: BlobStore;
  resourceRegistry: ResourceRegistry;
  messageCache?: DiscordMessageCacheAccess;
  requestDelivery: DiscordRequestDeliveryPort;
  deadLetters?: Pick<DiscordEventDeadLetters, "attach">;
  subscriptionId: string;
  customCommands?: CustomCommandManager;
  contextReport?: DiscordContextReportProvider;
  /** Defaults to getCoreConfig(). */
  config?: CoreConfig;
  transcriptStore?: TranscriptStore;
  /** Prevents workflow-resume replies from also being treated as normal prompts. */
  shouldSuppressAdapterEvent?: (input: {
    evt: EvtAdapterMessageCreatedData;
  }) => Promise<{ suppress: boolean; reason?: string }>;
  routerGate?: (input: RouterGateInput) => Promise<RouterGateDecision>;
  logger?: Logger;
  relayOutputs?: DiscordRelayOutputRecorder;
  retryClock?: RetryClock;
};

export function signalDiscordRequestRouterPlatformMismatch(
  platform: SurfaceSelf["platform"],
): never {
  throw new Panic({
    message: `Discord request router requires a Discord adapter (got '${platform}')`,
  });
}

export async function startDiscordRequestRouter(
  params: StartDiscordRequestRouterInput,
): Promise<DiscordRequestRouterStartOutcome> {
  const selfLookup = await adaptRouterSelfLookup(() => params.adapter.getSelf());
  if (selfLookup.isErr()) return finishRouterSubscriptionStartFailure(selfLookup.error, []);
  const self = selfLookup.value;
  const { adapter, bus, subscriptionId, customCommands } = params;
  if (self.platform !== "discord") signalDiscordRequestRouterPlatformMismatch(self.platform);

  const logger =
    params.logger ??
    createLogger({
      module: "discord-request-router",
    });

  let cfg = params.config ?? (await getCoreConfig());
  let coreConfigReloadHadError = false;
  let lastCoreConfigReloadError: string | null = null;

  async function reloadCoreConfigIfNeeded(): Promise<void> {
    if (params.config) return;

    {
      const attempt = await Result.tryPromise({
        try: async () => {
          cfg = await getCoreConfig();

          if (coreConfigReloadHadError) {
            logger.info("core-config reload recovered", {
              path: "core-config.yaml",
            });
          }

          coreConfigReloadHadError = false;
          lastCoreConfigReloadError = null;
        },
        catch: captureError,
      });

      if (attempt.isErr()) {
        const e = attempt.error.cause;
        if (isPanic(e)) throw e;
        const failure = new BusRequestRouterConfigReloadFailed({
          cause: e,
          message: `Core config reload failed: ${e.message}`,
        });
        const logContext = formatBridgeTaggedErrorForLog(failure, {
          path: "core-config.yaml",
        });
        const msg = logContext.errorMessage;
        if (!coreConfigReloadHadError || lastCoreConfigReloadError !== msg) {
          logger.warn("core-config reload failed; using last known config", logContext);
        }

        coreConfigReloadHadError = true;
        lastCoreConfigReloadError = msg;
      }
    }
  }

  const activeBySession = new Map<string, ActiveSessionState>();
  // Relay nonces by the request that consumed them, so that request's output links back to them.
  const relayNoncesByRequestId = new Map<string, Set<string>>();
  // The mode each session was last routed under, so relay admission matches the router.
  const sessionModeBySession = new Map<string, SessionMode>();
  /** Redis can deliver the start of a request again after its end, and can lose the end. */
  function activeRequestIn(sessionId: string): ActiveSessionState | undefined {
    const active = activeBySession.get(sessionId);
    if (!active || active.publishing || mayRun(active.requestId)) return active;
    activeBySession.delete(sessionId);
    return undefined;
  }
  /** Waits for a request that is being published, because that can still fail. */
  async function settledRequestIn(sessionId: string): Promise<ActiveSessionState | undefined> {
    await activeBySession.get(sessionId)?.publishing;
    return activeRequestIn(sessionId);
  }
  function mayRun(requestId: string): boolean {
    return params.requestDelivery.hasUnfinishedRequest(requestId).unwrapOr(true);
  }
  function relayAdmission(input: {
    readonly sessionId: string;
    readonly replyToMessageId?: string;
    readonly replyToBot: boolean;
    readonly steer?: boolean;
  }): DiscordRelayAdmission {
    const active = activeRequestIn(input.sessionId);
    if (!active) return { kind: "starts", queued: false };
    if (input.steer) return { kind: "joins", requestId: active.requestId };
    const joins = relayJoinsActiveRequest({
      mode: sessionModeBySession.get(input.sessionId) ?? getSessionMode(cfg, input.sessionId),
      activeOutputMessageIds: active.activeOutputMessageIds,
      replyToMessageId: input.replyToMessageId,
      replyToBot: input.replyToBot,
    });
    return joins
      ? { kind: "joins", requestId: active.requestId }
      : { kind: "starts", queued: true };
  }
  function rememberRelayRequest(input: {
    sessionId: string;
    messageId: string;
    replyToMessageId: string | undefined;
    replyToBot: boolean;
    relay: DiscordRelayRaw | undefined;
  }) {
    const { sessionId, relay } = input;
    if (!relay) return;
    const admission = relayAdmission({ ...input, steer: relay.mode === "steer" });
    const requestId =
      admission.kind === "joins"
        ? admission.requestId
        : formatDiscordMessageRequestId({ channelId: sessionId, messageId: input.messageId });
    addRelayNonce(requestId, relay);
    // Output the joined request already posted, such as the preview this relay replies to.
    const existing = admission.kind === "joins" ? activeBySession.get(sessionId) : undefined;
    for (const messageId of existing?.activeOutputMessageIds ?? []) {
      params.relayOutputs?.recordRelayOutput({
        channelId: sessionId,
        messageId,
        nonces: [relay.nonce],
      });
    }
  }
  function addRelayNonce(requestId: string, relay: DiscordRelayRaw) {
    const nonces = relayNoncesByRequestId.get(requestId) ?? new Set<string>();
    nonces.add(relay.nonce);
    relayNoncesByRequestId.set(requestId, nonces);
  }
  const activeSessionForRequest = (requestId: string): string | undefined => {
    for (const [sessionId, active] of activeBySession) {
      if (active.requestId === requestId) return sessionId;
    }
    return undefined;
  };
  const publishDependencies = {
    adapter,
    blobStore: params.blobStore,
    resourceRegistry: params.resourceRegistry,
    messageCache: params.messageCache,
    requestDelivery: params.requestDelivery,
    transcriptStore: params.transcriptStore,
    logger,
  };

  const buffers = new Map<string, DebounceBuffer>();
  // A direct trigger takes a batch out of here, so a flush already waiting on the gate does not
  // publish a second request for the same context.
  const flushingBatches = new Set<DebounceBuffer>();
  /** Batches of which the prompt that is being made for a direct trigger can take messages. */
  const joiningBatches = new Set<DebounceBuffer>();
  const debounceFlushes = new Set<Promise<void>>();
  // The event of a batched message is acknowledged before its request exists, so only this list
  // tells that a second copy of the event was handled.
  const batchedMessageIds = new Set<string>();
  const messagesInRouting = new Map<
    string,
    Promise<ResultType<void, BusRequestRouterRoutingError>>
  >();
  const batchRetries = new RetryBudget(params.retryClock, BATCH_RETRY_LIMIT_MS);
  const stopGate = Promise.withResolvers<RouterGateDecision>();
  let stopping = false;
  const unpublishedAtStop = new Set<BufferedMessage>();
  const debounceDefect = Promise.withResolvers<ResultType<void, EventDeliveryDoneError>>();
  const evaluateRouterGate = (input: RouterGateInput): Promise<RouterGateDecision> => {
    return params.routerGate
      ? params.routerGate(input)
      : shouldForwardByGate({ cfg, input, logger });
  };

  async function sendContextCommandReply(input: {
    ingressMessage: SurfaceMessage;
    text: string;
    accentColor?: number;
  }): Promise<void> {
    const sent = await adapter.sendMsg(
      input.ingressMessage.session,
      {
        text: input.text,
        ...(input.accentColor === undefined ? {} : { accentColor: input.accentColor }),
      },
      {
        replyTo: input.ingressMessage.ref,
        silent: true,
        cardKey: JSON.stringify(["context-report", input.ingressMessage.ref.messageId]),
      },
    );
    if (sent.isErr()) {
      logger.warn("context report reply failed", {
        source: "snapshot",
        sessionId: input.ingressMessage.session.channelId,
        ...formatTaggedErrorForLog(sent.error),
      });
    }
  }

  async function reportContextTextCommand(input: {
    cfg: CoreConfig;
    sessionId: string;
    parentChannelId?: string;
    guildId?: string;
    msgRef: MsgRef;
    ingressMessage: SurfaceMessage;
    requestId?: string;
    modelOverride?: string;
    botMentionNames: readonly string[];
  }): Promise<void> {
    const requestId = formatDiscordMessageRequestId({
      channelId: input.sessionId,
      messageId: input.msgRef.messageId,
    });
    const discordUserAliasById = buildDiscordUserAliasById(input.cfg);
    const composed = await composeRecentChannelMessages(adapter, {
      platform: "discord",
      sessionId: input.sessionId,
      botUserId: self.userId,
      botName: input.cfg.surface.discord.botName,
      botMentionNames: input.botMentionNames,
      limit: 8,
      transcriptStore: params.transcriptStore,
      blobStore: params.blobStore,
      resourceRegistry: params.resourceRegistry,
      messageCache: params.messageCache,
      ingressMessages: [input.ingressMessage],
      currentRequestId: input.requestId ?? requestId,
      ...requestFinder(params.requestDelivery, input.sessionId),
      currentMessageIds: [input.msgRef.messageId],
      discordUserAliasById,
      triggerMsgRef: input.msgRef,
    });
    if (composed.isErr()) {
      logDiscordRequestCompositionFailure(logger, requestId, input.sessionId, composed.error);
      await sendContextCommandReply({
        ingressMessage: input.ingressMessage,
        text: "Unable to build the context snapshot.",
      });
      return;
    }
    const composition = composed.value;
    if (!composition) return;

    const cleanup = await deleteRequestBlobHandles(params.blobStore, composition.inputHandles);
    if (cleanup.isErr()) {
      logger.warn("context snapshot input cleanup failed", {
        sessionId: input.sessionId,
        requestId,
        ...formatTaggedErrorForLog(cleanup.error),
      });
    }

    const contextReport = params.contextReport;
    if (!contextReport) {
      await sendContextCommandReply({
        ingressMessage: input.ingressMessage,
        text: "Context reporting is not ready yet.",
      });
      return;
    }
    const report = await contextReport({
      source: "snapshot",
      config: input.cfg,
      sessionId: input.sessionId,
      requestId: input.requestId ?? requestId,
      userId: input.ingressMessage.userId,
      ...(input.parentChannelId ? { parentChannelId: input.parentChannelId } : {}),
      ...(input.guildId ? { guildId: input.guildId } : {}),
      ...(input.modelOverride ? { modelOverride: input.modelOverride } : {}),
      messages: composition.messages,
      corePrimaryLineage: composition.corePrimaryLineage,
    });
    if (report.isErr()) {
      logger.warn("context report failed", {
        source: "snapshot",
        sessionId: input.sessionId,
        ...formatTaggedErrorForLog(report.error),
      });
      await sendContextCommandReply({
        ingressMessage: input.ingressMessage,
        text: "Unable to build the context snapshot.",
      });
      return;
    }
    const presentation = report.value;
    if (!presentation) return;
    await sendContextCommandReply({
      ingressMessage: input.ingressMessage,
      text: presentation.text,
      accentColor: presentation.accentColor,
    });
  }

  async function resolvePreviousMessageText(input: {
    msgRef: MsgRef;
    triggerTs: number;
  }): Promise<string | undefined> {
    return resolvePreviousMessageTextImpl({ adapter, messageCache: params.messageCache, input });
  }

  async function resolveRepliedToMessageText(input: {
    sessionId: string;
    replyToMessageId?: string;
  }): Promise<string | undefined> {
    return resolveRepliedToMessageTextImpl({
      adapter,
      messageCache: params.messageCache,
      transcriptStore: params.transcriptStore,
      input,
    });
  }

  async function resolvePreviousBatchMessageText(
    messages: readonly BufferedMessage[],
  ): Promise<string | undefined> {
    return resolvePreviousBatchMessageTextImpl({
      adapter,
      messageCache: params.messageCache,
      messages,
    });
  }

  async function evaluateAdapterSuppression(
    evt: EvtAdapterMessageCreatedData,
  ): Promise<
    ResultType<{ suppress: boolean; reason?: string }, BusRequestRouterSuppressionFailed>
  > {
    const shouldSuppressAdapterEvent = params.shouldSuppressAdapterEvent;
    if (!shouldSuppressAdapterEvent) return Result.ok({ suppress: false });
    const captured = await Result.tryPromise({
      try: () => shouldSuppressAdapterEvent({ evt }),
      catch: (cause) => ({ restoreCause: () => cause }),
    });
    if (captured.isErr()) {
      const cause = captured.error.restoreCause();
      if (isPanic(cause)) throw cause;
      const error = new BusRequestRouterSuppressionFailed({
        cause,
        message: "Router suppression hook failed",
      });
      logger.error("router suppression hook failed", formatBridgeTaggedErrorForLog(error));
      return Result.err(error);
    }
    return Result.ok(captured.value);
  }

  async function evaluateDirectReplyRouterGate(input: {
    readonly sessionId: string;
    readonly gateInput: RouterGateInput;
  }): Promise<RouterGateDecision> {
    const attempt = await Result.tryPromise({
      try: async () => {
        return await evaluateRouterGate(input.gateInput);
      },
      catch: captureError,
    });

    if (attempt.isErr()) {
      const cause = attempt.error.cause;
      if (isPanic(cause)) throw cause;
      const failure = new BusRequestRouterActiveBatchGateFailed({
        cause,
        message: "Direct-reply router gate failed",
      });
      logger.error(
        "router direct-reply gate failed; forwarding",
        formatBridgeTaggedErrorForLog(failure, {
          sessionId: input.sessionId,
          ...extractAiErrorLogDetails(cause),
        }),
      );
      return { forward: true, reason: "error-fail-open" };
    }
    return attempt.value;
  }

  const startedSubscriptions: RouterDeliverySubscription[] = [];
  const lifecycleStarted = await adaptRouterSubscriptionStart(
    bus.subscribeTopic(
      "evt.request",
      {
        mode: "fanout",
        subscriptionId: `${subscriptionId}:lifecycle`,
        consumerId: consumerId(`${subscriptionId}:lifecycle`),
        batch: { maxWaitMs: 1000 },
      },
      async (msg, ctx) => {
        if (msg.type !== lilacEventTypes.EvtRequestLifecycleChanged) {
          return Result.ok(undefined);
        }

        const requestId = msg.headers?.request_id;
        const sessionId = msg.headers?.session_id;
        const requestClient = msg.headers?.request_client;
        if (!requestId || !sessionId || !requestClient) {
          logger.error("router.message.invalid_headers", {
            topic: "evt.request",
            messageType: msg.type,
            hasRequestId: Boolean(requestId),
            hasSessionId: Boolean(sessionId),
            cursor: ctx.cursor,
            rawHeadersKeys: msg.headers ? Object.keys(msg.headers) : [],
            action: "dead_letter",
          });
          return Result.err(
            new BusRequestRouterMissingHeadersError({
              message:
                "evt.request.lifecycle.changed missing required headers.request_id/session_id/request_client",
            }),
          );
        }

        const activeSessionId = activeSessionForRequest(requestId);
        if (requestClient !== "discord") {
          if (activeSessionId !== undefined) {
            return Result.err(
              new BusRequestRouterLifecycleCorrelationInvalid({
                message: "Request lifecycle platform conflicts with Discord router ownership",
              }),
            );
          }
          return Result.ok(undefined);
        }
        if (activeSessionId !== undefined && activeSessionId !== sessionId) {
          return Result.err(
            new BusRequestRouterLifecycleCorrelationInvalid({
              message: "Request lifecycle session conflicts with Discord router ownership",
            }),
          );
        }

        if (msg.data.state === "running" && mayRun(requestId)) {
          const current = activeBySession.get(sessionId);
          if (current?.requestId !== requestId) {
            activeBySession.set(sessionId, {
              requestId,
              sentAheadMessageIds: new Set(),
              activeOutputMessageIds: new Set(),
            });
          }
        }

        if (
          msg.data.state === "resolved" ||
          msg.data.state === "failed" ||
          msg.data.state === "cancelled"
        ) {
          relayNoncesByRequestId.delete(requestId);
          if (activeBySession.get(sessionId)?.requestId === requestId) {
            activeBySession.delete(sessionId);
          }
        }
        return Result.ok(undefined);
      },
      lifecycleDeliveryPolicy,
    ),
  );
  if (lifecycleStarted.isErr()) {
    return finishRouterSubscriptionStartFailure(lifecycleStarted.error, startedSubscriptions);
  }
  startedSubscriptions.push(lifecycleStarted.value);

  const surfaceStarted = await adaptRouterSubscriptionStart(
    bus.subscribeTopic(
      "evt.surface",
      {
        mode: "fanout",
        subscriptionId: `${subscriptionId}:surface`,
        consumerId: consumerId(`${subscriptionId}:surface`),
        batch: { maxWaitMs: 1000 },
      },
      async (msg, ctx) => {
        if (msg.type !== lilacEventTypes.EvtSurfaceOutputMessageCreated) {
          return Result.ok(undefined);
        }

        const requestId = msg.headers?.request_id;
        const sessionId = msg.headers?.session_id;
        if (!requestId || !sessionId) {
          logger.error("router.message.invalid_headers", {
            topic: "evt.surface",
            messageType: msg.type,
            hasRequestId: Boolean(requestId),
            hasSessionId: Boolean(sessionId),
            cursor: ctx.cursor,
            rawHeadersKeys: msg.headers ? Object.keys(msg.headers) : [],
            action: "dead_letter",
          });
          return Result.err(
            new BusRequestRouterMissingHeadersError({
              message:
                "evt.surface.output.message.created missing required headers.request_id/session_id",
            }),
          );
        }

        const relayNonces = relayNoncesByRequestId.get(requestId);
        const createdRef = msg.data.msgRef;
        if (relayNonces && createdRef?.platform === "discord" && createdRef.messageId) {
          params.relayOutputs?.recordRelayOutput({
            channelId: sessionId,
            messageId: createdRef.messageId,
            nonces: [...relayNonces],
          });
        }

        const cur = activeBySession.get(sessionId);
        if (!cur || cur.requestId !== requestId) {
          return Result.ok(undefined);
        }

        const msgRef = msg.data.msgRef;
        if (
          msgRef?.platform === "discord" &&
          typeof msgRef.messageId === "string" &&
          msgRef.messageId
        ) {
          cur.activeOutputMessageIds.add(msgRef.messageId);
        }

        return Result.ok(undefined);
      },
      surfaceDeliveryPolicy,
    ),
  );
  if (surfaceStarted.isErr()) {
    return finishRouterSubscriptionStartFailure(surfaceStarted.error, startedSubscriptions);
  }
  startedSubscriptions.push(surfaceStarted.value);

  params.deadLetters?.attach(settleUnroutedEvent);
  const adapterStarted = await adaptRouterSubscriptionStart(
    bus.subscribeTopic(
      "evt.adapter",
      {
        mode: "fanout",
        subscriptionId: adapterSubscriptionId(subscriptionId),
        consumerId: consumerId(adapterSubscriptionId(subscriptionId)),
        startFrom: "beginning",
        batch: { maxWaitMs: 1000 },
      },
      async (msg) => {
        if (msg.type === lilacEventTypes.EvtAdapterMessageUpdated) {
          replaceWaitingMessage(msg.data);
        }
        if (msg.type === lilacEventTypes.EvtAdapterMessageDeleted) {
          dropWaitingMessage(msg.data);
        }
        if (msg.type !== lilacEventTypes.EvtAdapterMessageCreated) {
          return Result.ok(undefined);
        }
        if (msg.data.platform !== "discord") {
          return Result.ok(undefined);
        }

        const latencyRequestId = formatDiscordMessageRequestId({
          channelId: msg.data.channelId,
          messageId: msg.data.messageId,
        });
        recordRequestLatencyStage(latencyRequestId, "adapterEventPublishedAt", msg.ts);
        recordRequestLatencyStage(latencyRequestId, "routerReceivedAt");

        if (env.perf.log) {
          const lagMs = Date.now() - msg.ts;
          const shouldWarn = lagMs >= env.perf.lagWarnMs;
          const shouldSample = env.perf.sampleRate > 0 && Math.random() < env.perf.sampleRate;
          if (shouldWarn || shouldSample) {
            if (shouldWarn) {
              logger.warn("perf.bus_lag", {
                stage: "evt.adapter->router",
                lagMs,
                sessionId: msg.data.channelId,
                messageId: msg.data.messageId,
                userId: msg.data.userId,
              });
            } else {
              logger.info("perf.bus_lag", {
                stage: "evt.adapter->router",
                lagMs,
                sessionId: msg.data.channelId,
                messageId: msg.data.messageId,
                userId: msg.data.userId,
              });
            }
          }
        }

        const routed = await captureMessageRouting(msg.data, () => routeMessage(msg.data));
        if (routed.isErr()) return Result.err(await reportPermanentFailure(msg.data, routed.error));
        return routed;
      },
      adapterDeliveryPolicy,
    ),
  );
  if (adapterStarted.isErr()) {
    return finishRouterSubscriptionStartFailure(adapterStarted.error, startedSubscriptions);
  }
  startedSubscriptions.unshift(adapterStarted.value);

  async function describeMessage(event: EvtAdapterMessageCreatedData) {
    const sessionId = event.channelId;
    const msgRef = parseDiscordMsgRefFromAdapterEvent(event);
    const normalizedRaw = normalizeDiscordRaw(event.raw);

    const flags = getDiscordFlags(event.raw);
    const isDm = flags.isDMBased === true;
    const parentChannelId = flags.parentChannelId;
    const ingressMessage = surfaceMessageFromIngress({
      event: event,
      raw: normalizedRaw,
      parentChannelId,
      guildId: flags.guildId,
    });
    const botMentionNames = resolveBotMentionNames({
      cfg,
      botUserId: flags.botUserId ?? (await adapter.getSelf()).userId,
    });
    const requestModelOverride = parseLeadingModelOverride({
      text: event.text,
      botNames: botMentionNames,
    });
    const continueCount = parseLeadingContinueDirective({
      text: event.text,
      botNames: botMentionNames,
    });
    const configuredSessionModelOverride = resolveSessionModelOverride(
      cfg,
      sessionId,
      parentChannelId,
      flags.guildId,
    );
    const modelOverride =
      requestModelOverride ?? flags.sessionModelOverride ?? configuredSessionModelOverride;
    const sessionConfigId = isDm
      ? sessionId
      : resolveSessionConfigId({
          cfg,
          sessionId,
          parentChannelId,
          guildId: flags.guildId,
        });

    const mode: SessionMode = isDm
      ? "active"
      : getSessionMode(cfg, sessionId, parentChannelId, flags.guildId);
    return {
      sessionId,
      msgRef,
      normalizedRaw,
      flags,
      isDm,
      parentChannelId,
      ingressMessage,
      botMentionNames,
      requestModelOverride,
      continueCount,
      modelOverride,
      sessionConfigId,
      mode,
    };
  }

  function captureMessageRouting(
    { messageId }: EvtAdapterMessageCreatedData,
    route: () => Promise<ResultType<void, BusRequestRouterRoutingError> | undefined>,
  ): Promise<ResultType<void, BusRequestRouterRoutingError>> {
    // A lease can expire during composition. A provisional session claim does not own the message yet.
    const pending = messagesInRouting.get(messageId);
    if (pending) return pending;
    const routing = captureRouterRouting(
      async () => (await route()) ?? Result.ok(undefined),
    ).finally(() => messagesInRouting.delete(messageId));
    messagesInRouting.set(messageId, routing);
    return routing;
  }

  /** The bus delivers the event no more. An error keeps it for another try. */
  async function settleUnroutedEvent(
    cursor: string,
  ): Promise<ResultType<void, BusRequestRouterRoutingError>> {
    const fetched = await bus.fetchTopic("evt.adapter", {
      offset: { type: "cursor", cursor: cursorBefore(cursor) },
      limit: 1,
    });
    if (fetched.isErr()) {
      const { error } = fetched;
      if (EventFetchContractInvalid.is(error)) return Result.ok(undefined);
      return Result.err(
        new BusRequestRouterRoutingError({
          cause: error,
          retryable: true,
          message: error.message,
        }),
      );
    }
    const entry = fetched.value.messages[0];
    if (entry?.cursor !== cursor) {
      logger.error("a message that was not routed is gone from the stream", { cursor });
      return Result.ok(undefined);
    }
    const { msg } = entry;
    if (msg.type !== lilacEventTypes.EvtAdapterMessageCreated || msg.data.platform !== "discord")
      return Result.ok(undefined);

    const event = msg.data;
    const routed = await captureMessageRouting(event, () => routeMessage(event));
    return routed.match({
      ok: async () => Result.ok(undefined),
      err: (error) => settleWithoutRoute(event, error),
    });
  }

  async function settleWithoutRoute(
    event: EvtAdapterMessageCreatedData,
    error: BusRequestRouterRoutingError,
  ): Promise<ResultType<void, BusRequestRouterRoutingError>> {
    const isCommand =
      isDiscordContextTextCommand(event.text) || customCommands?.peekTextName(event.text);
    const settled = isCommand
      ? Result.err(error)
      : await captureMessageRouting(event, () => publishFromEvent(event));
    return settled.match<Promise<ResultType<void, BusRequestRouterRoutingError>>>({
      ok: async () => Result.ok(undefined),
      err: async (failure) => {
        if (failure.retryable) return Result.err(failure);
        await sendUnansweredNotice(parseDiscordMsgRefFromAdapterEvent(event));
        return Result.ok(undefined);
      },
    });
  }

  /** The error of a failure that its user could not be told about comes back as one to try again. */
  async function reportPermanentFailure(
    event: EvtAdapterMessageCreatedData,
    error: BusRequestRouterRoutingError,
  ): Promise<BusRequestRouterRoutingError> {
    if (error.retryable) return error;
    if (await sendUnansweredNotice(parseDiscordMsgRefFromAdapterEvent(event))) return error;
    return new BusRequestRouterRoutingError({
      cause: error,
      retryable: true,
      message: error.message,
    });
  }

  /** Needs nothing of Discord. The prompt has no other message of the channel. */
  async function publishFromEvent(
    event: EvtAdapterMessageCreatedData,
  ): Promise<ResultType<void, BusRequestRouterRoutingError> | undefined> {
    const known = params.requestDelivery.findMessage(event);
    if (known.isErr()) return Result.err(messageLookupRoutingError(known.error));
    if (known.value) return;
    const suppression = await evaluateAdapterSuppression(event);
    if (suppression.isErr()) return Result.err(suppressionRoutingError(suppression.error));
    if (suppression.value.suppress) return;

    const message = await describeMessage(event);
    const { sessionId, msgRef, flags, mode, botMentionNames } = message;
    if (mode === "mention" && !flags.mentionsBot && !flags.replyToBot) return;
    if (isExpired(event)) return expireMessage(msgRef);

    const request = {
      contextNotice: MISSING_CONTEXT_NOTICE,
      sessionId,
      sessionConfigId: message.sessionConfigId,
      parentChannelId: message.parentChannelId,
      msgRef,
      ingressMessage: message.ingressMessage,
      sessionMode: mode,
      modelOverride: message.modelOverride,
    } as const;
    const transformUserText = stripRoutingDirectives(event.text, botMentionNames);
    const active = activeRequestIn(sessionId);
    if (active) {
      const published = await publishBehindActiveRequest(active.requestId, {
        ...request,
        transformUserText,
      });
      return published.map(() => undefined);
    }
    const requestId = formatDiscordMessageRequestId(event);
    const published = await publishAndClaimSession(sessionId, requestId, () =>
      publishSingleMessage({
        ...request,
        cfg,
        queue: "prompt",
        requestId,
        transformUserText,
      }),
    );
    return published.map(() => undefined);
  }

  async function routeMessage(
    event: EvtAdapterMessageCreatedData,
  ): Promise<ResultType<void, BusRequestRouterRoutingError> | undefined> {
    const latencyRequestId = formatDiscordMessageRequestId({
      channelId: event.channelId,
      messageId: event.messageId,
    });
    if (batchedMessageIds.has(event.messageId)) return;
    const known = params.requestDelivery.findMessage(event);
    if (known.isErr()) return Result.err(messageLookupRoutingError(known.error));
    if (known.value) return;

    const evaluated = await evaluateAdapterSuppression(event);
    if (evaluated.isErr()) return Result.err(suppressionRoutingError(evaluated.error));
    const suppression = evaluated.value;
    if (suppression.suppress) {
      logger.info("router suppressed adapter message", {
        sessionId: event.channelId,
        messageId: event.messageId,
        userId: event.userId,
        reason: suppression.reason,
      });
      return;
    }

    // mtime cached in getCoreConfig. If reload fails, keep using the last known good config.
    await reloadCoreConfigIfNeeded();

    const {
      sessionId,
      msgRef,
      normalizedRaw,
      flags,
      isDm,
      parentChannelId,
      ingressMessage,
      botMentionNames,
      requestModelOverride,
      continueCount,
      modelOverride,
      sessionConfigId,
      mode,
    } = await describeMessage(event);
    if (isExpired(event)) {
      const addressed =
        mode === "active" ||
        flags.mentionsBot ||
        flags.replyToBot ||
        isDiscordContextTextCommand(event.text) ||
        customCommands?.peekTextName(event.text);
      if (!addressed) return;
      return expireMessage(msgRef);
    }
    sessionModeBySession.set(sessionId, mode);
    rememberRelayRequest({
      sessionId,
      messageId: msgRef.messageId,
      replyToMessageId: flags.replyToMessageId,
      replyToBot: flags.replyToBot === true,
      relay: normalizedRaw?.relay,
    });
    const gateEnabled = resolveSessionGateEnabled(cfg, sessionId, parentChannelId, flags.guildId);

    const active = activeRequestIn(sessionId);
    if (active?.requestId === latencyRequestId) return;

    const logRouteDecision = (input: {
      decision: "forward" | "skip" | "queue_followup" | "queue_prompt" | "steer" | "interrupt";
      reason: string;
    }) => {
      logger.info("router.route.decision", {
        sessionId,
        messageId: msgRef.messageId,
        userId: event.userId,
        mode,
        gateEnabled,
        decision: input.decision,
        reason: input.reason,
        activeRequestId: active?.requestId,
        sessionConfigId,
        modelOverride,
        requestModelOverride,
        continueCount,
      });
    };

    logger.debug("adapter.message.created", {
      sessionId,
      messageId: msgRef.messageId,
      userId: event.userId,
      mode,
      isDm,
      mentionsBot: flags.mentionsBot === true,
      replyToBot: flags.replyToBot === true,
      activeRequestId: active?.requestId,
      sessionConfigId,
      modelOverride,
      requestModelOverride,
      continueCount,
      textPreview:
        typeof event.text === "string" && event.text.trim().length > 0
          ? previewText(event.text)
          : undefined,
    });

    // A relay sent with mode steer always steers the session's running request, even
    // before it posts output or right after a steer cleared its output ids.
    if (active && normalizedRaw?.relay?.mode === "steer") {
      logRouteDecision({ decision: "steer", reason: "relay_steer" });
      const steered = await steerRelayIntoActiveRequest({
        active,
        sessionId,
        sessionConfigId,
        parentChannelId,
        msgRef,
        ingressMessage,
        sessionMode: mode,
        modelOverride,
      });
      return steered.map(() => undefined);
    }

    if (isDiscordContextTextCommand(event.text)) {
      if (active) {
        const published = await publishSingleMessage({
          cfg,
          requestId: active.requestId,
          sessionId,
          sessionConfigId,
          parentChannelId,
          queue: "followUp",
          msgRef,
          ingressMessage,
          sessionMode: mode,
          modelOverride,
        });
        if (published.isErr()) return Result.err(published.error);
      }

      await reportContextTextCommand({
        cfg,
        sessionId,
        parentChannelId,
        guildId: flags.guildId,
        msgRef,
        ingressMessage,
        ...(active ? { requestId: active.requestId } : {}),
        modelOverride,
        botMentionNames,
      });
      logRouteDecision(
        active
          ? { decision: "queue_followup", reason: "context_snapshot" }
          : { decision: "skip", reason: "context_snapshot_no_active_run" },
      );
      return;
    }

    const customName = customCommands?.peekTextName(event.text) ?? null;
    if (customName) {
      const requestId = formatDiscordMessageRequestId({
        channelId: sessionId,
        messageId: msgRef.messageId,
      });
      const failedCustomCommand = (error: string) => ({
        customCommand: {
          name: customName,
          args: [],
          text: event.text,
          source: "text" as const,
          error,
        },
      });
      const unknownCustomCommand = failedCustomCommand(`Unknown custom command '${customName}'.`);
      const raw = (() => {
        const parsed = customCommands?.get(customName)
          ? customCommands.parseText(event.text)
          : undefined;
        if (!parsed) return unknownCustomCommand;
        if (parsed.isErr()) {
          return failedCustomCommand(parsed.error.message);
        }
        const value = parsed.value;
        if (!value) return unknownCustomCommand;
        return {
          customCommand: {
            name: value.command.def.name,
            args: value.args,
            ...(value.prompt ? { prompt: value.prompt } : {}),
            text: value.text,
            source: value.source,
          },
        };
      })();

      const published = await publishSingleMessage({
        cfg,
        queue: "prompt",
        requestId,
        sessionId,
        sessionConfigId,
        parentChannelId,
        msgRef,
        ingressMessage,
        sessionMode: mode,
        modelOverride,
        raw,
      });
      if (published.isErr()) return Result.err(published.error);

      logRouteDecision({
        decision: "forward",
        reason: `custom_command:${customName}`,
      });
      return;
    }

    if (
      !isDm &&
      gateEnabled &&
      shouldRunDirectReplyMentionGate({
        replyToBot: flags.replyToBot === true,
        mentionsBot: flags.mentionsBot === true,
        text: event.text,
        botNames: botMentionNames,
      })
    ) {
      const [previousMessageText, repliedToMessageText] = await Promise.all([
        resolvePreviousMessageText({ msgRef, triggerTs: event.ts }),
        resolveRepliedToMessageText({
          sessionId,
          replyToMessageId: flags.replyToMessageId,
        }),
      ]);

      const decision = await evaluateDirectReplyRouterGate({
        sessionId,
        gateInput: {
          sessionId,
          botName: cfg.surface.discord.botName,
          messages: [
            {
              msgRef,
              userId: event.userId,
              text: event.text,
              ts: event.ts,
              mentionsBot: flags.mentionsBot === true,
              replyToBot: flags.replyToBot === true,
            },
          ],
          context: {
            mode: "direct-reply-mention-disambiguation",
            triggerMessageText: normalizeGateText(event.text),
            previousMessageText,
            repliedToMessageText,
          },
        },
      });

      if (!decision.forward) {
        logRouteDecision({
          decision: "skip",
          reason: `direct_reply_gate:${decision.reason ?? "skip"}`,
        });
        return;
      }

      logRouteDecision({
        decision: "forward",
        reason: `direct_reply_gate:${decision.reason ?? "forward"}`,
      });
    }

    if (mode === "active") {
      const published = await handleActiveChannelMode({
        cfg,
        sessionId,
        msgRef,
        ingressMessage,
        event: event,
        userId: event.userId,
        userText: event.text,
        messageTs: event.ts,
        mentionsBot: flags.mentionsBot === true,
        replyToBot: flags.replyToBot === true,
        replyToMessageId: flags.replyToMessageId,
        botUserId: flags.botUserId,
        parentChannelId,
        guildId: flags.guildId,
        isDm,
        active,
        sessionMode: mode,
        sessionConfigId,
        modelOverride,
        requestModelOverride,
        continueCount,
        botMentionNames,
      });
      return published?.map(() => undefined);
    }

    return handleMentionMode({
      cfg,
      sessionId,
      msgRef,
      ingressMessage,
      userText: event.text,
      mentionsBot: flags.mentionsBot,
      replyToBot: flags.replyToBot,
      replyToMessageId: flags.replyToMessageId,
      active,
      parentChannelId,
      sessionMode: mode,
      sessionConfigId,
      modelOverride,
      requestModelOverride,
      continueCount,
      botMentionNames,
    });
  }

  function isExpired({ ts }: { ts: number }): boolean {
    return Date.now() - ts >= INTERACTIVE_MESSAGE_LIMIT_MS;
  }

  async function expireMessage(
    msgRef: MsgRef,
  ): Promise<ResultType<void, BusRequestRouterRoutingError>> {
    if (!(await sendUnansweredNotice(msgRef, EXPIRED_NOTICE))) {
      return Result.err(
        new BusRequestRouterRoutingError({
          cause: null,
          retryable: true,
          message: "Could not report an expired Discord message",
        }),
      );
    }
    return params.requestDelivery.withdrawMessage(msgRef).mapError(messageLookupRoutingError);
  }

  /** Resolves to true when the user was asked to send the message again. */
  async function sendUnansweredNotice(msgRef: MsgRef, text = UNANSWERED_NOTICE): Promise<boolean> {
    const sent = await adapter.sendMsg(
      { platform: "discord", channelId: msgRef.channelId },
      { text, style: "plain" },
      { replyTo: msgRef, cardKey: JSON.stringify(["unanswered", msgRef.messageId]) },
    );
    if (sent.isErr()) {
      logger.warn(
        "failed to report an unanswered message",
        formatBridgeTaggedErrorForLog(sent.error, {
          sessionId: msgRef.channelId,
          messageId: msgRef.messageId,
        }),
      );
      return false;
    }
    return true;
  }

  function messageDeliveryId(sessionId: string, messageId: string): string {
    return deriveRequestDeliveryId("discord-message", sessionId, messageId);
  }

  function rememberBatchedMessage(messageId: string): void {
    batchedMessageIds.add(messageId);
    if (batchedMessageIds.size <= BATCHED_MESSAGE_LIMIT) return;
    const [oldest] = batchedMessageIds;
    if (oldest) batchedMessageIds.delete(oldest);
  }

  function waitingBatches(): DebounceBuffer[] {
    return [...flushingBatches, ...joiningBatches, ...buffers.values()];
  }

  /** A batch that is on its way to its request goes on with the new text only when it is composed again. */
  function replaceWaitingMessage(event: EvtAdapterMessageCreatedData): void {
    const batch = waitingBatchOf(event);
    const message = batch?.messages.find(({ msgRef }) => msgRef.messageId === event.messageId);
    if (!batch || !message) return;
    message.text = event.text;
    message.event = { ...event, ts: message.ts };
    message.ingressMessage = surfaceMessageFromIngress({
      event: message.event,
      raw: normalizeDiscordRaw(event.raw),
      parentChannelId: batch.parentChannelId,
      guildId: batch.guildId,
    });
  }

  function dropWaitingMessage(message: DiscordMessageKey): boolean {
    const batch = waitingBatchOf(message);
    if (!batch) return false;
    batch.messages = batch.messages.filter(({ msgRef }) => msgRef.messageId !== message.messageId);
    if (batch.messages.length > 0) return true;
    flushingBatches.delete(batch);
    joiningBatches.delete(batch);
    if (buffers.get(batch.sessionId) === batch) clearDebounceBuffer(batch.sessionId);
    return true;
  }

  function waitingBatchOf({ channelId, messageId }: DiscordMessageKey): DebounceBuffer | undefined {
    return waitingBatches().find(
      ({ sessionId, messages }) =>
        sessionId === channelId && messages.some(({ msgRef }) => msgRef.messageId === messageId),
    );
  }

  function cancelMessage(
    message: DiscordMessageKey,
  ): ResultType<DiscordCancelTarget, DiscordRequestDeliveryFailed> {
    const { channelId, messageId } = message;
    const active = activeRequestIn(channelId);
    if (active?.activeOutputMessageIds.has(messageId))
      return Result.ok({ kind: "request", requestId: active.requestId });
    const found = params.requestDelivery.findMessage(message);
    return found.andThen((known): ResultType<DiscordCancelTarget, DiscordRequestDeliveryFailed> => {
      if (known?.kind === "request" && !known.hasEnded)
        return Result.ok({ kind: "request", requestId: known.requestId });
      if (known?.kind === "request") return requestThatTook(known.requestId);
      return params.requestDelivery.withdrawMessage(message).map(() => {
        const isWaiting = dropWaitingMessage(message) || messagesInRouting.has(messageId);
        return { kind: isWaiting ? "withdrawn" : "none" } as const;
      });
    });
  }

  /** The run that has taken the ended request in. Others can still wait under the same ID. */
  function requestThatTook(
    endedRequestId: string,
  ): ResultType<DiscordCancelTarget, DiscordRequestDeliveryFailed> {
    const parsed = parseRequestId(endedRequestId);
    const requestId = parsed?.kind === "queued" ? parsed.requestId : endedRequestId;
    return params.requestDelivery
      .hasUnfinishedRequest(requestId)
      .map((isOpen) => (isOpen ? { kind: "request", requestId } : { kind: "none" }));
  }

  /** A publication that fails can still have stored its request, and its messages wait again. */
  function dropMessagesWithRequest(
    batch: DebounceBuffer,
  ): ResultType<void, BusRequestRouterRoutingError> {
    const unanswered: BufferedMessage[] = [];
    for (const message of batch.messages) {
      const known = params.requestDelivery.findMessage(message.msgRef);
      if (known.isErr()) return Result.err(messageLookupRoutingError(known.error));
      if (!known.value) unanswered.push(message);
    }
    batch.messages = unanswered;
    return Result.ok(undefined);
  }

  async function expireWaitingMessages(batch: DebounceBuffer): Promise<void> {
    const expired = batch.messages.filter(isExpired);
    // An expired input can no longer join a prompt. Shutdown still owes its event to
    // the next router until the notice and withdrawal have both succeeded.
    for (const message of expired) unpublishedAtStop.add(message);
    batch.messages = batch.messages.filter((message) => !expired.includes(message));
    for (const message of expired) {
      if (!unpublishedAtStop.has(message)) return;
      const reported = await retryTemporary(
        batchRetries.fork(),
        () => expireMessage(message.msgRef),
        (error) => (error.retryable ? 0 : null),
      );
      await reported.match({
        ok: async () => {
          unpublishedAtStop.delete(message);
        },
        err: async (error) => {
          if (!stopping) await giveUpWaiting([message], error);
        },
      });
    }
  }

  /** The messages that the prompt does not contain keep waiting. */
  async function publishInsteadOfWaiting(
    sessionId: string,
    requestId: string,
    publish: (
      waitingMessageIds: readonly string[],
    ) => Promise<ResultType<DiscordRequestPublication, BusRequestRouterRoutingError>>,
  ): Promise<ResultType<DiscordRequestPublication, BusRequestRouterRoutingError>> {
    const waiting = [...flushingBatches, ...buffers.values()].filter(
      (batch) => batch.sessionId === sessionId,
    );
    for (const batch of waiting) {
      const checked = dropMessagesWithRequest(batch);
      if (checked.isErr()) return Result.err(checked.error);
    }
    for (const batch of waiting) {
      flushingBatches.delete(batch);
      joiningBatches.add(batch);
    }
    clearDebounceBuffer(sessionId);
    const publishWithWaitingMessages = async () => {
      for (const batch of waiting) {
        if (batch.messages.some(isExpired)) await expireWaitingMessages(batch);
      }
      return publish(
        waiting.flatMap(({ messages }) => messages.map(({ msgRef }) => msgRef.messageId)),
      );
    };

    let contained: ReadonlySet<string> = new Set();
    const keepWaiting = (): void => {
      for (const batch of waiting) {
        // A stop has left its messages to the next router, or a user has deleted all of them.
        if (!joiningBatches.delete(batch)) continue;
        for (const message of batch.messages) {
          if (contained.has(message.msgRef.messageId)) continue;
          bufferActiveChannelMessage({ ...batch, cfg, message });
        }
      }
    };
    return publishAndClaimSession(sessionId, requestId, publishWithWaitingMessages)
      .then((published) =>
        published.map((publication) => {
          if (!publication.alreadyHandled) contained = new Set(publication.messageIds);
          return publication;
        }),
      )
      .finally(keepWaiting);
  }

  function clearDebounceBuffer(sessionId: string) {
    const b = buffers.get(sessionId);
    if (!b) return;
    buffers.delete(sessionId);
    if (b.timer) {
      clearTimeout(b.timer);
      b.timer = null;
    }
  }

  async function resubmitMissedInput(
    input: DiscordMissedInput,
  ): Promise<DiscordMissedInputOutcome> {
    if (stopping) return "deferred";
    await reloadCoreConfigIfNeeded();
    const published = await retryTemporary(
      batchRetries.fork(),
      () => publishMissedInput(input),
      (error) => (error.retryable && input.isWaiting() ? 0 : null),
    );
    const isPublished = published.match({ ok: () => true, err: () => false });
    if (isPublished || !input.isWaiting()) return "settled";
    if (stopping) return "deferred";
    return (await sendUnansweredNotice(input.messageRef)) ? "settled" : "deferred";
  }

  async function resubmitMissedScheduledRun(
    input: DiscordMissedScheduledRun,
  ): Promise<DiscordMissedInputOutcome> {
    if (stopping) return "deferred";
    await reloadCoreConfigIfNeeded();
    const { sessionId, origins, promptText, requestDeliveryId, endedRequestId } = input;
    const isFinal = (error: Error): boolean =>
      BusRequestRouterRoutingError.is(error) && !error.retryable;
    const drop = (reason: string): DiscordMissedInputOutcome => {
      logger.error("dropping a scheduled run that missed its request", {
        sessionId,
        requestDeliveryId,
        reason,
      });
      return "settled";
    };
    const delivered = await retryTemporary(
      batchRetries.fork(),
      () =>
        publishJobWake(
          {
            wakeId: deriveRequestDeliveryId("discord-missed-input", requestDeliveryId),
            sessionId,
            origins,
            promptText,
            isScheduled: true,
            scheduledWake: input.scheduledWake,
          },
          { requestDeliveryId, endedRequestId },
        ),
      (error) => (!isFinal(error) && input.isWaiting() ? 0 : null),
    );
    return delivered.match<DiscordMissedInputOutcome>({
      ok: (outcome) =>
        outcome === "accepted" ? "settled" : drop("The conversation cannot take the run"),
      err: (error) => {
        if (!input.isWaiting()) return "settled";
        return isFinal(error) ? drop(error.message) : "deferred";
      },
    });
  }

  async function publishMissedInput(
    input: DiscordMissedInput,
  ): Promise<ResultType<void, BusRequestRouterRoutingError>> {
    const { messageRef: msgRef, endedRequestId } = input;
    const sessionId = msgRef.channelId;
    const read = await adapter.readMsg(msgRef);
    if (read.isErr()) return Result.err(requestPublishRoutingError(read.error));
    const message = read.value;
    if (message?.session.platform !== "discord" || isDiscordContextTextCommand(message.text)) {
      return publishAbsorbedInput(input);
    }

    const { parentChannelId, guildId } = message.session;
    const botNames = resolveBotMentionNames({ cfg, botUserId: self.userId });
    const requestModelOverride = parseLeadingModelOverride({ text: message.text, botNames });
    const target = {
      cfg,
      requestDeliveryId: deriveRequestDeliveryId("discord-missed-input", input.requestDeliveryId),
      takesOver: {
        requestDeliveryId: input.requestDeliveryId,
        outcome: { kind: "abandoned", code: "target-ended" },
      },
      sessionId,
      sessionConfigId:
        guildId === undefined
          ? sessionId
          : resolveSessionConfigId({ cfg, sessionId, parentChannelId, guildId }),
      parentChannelId,
      sessionMode:
        guildId === undefined
          ? ("active" as const)
          : getSessionMode(cfg, sessionId, parentChannelId, guildId),
      modelOverride: requestModelOverride ?? input.modelOverride,
    } as const;
    const transformUserText = stripRoutingDirectives(message.text, botNames);

    const active = await settledRequestIn(sessionId);
    // The router can still hold a request that has ended, because it reads of the end later.
    const isOpen =
      active !== undefined &&
      (active.requestId !== endedRequestId || active.sentAheadMessageIds.has(msgRef.messageId));
    const openRequestId = isOpen ? active.requestId : input.openRequestId;
    if (isOpen && active.promptMessageIds?.includes(msgRef.messageId)) {
      return publishAbsorbedInput({ ...input, openRequestId });
    }
    const joinsOpenRequest = openRequestId !== undefined && !requestModelOverride;
    const requestId = joinsOpenRequest
      ? openRequestId
      : formatDiscordMessageRequestId({ channelId: sessionId, messageId: msgRef.messageId });
    const { relay, replyReference } = normalizeDiscordRaw(message.raw) ?? {};
    if (relay) addRelayNonce(requestId, relay);
    const publishAsPrompt = () =>
      publishMissedInputAsPrompt(input, message, replyReference, {
        ...target,
        requestId,
        endedRequestId,
        ingressMessages: [message],
        waitingMessageIds: input.absorbedMessageRefs?.map(({ messageId }) => messageId),
        transformTriggerUserText: transformUserText,
        transformUserTextForMessageId: msgRef.messageId,
      });
    const publish = (): ReturnType<typeof publishAsPrompt> => {
      if (!openRequestId) return publishAndClaimSession(sessionId, requestId, publishAsPrompt);
      if (!joinsOpenRequest) return publishAsPrompt();
      return publishSingleMessage({
        ...target,
        requestId,
        queue: "followUp",
        msgRef,
        ingressMessage: message,
        transformUserText,
      });
    };
    const published = await publish();
    const publication = published.unwrapOr(null);
    if (!publication || publication.alreadyHandled) return published.map(() => undefined);
    active?.sentAheadMessageIds.delete(msgRef.messageId);

    for (const absorbed of input.absorbedMessageRefs ?? []) {
      if (publication.messageIds.includes(absorbed.messageId)) continue;
      const joined = await publishSingleMessage({
        ...target,
        takesOver: undefined,
        requestDeliveryId: deriveRequestDeliveryId(
          "discord-missed-input",
          input.requestDeliveryId,
          absorbed.messageId,
        ),
        requestId,
        queue: "followUp",
        msgRef: absorbed,
      });
      if (joined.isErr()) await sendUnansweredNotice(absorbed);
    }
    return Result.ok(undefined);
  }

  /** The input itself needs no request, but the messages that it took along can still need one. */
  async function publishAbsorbedInput(
    input: DiscordMissedInput,
  ): Promise<ResultType<void, BusRequestRouterRoutingError>> {
    const [messageRef, ...absorbedMessageRefs] = input.absorbedMessageRefs ?? [];
    if (!messageRef) return Result.ok(undefined);
    return publishMissedInput({ ...input, messageRef, absorbedMessageRefs, queue: "followUp" });
  }

  async function publishMissedInputAsPrompt(
    input: DiscordMissedInput,
    message: SurfaceMessage,
    reply: NormalizedDiscordRaw["replyReference"],
    request: Omit<Parameters<typeof publishComposedRequest>[0], "msgRef" | "queue" | "triggerType">,
  ) {
    const triggerType = resolveTriggerType({
      replyToBot: await isReplyToBot(message.ref, reply),
      mentionsBot: input.queue === "steer" || input.queue === "interrupt",
    });
    if (request.sessionMode === "active") {
      return publishActiveChannelPrompt({
        ...request,
        triggerMsgRef: message.ref,
        triggerType,
        botMentionNames: resolveBotMentionNames({ cfg, botUserId: self.userId }),
      });
    }
    return publishComposedRequest({
      ...request,
      queue: "prompt",
      triggerType: triggerType ?? "mention",
      msgRef: message.ref,
    });
  }

  async function isReplyToBot(
    msgRef: MsgRef,
    reply: NormalizedDiscordRaw["replyReference"],
  ): Promise<boolean> {
    if (!reply) return false;
    const target = await adapter.readMsg({
      platform: "discord",
      channelId: reply.channelId ?? msgRef.channelId,
      messageId: reply.messageId,
    });
    return target.unwrapOr(null)?.userId === self.userId;
  }

  async function findWakeOrigin(
    sessionId: string,
    origins: readonly DiscordWakeOrigin[],
  ): Promise<ResultType<SurfaceMessage | null, SurfaceOperationError>> {
    let failure: SurfaceOperationError | undefined;
    for (const { messageId } of origins) {
      if (!messageId) continue;
      const read = await adapter.readMsg({ platform: "discord", channelId: sessionId, messageId });
      const message = read.match({
        ok: (value) => value,
        err: (error) => {
          failure = error;
          return null;
        },
      });
      if (message) return Result.ok(message);
    }
    return failure ? Result.err(failure) : Result.ok(null);
  }

  async function findDiscordSession(
    sessionId: string,
  ): Promise<ResultType<SessionRef | null, SurfaceOperationError>> {
    const sessions = await adapter.listSessions({ limit: Number.MAX_SAFE_INTEGER });
    return sessions.map((all) => all.find(({ ref }) => ref.channelId === sessionId)?.ref ?? null);
  }

  async function steerScheduledRun(
    active: ActiveSessionState,
    request: PublishBusRequestInput,
  ): Promise<ResultType<"accepted", BusRequestRouterRoutingError>> {
    const { requestId, sessionId, originMessage } = request;
    return captureRouterRouting(() =>
      Result.gen(async function* () {
        const published = yield* Result.await(publishBusRequest(request));
        // After a restart, an earlier request can have the run already, and this one keeps its place.
        if (published === "already-handled") return Result.ok("accepted" as const);
        await publishSurfaceOutputReanchor({
          bus,
          requestId,
          sessionId,
          inheritReplyTo: !originMessage,
          replyTo: originMessage?.ref,
          mode: "steer",
        });
        active.activeOutputMessageIds.clear();
        return Result.ok("accepted" as const);
      }),
    );
  }

  /**
   * The run's history is the session's latest transcript, and its request ID binds it to the job's
   * origin message, so the run keeps that person's authority and any reply it chooses to send
   * threads under that message. When no message is left, it runs for the owner of the first job and
   * answers no message.
   */
  async function publishJobWake(
    input: DiscordJobWakeInput,
    missed?: Pick<DiscordMissedInput, "requestDeliveryId" | "endedRequestId">,
  ): Promise<ResultType<JobWakeDelivery, Error>> {
    const unavailable = (error: Error): ResultType<JobWakeDelivery, Error> =>
      input.isScheduled ? Result.err(error) : Result.ok("unavailable");
    const found = await findWakeOrigin(input.sessionId, input.origins);
    if (found.isErr()) return unavailable(wakeLookupRoutingError(found.error));
    const origin = found.value;
    const originMessageId = origin?.ref.messageId;
    const userId = origin?.userId ?? input.origins.find((owner) => owner.userId)?.userId;
    const listed = origin ? Result.ok(origin.session) : await findDiscordSession(input.sessionId);
    if (listed.isErr()) return unavailable(wakeLookupRoutingError(listed.error));
    const session = listed.value;
    if (!userId || session?.platform !== "discord") return Result.ok("unavailable");
    const { parentChannelId, guildId } = session;

    const isDm = guildId === undefined;
    const target = {
      requestDeliveryId: input.wakeId,
      takesOver: missed && {
        requestDeliveryId: missed.requestDeliveryId,
        outcome: { kind: "abandoned" as const, code: "target-ended" },
      },
      sessionId: input.sessionId,
      sessionConfigId: isDm
        ? input.sessionId
        : resolveSessionConfigId({ cfg, sessionId: input.sessionId, parentChannelId, guildId }),
      parentChannelId,
      triggerType: "reply",
      sessionMode: isDm ? "active" : getSessionMode(cfg, input.sessionId, parentChannelId, guildId),
      originMessage: origin,
    } as const;
    const wakeRaw = {
      ...(input.scheduledWake ? { scheduledWake: input.scheduledWake } : {}),
      triggerType: "reply",
      jobWake: true,
      participantUserIds: [userId],
      ...(origin ? {} : { authenticatedActor: { platform: "discord", userId } }),
    };
    const active = input.isScheduled ? await settledRequestIn(input.sessionId) : undefined;
    // The router can still hold a request that has ended, because it reads of the end later.
    if (active && active.requestId !== missed?.endedRequestId) {
      return steerScheduledRun(active, {
        ...target,
        requestId: active.requestId,
        queue: "steer",
        messages: [{ role: "user", content: input.promptText }],
        inputHandles: [],
        corePrimaryLineage: createFreshOnlyLineage("job-wake", 0),
        raw: wakeRaw,
      });
    }

    const takesHistory = !input.isScheduled || isDm || parentChannelId !== undefined;
    const transcriptStore = takesHistory ? params.transcriptStore : undefined;
    const earlier = readWakeHistory(transcriptStore, input.sessionId).unwrapOr(null);
    if (!earlier && !input.isScheduled) return Result.ok("unavailable");
    const { history, silentTurns } = earlier ?? { history: null, silentTurns: [] };
    const skip =
      originMessageId === undefined
        ? undefined
        : discordSkippedReply(transcriptStore, input.sessionId, originMessageId);
    // A row ending in a skip holds a response nobody saw, possibly to another input. The origin's
    // own input and saved turn replace it below. A silent wake that compacted ran after them, and its summary has them.
    const endsInSkip = Boolean(history && completedSkipReply(history.messages));
    const isCompactedWake = Boolean(endsInSkip && history && holdsEarlierConversation(history));
    const skippedRow = Boolean(skip && endsInSkip && !isCompactedWake);
    const wakeRow = skippedRow ? null : history;
    const wakeHistory = [...(wakeRow?.messages ?? [])];
    if (skip && origin && !isCompactedWake && !toolCallIds(wakeHistory).includes(skip.toolCallId)) {
      const projection = params.transcriptStore
        ?.getCoreSurfaceProjection?.({
          requestClient: "discord",
          surfaceId: `discord:${input.sessionId}`,
          sessionId: input.sessionId,
          messageId: origin.ref.messageId,
          projectionFormatVersion: CORE_SURFACE_PROJECTION_FORMAT_VERSION,
        })
        .unwrapOr(null);
      wakeHistory.push(
        ...(projection?.canonicalMessages ?? [{ role: "user" as const, content: origin.text }]),
        ...skip.messages,
      );
    }
    wakeHistory.push(...silentTurns);
    const prepared = await prepareStoredMessagesForBus({
      blobStore: params.blobStore,
      messages: [...wakeHistory, { role: "user", content: input.promptText }],
    });
    if (prepared.isErr()) return unavailable(prepared.error);
    const envelope = prepared.value;

    const published = await publishBusRequest({
      ...target,
      requestId: formatDiscordJobWakeRequestId({
        channelId: input.sessionId,
        messageId: originMessageId,
        wakeId: input.wakeId,
      }),
      queue: "prompt",
      messages: envelope.messages,
      inputHandles: envelope.inputHandles,
      corePrimaryLineage: createFreshOnlyLineage("job-wake", wakeHistory.length),
      raw: {
        ...wakeRaw,
        chainMessageIds: originMessageId ? [originMessageId] : [],
        promptMessageIds: joinPromptMessageIds(
          discordInputMessageIds(wakeHistory),
          (
            wakeRow &&
            params.transcriptStore?.listSurfaceMessagesForRequest?.({
              requestId: wakeRow.requestId,
            })
          )?.map(({ messageId }) => messageId),
          wakeRow && holdsSummary(wakeRow) ? wakeRow.promptMessageIds : [],
        ),
      },
    });
    return published.map(() => "accepted" as const);
  }

  async function handleActiveChannelMode(input: {
    cfg: CoreConfig;
    sessionId: string;
    msgRef: MsgRef;
    ingressMessage: SurfaceMessage;
    event: EvtAdapterMessageCreatedData;
    userId: string;
    userText: string;
    messageTs: number;
    mentionsBot: boolean;
    replyToBot: boolean;
    replyToMessageId?: string;
    botUserId?: string;
    parentChannelId?: string;
    guildId?: string;
    isDm: boolean;
    active: ActiveSessionState | undefined;
    sessionMode: SessionMode;
    sessionConfigId: string;
    modelOverride?: string;
    requestModelOverride?: string;
    continueCount?: number;
    botMentionNames: readonly string[];
  }) {
    const {
      cfg,
      sessionId,
      msgRef,
      ingressMessage,
      userId,
      userText,
      messageTs,
      mentionsBot,
      replyToBot,
      botUserId,
      parentChannelId,
      guildId,
      isDm,
      active,
      sessionMode,
      sessionConfigId,
      modelOverride,
      requestModelOverride,
      continueCount,
      botMentionNames,
    } = input;
    const hasReplyTarget =
      typeof input.replyToMessageId === "string" && input.replyToMessageId.trim().length > 0;

    const modelOverrideTransform = requestModelOverride
      ? (text: string) =>
          stripLeadingModelOverrideDirective({
            text,
            botNames: botMentionNames,
          })
      : undefined;
    const continueDirectiveTransform = stripCurrentContinueDirective({
      text: userText,
      botNames: botMentionNames,
      continueCount,
    });

    if (active && requestModelOverride) {
      return publishActiveChannelPrompt({
        cfg,
        requestId: formatDiscordMessageRequestId({
          channelId: sessionId,
          messageId: msgRef.messageId,
        }),
        sessionId,
        triggerMsgRef: msgRef,
        ingressMessages: [ingressMessage],
        triggerType: resolveTriggerType({ replyToBot, mentionsBot }),
        sessionMode,
        sessionConfigId,
        parentChannelId,
        modelOverride: requestModelOverride,
        botMentionNames,
        transformTriggerUserText: combineTextTransforms(
          modelOverrideTransform,
          continueDirectiveTransform,
        ),
        transformUserTextForMessageId: msgRef.messageId,
      });
    }

    if (active) {
      const routeDecision = decideActiveRequestRoute({
        activeOutputMessageIds: active.activeOutputMessageIds,
        replyToBot,
        mentionsBot,
        replyToMessageId: input.replyToMessageId,
        userText,
        botMentionNames,
        allowMentionSteer: !isDm,
        plainMessageBehavior: isDm ? "follow_up" : "buffered_prompt",
      });

      switch (routeDecision.kind) {
        case "active_output_steer":
        case "active_mention_steer": {
          await publishSurfaceOutputReanchor({
            bus,
            requestId: active.requestId,
            sessionId,
            inheritReplyTo: routeDecision.inheritReplyTo,
            ...(routeDecision.inheritReplyTo ? {} : { replyTo: msgRef }),
            mode: routeDecision.queue,
          });
          active.activeOutputMessageIds.clear();

          return publishSingleMessage({
            cfg,
            requestId: active.requestId,
            sessionId,
            queue: routeDecision.queue,
            msgRef,
            ingressMessage,
            sessionMode,
            sessionConfigId,
            parentChannelId,
            modelOverride,
            transformUserText: combineTextTransforms(
              modelOverrideTransform,
              continueDirectiveTransform,
              routeDecision.queue === "interrupt"
                ? (text) =>
                    stripLeadingInterruptDirective({
                      text,
                      botNames: botMentionNames,
                    })
                : undefined,
            ),
          });
        }
        case "active_output_follow_up":
        case "plain_follow_up": {
          return publishSingleMessage({
            cfg,
            requestId: active.requestId,
            sessionId,
            queue: "followUp",
            msgRef,
            ingressMessage,
            sessionMode,
            sessionConfigId,
            parentChannelId,
            modelOverride,
            transformUserText: combineTextTransforms(
              modelOverrideTransform,
              continueDirectiveTransform,
            ),
          });
        }
        case "fork_reply_prompt": {
          const requestId = formatDiscordMessageRequestId({
            channelId: sessionId,
            messageId: msgRef.messageId,
          });

          return publishActiveChannelPrompt({
            cfg,
            requestId,
            sessionId,
            triggerMsgRef: msgRef,
            ingressMessages: [ingressMessage],
            triggerType: "reply",
            sessionMode,
            sessionConfigId,
            parentChannelId,
            botMentionNames,
            transformTriggerUserText: combineTextTransforms(
              modelOverrideTransform,
              continueDirectiveTransform,
            ),
            transformUserTextForMessageId: msgRef.messageId,
            modelOverride,
          });
        }
        case "buffered_prompt": {
          return publishBehindActiveRequest(active.requestId, {
            sessionId,
            sessionMode,
            sessionConfigId,
            parentChannelId,
            msgRef,
            ingressMessage,
            modelOverride,
            transformUserText: combineTextTransforms(
              modelOverrideTransform,
              continueDirectiveTransform,
            ),
          });
        }
      }
    }

    if (isDm || mentionsBot || replyToBot) {
      const requestId = formatDiscordMessageRequestId({
        channelId: sessionId,
        messageId: msgRef.messageId,
      });

      return publishInsteadOfWaiting(sessionId, requestId, (waitingMessageIds) =>
        publishActiveChannelPrompt({
          cfg,
          waitingMessageIds,
          requestId,
          sessionId,
          triggerMsgRef: msgRef,
          ingressMessages: [ingressMessage],
          triggerType: resolveTriggerType({ replyToBot, mentionsBot }),
          sessionMode,
          sessionConfigId,
          parentChannelId,
          modelOverride,
          botMentionNames,
          transformTriggerUserText: combineTextTransforms(
            modelOverrideTransform,
            continueDirectiveTransform,
          ),
          transformUserTextForMessageId: msgRef.messageId,
        }),
      );
    }

    if (continueCount !== undefined && !hasReplyTarget) {
      const requestId = randomRequestId();
      return publishInsteadOfWaiting(sessionId, requestId, (waitingMessageIds) =>
        publishActiveChannelPrompt({
          cfg,
          waitingMessageIds,
          requestId,
          sessionId,
          triggerMsgRef: msgRef,
          ingressMessages: [ingressMessage],
          triggerType: undefined,
          sessionMode,
          sessionConfigId,
          parentChannelId,
          modelOverride,
          botMentionNames,
          transformTriggerUserText: combineTextTransforms(
            modelOverrideTransform,
            continueDirectiveTransform,
          ),
          transformUserTextForMessageId: msgRef.messageId,
        }),
      );
    }

    bufferActiveChannelMessage({
      cfg,
      sessionId,
      sessionConfigId,
      parentChannelId,
      guildId,
      message: {
        msgRef,
        ingressMessage,
        event: input.event,
        userId,
        text: userText,
        ts: messageTs,
        mentionsBot,
        replyToBot,
        botUserId,
        sessionModelOverride: modelOverride,
        requestModelOverride,
      },
    });
  }

  async function publishBehindActiveRequest(
    activeRequestId: string,
    input: Pick<
      Parameters<typeof publishSingleMessage>[0],
      | "sessionId"
      | "sessionMode"
      | "sessionConfigId"
      | "parentChannelId"
      | "msgRef"
      | "ingressMessage"
      | "modelOverride"
      | "transformUserText"
      | "contextNotice"
    >,
  ) {
    return publishSingleMessage({
      ...input,
      cfg,
      queue: "prompt",
      requestId: bufferedPromptRequestIdForActiveRequest(activeRequestId),
      raw: { bufferedForActiveRequestId: activeRequestId },
    });
  }

  function bufferActiveChannelMessage(input: {
    cfg: CoreConfig;
    sessionId: string;
    sessionConfigId: string;
    parentChannelId?: string;
    guildId?: string;
    message: BufferedMessage;
  }) {
    const { cfg, sessionId, sessionConfigId, parentChannelId, guildId, message } = input;
    rememberBatchedMessage(message.msgRef.messageId);

    const existing = buffers.get(sessionId);
    if (!existing) {
      logger.debug("router debounce start", {
        sessionId,
        debounceMs: cfg.surface.router.activeDebounceMs,
      });

      const buffer: DebounceBuffer = {
        sessionId,
        sessionConfigId,
        parentChannelId,
        guildId,
        messages: [message],
        timer: null,
      };

      buffer.timer = setTimeout(() => {
        void runDebounceTimer(sessionId);
      }, cfg.surface.router.activeDebounceMs);

      buffers.set(sessionId, buffer);
      if (stopping) void runDebounceTimer(sessionId);
      return;
    }

    existing.messages.push(message);
  }

  function runDebounceTimer(sessionId: string): Promise<void> {
    const flush = superviseDebounceFlush(sessionId).finally(() => debounceFlushes.delete(flush));
    debounceFlushes.add(flush);
    return flush;
  }

  async function superviseDebounceFlush(sessionId: string): Promise<void> {
    const batch = buffers.get(sessionId);
    const flushed = await captureRouterDebounceFlush({
      operation: () => flushDebounce(sessionId),
      reportFatalPanic: (panic) => {
        for (const message of batch?.messages ?? []) unpublishedAtStop.add(message);
        debounceDefect.reject(panic);
      },
    });
    if (flushed.isErr()) {
      logger.error(
        "router flushDebounce failed",
        formatBridgeTaggedErrorForLog(flushed.error, { sessionId }),
      );
      const unanswered = batch?.messages.filter(({ msgRef }) => !hasRequest(msgRef)) ?? [];
      await sendUnansweredNotices(unanswered);
    }
  }

  /** The newest message of each user stands for the others. */
  async function sendUnansweredNotices(messages: readonly BufferedMessage[]): Promise<void> {
    const newestByUser = new Map(
      messages.toSorted(compareBufferedMessages).map((message) => [message.userId, message]),
    );
    for (const { msgRef } of newestByUser.values()) await sendUnansweredNotice(msgRef);
  }

  /** Events can arrive in another order than Discord got the messages. */
  function compareBufferedMessages(a: BufferedMessage, b: BufferedMessage): number {
    return compareMessagePosition(
      { ts: a.ts, messageId: a.msgRef.messageId },
      { ts: b.ts, messageId: b.msgRef.messageId },
    );
  }

  async function flushDebounce(sessionId: string): Promise<void> {
    const b = buffers.get(sessionId);
    if (!b) return;
    clearDebounceBuffer(sessionId);
    flushingBatches.add(b);
    await publishDebouncedBatch(b).finally(() => flushingBatches.delete(b));
  }

  /** Resolves to an error when nobody could say whether the batch needs an answer. */
  async function decideOnBatch(
    b: DebounceBuffer,
  ): Promise<ResultType<RouterGateDecision, BusRequestRouterActiveBatchGateFailed>> {
    const { sessionId } = b;
    const decided = await captureRouterActiveBatchGate(async () => {
      const previousMessageText = await resolvePreviousBatchMessageText(b.messages);
      return Promise.race([
        evaluateRouterGate({
          sessionId,
          botName: cfg.surface.discord.botName,
          messages: b.messages,
          context: {
            mode: "active-batch",
            previousMessageText,
          },
        }),
        stopGate.promise,
      ]);
    });
    if (decided.isErr()) {
      logger.error(
        "router gate failed",
        formatBridgeTaggedErrorForLog(decided.error, {
          sessionId,
          ...extractAiErrorLogDetails(decided.error.cause),
        }),
      );
      return decided;
    }
    if (!decided.value.failed) return decided;
    return Result.err(
      new BusRequestRouterActiveBatchGateFailed({
        cause: null,
        message: "Active-batch router gate failed",
      }),
    );
  }

  async function publishDebouncedBatch(b: DebounceBuffer): Promise<void> {
    const { sessionId } = b;
    const superseded = () => !flushingBatches.has(b);

    const checked = await retryTemporary(
      batchRetries.fork(),
      async () => dropMessagesWithRequest(b),
      () => (superseded() ? null : 0),
    );
    if (superseded() || b.messages.length === 0) return;
    if (checked.isErr()) return giveUpWaiting(b.messages, checked.error);
    if (b.messages.some(isExpired)) await expireWaitingMessages(b);
    if (superseded() || b.messages.length === 0) return;

    const gateEnabled = resolveSessionGateEnabled(cfg, b.sessionId, b.parentChannelId, b.guildId);
    const decided: ResultType<RouterGateDecision, BusRequestRouterActiveBatchGateFailed> =
      gateEnabled
        ? await retryTemporary(
            batchRetries.fork(),
            () => decideOnBatch(b),
            () => (superseded() ? null : 0),
          )
        : Result.ok({ forward: true, reason: "disabled" });
    const decision = decided.match<RouterGateDecision | null>({
      ok: (value) => value,
      err: () => (stopping ? null : { forward: false, reason: "error" }),
    });

    if (superseded()) {
      logger.info(
        "router.route.decision",
        formatBridgeLogContext({
          sessionId,
          mode: "active",
          gateEnabled,
          decision: "skip",
          reason: "active_batch_superseded",
          messageCount: b.messages.length,
        }),
      );
      return;
    }

    if (!decision) {
      for (const message of b.messages) unpublishedAtStop.add(message);
      return;
    }

    if (!decision.forward) {
      logger.info(
        "router.route.decision",
        formatBridgeLogContext({
          sessionId,
          mode: "active",
          gateEnabled,
          decision: "skip",
          reason: `active_batch_gate:${decision.reason ?? "skip"}`,
          messageCount: b.messages.length,
        }),
      );
      return;
    }

    logger.info(
      "router.route.decision",
      formatBridgeLogContext({
        sessionId,
        mode: "active",
        gateEnabled,
        decision: "forward",
        reason: `active_batch_gate:${decision.reason ?? "forward"}`,
        messageCount: b.messages.length,
      }),
    );

    if (b.messages.some(isExpired)) await expireWaitingMessages(b);
    if (superseded() || b.messages.length === 0) return;
    const active = activeRequestIn(sessionId);
    if (active) return publishBatchBehindActiveRequest(active.requestId, b);

    const requestId = randomRequestId();
    const newest = b.messages.toSorted(compareBufferedMessages).at(-1)!;
    // An attempt that failed can have stored the request, and a user can delete a message before the next.
    const requestDeliveryId = messageDeliveryId(sessionId, newest.msgRef.messageId);
    const publishBatch = () =>
      captureRouterRouting(() => publishBatchPrompt(requestId, requestDeliveryId, b));
    // The event of each message is acknowledged, so the bus does not deliver the batch again.
    const published = await publishAndClaimSession(sessionId, requestId, () =>
      retryTemporary(batchRetries.fork(), publishBatch, (error) =>
        error.retryable && !superseded() ? 0 : null,
      ),
    );
    if (superseded()) return;
    await published.match({
      ok: async ({ alreadyHandled, messageIds }) => {
        b.messages = b.messages.filter(({ msgRef }) =>
          alreadyHandled ? !hasRequest(msgRef) : !messageIds.includes(msgRef.messageId),
        );
        await publishBatchBehindActiveRequest(requestId, b);
      },
      err: (error) => giveUpWaiting(b.messages, error),
    });
  }

  function publishBatchPrompt(requestId: string, requestDeliveryId: string, b: DebounceBuffer) {
    const overrideCarrier = (() => {
      for (let i = b.messages.length - 1; i >= 0; i--) {
        const requestOverride = b.messages[i]?.requestModelOverride;
        if (requestOverride) {
          const messageId = b.messages[i]?.msgRef.messageId;
          if (messageId) {
            return {
              model: requestOverride,
              messageId,
              botUserId: b.messages[i]?.botUserId,
            };
          }
          return {
            model: requestOverride,
            messageId: undefined,
            botUserId: b.messages[i]?.botUserId,
          };
        }
      }
      return undefined;
    })();
    const modelOverride =
      overrideCarrier?.model ?? b.messages[b.messages.length - 1]?.sessionModelOverride;
    const newestBufferedMessage = b.messages.toSorted(compareBufferedMessages).at(-1);
    return publishActiveChannelPrompt({
      cfg,
      requestId,
      requestDeliveryId,
      sessionId: b.sessionId,
      sessionConfigId: b.sessionConfigId,
      parentChannelId: b.parentChannelId,
      // Context anchor, not a reply trigger.
      triggerMsgRef: newestBufferedMessage?.msgRef,
      ingressMessages: b.messages.flatMap((message) =>
        message.ingressMessage ? [message.ingressMessage] : [],
      ),
      currentMessageIds: b.messages.map((message) => message.msgRef.messageId),
      triggerType: undefined,
      sessionMode: "active",
      modelOverride,
      botMentionNames: resolveBotMentionNames({
        cfg,
        botUserId:
          overrideCarrier?.botUserId ?? b.messages[b.messages.length - 1]?.botUserId ?? self.userId,
      }),
      transformTriggerUserText: overrideCarrier
        ? (text: string) =>
            stripLeadingModelOverrideDirective({
              text,
              botNames: resolveBotMentionNames({ cfg, botUserId: overrideCarrier?.botUserId }),
            })
        : undefined,
      transformUserTextForMessageId: overrideCarrier?.messageId,
    });
  }

  async function giveUpWaiting(
    messages: readonly BufferedMessage[],
    error: BusRequestRouterRoutingError,
  ): Promise<void> {
    if (stopping && error.retryable) {
      for (const message of messages) unpublishedAtStop.add(message);
      return;
    }
    await sendUnansweredNotices(messages);
  }

  function hasRequest(message: MsgRef): boolean {
    return params.requestDelivery.findMessage(message).unwrapOr(null) !== null;
  }

  /** The session got a request while the messages waited, or the prompt of the batch has no room for them. */
  async function publishBatchBehindActiveRequest(
    activeRequestId: string,
    b: DebounceBuffer,
  ): Promise<void> {
    for (const message of b.messages.toSorted(compareBufferedMessages)) {
      if (!flushingBatches.has(b)) return;
      if (!b.messages.includes(message)) continue;
      const botNames = resolveBotMentionNames({ cfg, botUserId: message.botUserId ?? self.userId });
      const published = await retryTemporary(
        batchRetries.fork(),
        () =>
          captureRouterRouting(() =>
            publishBehindActiveRequest(activeRequestId, {
              sessionId: b.sessionId,
              sessionMode: "active",
              sessionConfigId: b.sessionConfigId,
              parentChannelId: b.parentChannelId,
              msgRef: message.msgRef,
              ingressMessage: message.ingressMessage,
              modelOverride: message.sessionModelOverride,
              transformUserText: stripRoutingDirectives(message.text, botNames),
            }),
          ),
        (error) => (error.retryable ? 0 : null),
      );
      if (!flushingBatches.has(b)) return;
      await published.match({
        ok: async () => undefined,
        err: (error) => giveUpWaiting([message], error),
      });
      b.messages = b.messages.filter((other) => other !== message);
    }
  }

  /** The events of these messages are acknowledged, so only their requests survive a stop. */
  async function publishWaitingMessages(): Promise<void> {
    for (const sessionId of buffers.keys()) void runDebounceTimer(sessionId);

    const limit = Promise.withResolvers<"late">();
    const gateTimer = setTimeout(
      () => stopGate.resolve({ forward: true, reason: "stopping" }),
      STOP_GATE_LIMIT_MS,
    );
    const limitTimer = setTimeout(() => limit.resolve("late"), STOP_FLUSH_LIMIT_MS);
    const outcome = await Promise.race([Promise.allSettled(debounceFlushes), limit.promise]);
    clearTimeout(gateTimer);
    clearTimeout(limitTimer);
    if (outcome === "late") {
      logger.warn("router stopped before it published all waiting messages", {
        batchCount: flushingBatches.size + joiningBatches.size,
      });
    }
    const unfinished = [...flushingBatches, ...joiningBatches].flatMap(({ messages }) => messages);
    flushingBatches.clear();
    joiningBatches.clear();
    const left = [...unpublishedAtStop, ...unfinished];
    unpublishedAtStop.clear();
    await leaveToNextRouter(left);
  }

  /** The next router takes the message as if it had just come. */
  async function leaveToNextRouter(messages: readonly BufferedMessage[]): Promise<void> {
    const left = new Set(messages.toSorted(compareBufferedMessages));
    const publishEvent = async (message: BufferedMessage): Promise<void> => {
      if (!message.event) return;
      const sent = await bus.publish(lilacEventTypes.EvtAdapterMessageCreated, message.event);
      sent.match({ ok: () => void left.delete(message), err: () => undefined });
    };
    await settlesWithin(STOP_LEAVE_LIMIT_MS, [...left].map(publishEvent));
    if (left.size === 0) return;

    logger.error("router stopped without publishing the events of waiting messages", {
      messageIds: [...left].map(({ msgRef }) => msgRef.messageId),
    });
    // The store keeps a request that Redis does not take, and the next Core publishes it.
    const storeRequest = async (message: BufferedMessage): Promise<void> => {
      const { event } = message;
      if (!event) return;
      const stored = await captureMessageRouting(event, () => publishFromEvent(event));
      stored.match({ ok: () => void left.delete(message), err: () => undefined });
    };
    await settlesWithin(STOP_STORE_LIMIT_MS, [...left].map(storeRequest));
    const lost = [...left].filter(({ msgRef }) => !hasRequest(msgRef));
    if (lost.length === 0) return;
    logger.error("router stopped without a request for waiting messages", {
      messageIds: lost.map(({ msgRef }) => msgRef.messageId),
    });
  }

  async function settlesWithin(
    limitMs: number,
    operations: readonly Promise<void>[],
  ): Promise<void> {
    const limit = Promise.withResolvers<void>();
    const timer = setTimeout(limit.resolve, limitMs);
    await Promise.race([Promise.all(operations), limit.promise]);
    clearTimeout(timer);
  }

  /**
   * Publication awaits composition and admission. A mention that arrives meanwhile joins this
   * request instead of publishing a second one.
   */
  async function publishAndClaimSession(
    sessionId: string,
    requestId: string,
    publish: () => Promise<ResultType<DiscordRequestPublication, BusRequestRouterRoutingError>>,
  ) {
    const claim: ActiveSessionState = {
      requestId,
      sentAheadMessageIds: new Set(),
      activeOutputMessageIds: new Set(),
    };
    activeBySession.set(sessionId, claim);
    claim.publishing = publish()
      .then((published) =>
        published.map((publication) => {
          if (!publication.alreadyHandled) claim.promptMessageIds = publication.messageIds;
          return publication;
        }),
      )
      .finally(() => {
        claim.publishing = undefined;
        const isStale = !claim.promptMessageIds && activeBySession.get(sessionId) === claim;
        if (isStale) activeBySession.delete(sessionId);
      });
    return claim.publishing;
  }

  async function handleMentionMode(input: {
    cfg: CoreConfig;
    sessionId: string;
    msgRef: MsgRefFor<"discord">;
    ingressMessage: SurfaceMessage;
    userText: string;
    mentionsBot?: boolean;
    replyToBot?: boolean;
    replyToMessageId?: string;
    active: ActiveSessionState | undefined;
    parentChannelId?: string;
    sessionMode: SessionMode;
    sessionConfigId: string;
    modelOverride?: string;
    requestModelOverride?: string;
    continueCount?: number;
    botMentionNames: readonly string[];
  }): Promise<ResultType<void, BusRequestRouterRoutingError>> {
    const {
      cfg,
      sessionId,
      msgRef,
      ingressMessage,
      userText,
      mentionsBot,
      replyToBot,
      active,
      parentChannelId,
      requestModelOverride,
      continueCount,
      botMentionNames,
    } = input;

    const modelOverrideTransform = requestModelOverride
      ? (text: string) =>
          stripLeadingModelOverrideDirective({
            text,
            botNames: botMentionNames,
          })
      : undefined;
    const continueDirectiveTransform = stripCurrentContinueDirective({
      text: userText,
      botNames: botMentionNames,
      continueCount,
    });

    const triggerType = resolveTriggerType({ replyToBot, mentionsBot }) ?? null;

    if (!triggerType) {
      logger.debug("router.route.decision", {
        sessionId,
        mode: input.sessionMode,
        gateEnabled: false,
        decision: "skip",
        reason: "mention_mode_non_trigger",
        activeRequestId: active?.requestId,
      });
      return Result.ok(undefined);
    }

    const requestId = formatDiscordMessageRequestId({
      channelId: sessionId,
      messageId: msgRef.messageId,
    });

    if (active && requestModelOverride) {
      const published = await publishComposedRequest({
        cfg,
        requestId,
        sessionId,
        queue: "prompt",
        triggerType,
        msgRef,
        ingressMessages: [ingressMessage],
        sessionMode: input.sessionMode,
        sessionConfigId: input.sessionConfigId,
        parentChannelId,
        modelOverride: requestModelOverride,
        transformTriggerUserText: combineTextTransforms(
          modelOverrideTransform,
          continueDirectiveTransform,
        ),
        transformUserTextForMessageId: msgRef.messageId,
      });
      return published.map(() => undefined);
    }

    if (
      active &&
      replyToBot &&
      typeof input.replyToMessageId === "string" &&
      active.activeOutputMessageIds.has(input.replyToMessageId)
    ) {
      if (mentionsBot) {
        const steerMode = parseSteerDirectiveMode({
          text: userText,
          botNames: botMentionNames,
        });

        await publishSurfaceOutputReanchor({
          bus,
          requestId: active.requestId,
          sessionId,
          inheritReplyTo: false,
          replyTo: msgRef,
          mode: steerMode,
        });
        active.activeOutputMessageIds.clear();

        const published = await publishSingleMessage({
          cfg,
          requestId: active.requestId,
          sessionId,
          queue: steerMode,
          msgRef,
          ingressMessage,
          sessionMode: input.sessionMode,
          sessionConfigId: input.sessionConfigId,
          parentChannelId,
          modelOverride: input.modelOverride,
          transformUserText: combineTextTransforms(
            modelOverrideTransform,
            continueDirectiveTransform,
            steerMode === "interrupt"
              ? (text) =>
                  stripLeadingInterruptDirective({
                    text,
                    botNames: botMentionNames,
                  })
              : undefined,
          ),
        });
        if (published.isErr()) return Result.err(published.error);

        return Result.ok(undefined);
      }
      const published = await publishBehindActiveRequest(active.requestId, {
        sessionId,
        sessionMode: input.sessionMode,
        sessionConfigId: input.sessionConfigId,
        parentChannelId,
        msgRef,
        ingressMessage,
        modelOverride: input.modelOverride,
        transformUserText: continueDirectiveTransform,
      });
      return published.map(() => undefined);
    }

    const publish = () =>
      publishComposedRequest({
        cfg,
        requestId,
        sessionId,
        queue: "prompt",
        triggerType,
        msgRef,
        ingressMessages: [ingressMessage],
        sessionMode: input.sessionMode,
        sessionConfigId: input.sessionConfigId,
        parentChannelId,
        modelOverride: input.modelOverride,
        transformTriggerUserText: combineTextTransforms(
          modelOverrideTransform,
          continueDirectiveTransform,
        ),
        transformUserTextForMessageId: msgRef.messageId,
      });
    // If a request is running, the runner will queue it.
    const published = await (active
      ? publish()
      : publishAndClaimSession(sessionId, requestId, publish));
    return published.map(() => undefined);
  }

  function reportPublishFailure<T>(
    input: { requestId: string; sessionId: string },
    published: ResultType<T, DiscordRequestPublishError>,
  ): ResultType<T, BusRequestRouterRoutingError> {
    return published.mapError((error) => {
      logDiscordRequestPublishFailure(logger, input.requestId, input.sessionId, error);
      return requestPublishRoutingError(error);
    });
  }

  async function publishBusRequest(input: PublishBusRequestInput) {
    return reportPublishFailure(
      input,
      await publishBusRequestImpl({ ...publishDependencies, input }),
    );
  }

  async function publishComposedRequest(
    input: MessageRequestInput<typeof publishComposedRequestImpl>,
  ) {
    const { cfg, ...request } = input;
    const requestInput = {
      ...request,
      requestDeliveryId:
        input.requestDeliveryId ?? messageDeliveryId(input.sessionId, input.msgRef.messageId),
    };
    return reportPublishFailure(
      input,
      await publishComposedRequestImpl({ ...publishDependencies, cfg, input: requestInput }),
    );
  }

  async function publishActiveChannelPrompt(
    input: MessageRequestInput<typeof publishActiveChannelPromptImpl>,
  ) {
    const { cfg, ...request } = input;
    const requestInput = {
      ...request,
      requestDeliveryId:
        input.requestDeliveryId ??
        (input.triggerMsgRef
          ? messageDeliveryId(input.sessionId, input.triggerMsgRef.messageId)
          : crypto.randomUUID()),
    };
    return reportPublishFailure(
      input,
      await publishActiveChannelPromptImpl({ ...publishDependencies, cfg, input: requestInput }),
    );
  }

  async function publishSingleMessage(input: MessageRequestInput<typeof publishSingleMessageImpl>) {
    const { cfg, ...request } = input;
    const active = activeBySession.get(input.sessionId);
    if (active?.publishing) active.sentAheadMessageIds.add(input.msgRef.messageId);
    const requestInput = {
      ...request,
      requestDeliveryId:
        input.requestDeliveryId ?? messageDeliveryId(input.sessionId, input.msgRef.messageId),
    };
    return reportPublishFailure(
      input,
      await publishSingleMessageImpl({ ...publishDependencies, cfg, input: requestInput }),
    );
  }

  async function steerRelayIntoActiveRequest(input: {
    active: ActiveSessionState;
    sessionId: string;
    sessionConfigId: string;
    parentChannelId?: string;
    msgRef: MsgRef;
    ingressMessage: SurfaceMessage;
    sessionMode: SessionMode;
    modelOverride?: string;
  }) {
    await publishSurfaceOutputReanchor({
      bus,
      requestId: input.active.requestId,
      sessionId: input.sessionId,
      inheritReplyTo: false,
      replyTo: input.msgRef,
      mode: "steer",
    });
    input.active.activeOutputMessageIds.clear();
    return publishSingleMessage({
      cfg,
      requestId: input.active.requestId,
      sessionId: input.sessionId,
      sessionConfigId: input.sessionConfigId,
      parentChannelId: input.parentChannelId,
      queue: "steer",
      msgRef: input.msgRef,
      ingressMessage: input.ingressMessage,
      sessionMode: input.sessionMode,
      modelOverride: input.modelOverride,
    });
  }

  const subscriptions = startedSubscriptions;
  const done = Promise.race([
    superviseRouterSubscriptionsDone(subscriptions),
    debounceDefect.promise,
  ]);

  return {
    kind: "result",
    residualRouter: null,
    result: Result.ok({
      done,
      publishJobWake,
      activeRequest: (sessionId) => {
        const active = activeRequestIn(sessionId);
        return active
          ? { requestId: active.requestId, outputMessageIds: [...active.activeOutputMessageIds] }
          : undefined;
      },
      relayAdmission,
      resubmitMissedInput,
      resubmitMissedScheduledRun,
      cancelMessage,
      stop: async () => {
        stopping = true;
        batchRetries.cancel();
        const stopped = adaptRouterSubscriptionsStop(subscriptions);
        // A delayed timer or a stalled subscription must not consume the time to flush the batch.
        const settled = Promise.allSettled([stopped]);
        await publishWaitingMessages();
        await settled;
        // An event that was still being handled can have added a message.
        await stopped.finally(publishWaitingMessages);
      },
    }),
  };
}
