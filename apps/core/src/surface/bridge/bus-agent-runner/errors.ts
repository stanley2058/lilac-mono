import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { Panic, Result, TaggedError, type Result as ResultType } from "better-result";
import {
  extractAiErrorLogDetails,
  isPanic,
  isRecord,
  opaqueErrorMessage,
} from "@stanley2058/lilac-utils";
import {
  EventPublishTransportFailed,
  isEventBusUnavailable,
  type DeliveryDisposition,
} from "@stanley2058/lilac-event-bus";
import { AgentIdleTimeoutError } from "@stanley2058/lilac-agent";
import { isTemporaryMaterializationFailure } from "@stanley2058/lilac-transcript/stored-message-materialization";
import {
  type RequestIdentityAliasTargetOccupied,
  type RequestIdentitySourceMissing,
  type RequestMessageCacheAdmissionError,
} from "../../../tool-server/request-message-cache";
import { AuthenticatedRequestProjectionInvalid } from "@stanley2058/lilac-surface-contracts/authenticated-request";
import { formatUnknownErrorForDisplay } from "./error-display";
import { AgentOutputPublishFailed } from "./output-publisher";

export function rethrowBusAgentRunnerPanic(
  cause: unknown,
  beforeRethrow?: (panic: Panic) => void,
): void {
  if (!isPanic(cause)) return;
  beforeRethrow?.(cause);
  throw cause;
}

export class BusAgentRunnerRequestHeadersInvalid extends TaggedError(
  "BusAgentRunnerRequestHeadersInvalid",
)<{
  readonly message: string;
}> {}

export class BusAgentRunnerQueueAttemptRouteInvalid extends TaggedError(
  "BusAgentRunnerQueueAttemptRouteInvalid",
)<{
  readonly message: string;
}> {}

export class BusAgentRunnerRecoveryStopped extends TaggedError("BusAgentRunnerRecoveryStopped")<{
  readonly message: string;
}> {}

export class BusAgentRunnerIntakeFailed extends TaggedError("BusAgentRunnerIntakeFailed")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

export class BusAgentRunnerAuthenticationProjectionInvalid extends TaggedError(
  "BusAgentRunnerAuthenticationProjectionInvalid",
)<{
  readonly cause:
    | AuthenticatedRequestProjectionInvalid
    | RequestMessageCacheAdmissionError
    | RequestIdentitySourceMissing
    | RequestIdentityAliasTargetOccupied;
  readonly message: string;
}> {}

export class BusAgentRunnerOperationFailed extends TaggedError("BusAgentRunnerOperationFailed")<{
  readonly cause: unknown;
  readonly failureKind:
    | "idle-timeout"
    | "pre-agent-cancelled"
    | "shutdown-draining"
    | "event-bus-unavailable"
    | "storage-unavailable"
    | "other";
  readonly outputTransportFailed?: boolean;
  readonly displayMessage: string;
  readonly details?: ReturnType<typeof extractAiErrorLogDetails>;
  readonly causeTag?: string;
  readonly errorName?: string;
  readonly errorCode?: string;
  readonly errorStack?: string;
  readonly message: string;
}> {}

export async function captureBusAgentRunnerOperation<T>(
  operation: string,
  run: () => T | Promise<T>,
  beforePanicRethrow?: (panic: Panic) => void,
): Promise<ResultType<Awaited<T>, BusAgentRunnerOperationFailed>> {
  const attempt = await Result.tryPromise({
    try: async () => {
      return Result.ok(await run());
    },
    catch: captureError,
  });

  if (attempt.isErr()) {
    const cause = attempt.error.cause;
    rethrowBusAgentRunnerPanic(cause, beforePanicRethrow);
    const projection = projectBusAgentRunnerError(cause, `${operation} failed`);
    let failureKind: BusAgentRunnerOperationFailed["failureKind"] = "other";
    if (cause instanceof AgentIdleTimeoutError) failureKind = "idle-timeout";
    if (cause instanceof PreAgentRunCancelledError) failureKind = "pre-agent-cancelled";
    if (cause instanceof ShutdownDrainingAbort) failureKind = "shutdown-draining";
    if (cause instanceof Error && isTemporaryMaterializationFailure(cause))
      failureKind = "storage-unavailable";
    if (cause instanceof AgentOutputPublishFailed && cause.unavailable)
      failureKind = "event-bus-unavailable";
    if (cause instanceof EventPublishTransportFailed && isEventBusUnavailable(cause))
      failureKind = "event-bus-unavailable";
    return Result.err(
      new BusAgentRunnerOperationFailed({
        cause,
        failureKind,
        outputTransportFailed:
          cause instanceof AgentOutputPublishFailed &&
          cause.errorTag === "EventPublishTransportFailed",
        displayMessage: formatUnknownErrorForDisplay(cause),
        details: projection.details,
        ...(projection.causeTag ? { causeTag: projection.causeTag } : {}),
        ...(projection.errorName ? { errorName: projection.errorName } : {}),
        ...(projection.errorCode ? { errorCode: projection.errorCode } : {}),
        ...(projection.errorStack ? { errorStack: projection.errorStack } : {}),
        message: projection.message,
      }),
    );
  }
  return attempt.value;
}

export function signalBusAgentRunnerHostFailure(
  failure: Error | BusAgentRunnerOperationFailed,
): never {
  throw failure instanceof BusAgentRunnerOperationFailed ? failure.cause : failure;
}

export function unwrapOrSignalHostFailure<T, E extends Error>(result: ResultType<T, E>): T {
  if (result.isErr()) return signalBusAgentRunnerHostFailure(result.error);
  return result.value;
}

export type BusAgentRunnerErrorProjection = {
  readonly message: string;
  readonly details?: ReturnType<typeof extractAiErrorLogDetails>;
  readonly causeTag?: string;
  readonly errorName?: string;
  readonly errorCode?: string;
  readonly errorStack?: string;
};

export function projectBusAgentRunnerError(
  cause: unknown,
  fallback = "Agent runner operation failed",
): BusAgentRunnerErrorProjection {
  const projectedCause =
    isRecord(cause) && cause["loaded"] === false && "error" in cause ? cause["error"] : cause;
  const message = opaqueErrorMessage(projectedCause, fallback);
  const meta = Result.try({
    try: () => {
      const causeTag =
        isRecord(projectedCause) && typeof projectedCause["_tag"] === "string"
          ? projectedCause["_tag"]
          : undefined;
      const errorName =
        projectedCause instanceof Error && typeof projectedCause.name === "string"
          ? projectedCause.name
          : undefined;
      const errorCode =
        isRecord(projectedCause) && typeof projectedCause["code"] === "string"
          ? projectedCause["code"]
          : undefined;
      const errorStack =
        projectedCause instanceof Error && typeof projectedCause.stack === "string"
          ? projectedCause.stack
          : undefined;
      return {
        ...(causeTag ? { causeTag } : {}),
        ...(errorName ? { errorName } : {}),
        ...(errorCode ? { errorCode } : {}),
        ...(errorStack ? { errorStack } : {}),
      };
    },
    catch: () => ({}),
  }).match({ ok: (value) => value, err: () => ({}) });
  {
    const attempt = Result.try({
      try: () => {
        const details = extractAiErrorLogDetails(projectedCause);
        return details ? { message, details, ...meta } : { message, ...meta };
      },
      catch: captureError,
    });

    if (attempt.isErr()) {
      return { message, ...meta };
    }
    return attempt.value;
  }
}

export type BusAgentRunnerDeliveryError =
  | BusAgentRunnerRequestHeadersInvalid
  | BusAgentRunnerQueueAttemptRouteInvalid
  | BusAgentRunnerRecoveryStopped
  | BusAgentRunnerAuthenticationProjectionInvalid
  | BusAgentRunnerIntakeFailed;

export function busAgentRunnerDeliveryDisposition(
  error: BusAgentRunnerDeliveryError,
): DeliveryDisposition {
  switch (error._tag) {
    case "BusAgentRunnerRequestHeadersInvalid":
    case "BusAgentRunnerQueueAttemptRouteInvalid":
    case "BusAgentRunnerAuthenticationProjectionInvalid":
      return "dead-letter";
    case "BusAgentRunnerRecoveryStopped":
      return "stop";
    case "BusAgentRunnerIntakeFailed":
      return "retry";
  }
}

export type BusAgentRunnerTerminalCleanup = {
  readonly label:
    | "workflow-claim-timer-clear"
    | "control-capability-expire"
    | "workflow-request-expire"
    | "run-idle-watchdog-stop"
    | "questions-cancel"
    | "agent-unsubscribe"
    | "compaction-unsubscribe"
    | "output-publisher-drain"
    | "core-named-retire"
    | "core-primary-retire"
    | "claude-dispose"
    | "level1-toolset-release"
    | "live-close";
  readonly run: () => void | Promise<void>;
};

export type BusAgentRunnerTerminalCleanupOperation = {
  readonly label: BusAgentRunnerTerminalCleanup["label"];
  readonly operation: Promise<void>;
};

export type BusAgentRunnerTerminalCleanupBatch = {
  readonly operations: readonly BusAgentRunnerTerminalCleanupOperation[];
  readonly completion: Promise<void>;
};

export function startBusAgentRunnerTerminalCleanup(
  cleanups: readonly BusAgentRunnerTerminalCleanup[],
): BusAgentRunnerTerminalCleanupBatch {
  const operations = cleanups.map((cleanup) => {
    const operation = (async () => cleanup.run())();
    return { label: cleanup.label, operation };
  });
  const completion = Promise.allSettled(operations.map(({ operation }) => operation)).then(
    () => undefined,
  );
  return { operations, completion };
}

export class ShutdownDrainingAbort extends Error {
  constructor() {
    super("server shutting down");
    this.name = "ShutdownDrainingAbort";
  }
}

export class PreAgentRunCancelledError extends Error {
  constructor() {
    super("cancelled before agent start");
    this.name = "PreAgentRunCancelledError";
  }
}
