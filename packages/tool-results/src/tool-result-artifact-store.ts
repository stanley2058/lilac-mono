import type { Readable } from "node:stream";
import { TaggedError, type Result as ResultType } from "better-result";

export const TOOL_RESULT_URI_PREFIX = "tool-result://";
export const TOOL_RESULT_UNAVAILABLE_MESSAGE =
  "This transient tool result is no longer available because it expired or was evicted. Re-run the original tool call if the output is still needed.";
export const TOOL_RESULT_UNREADABLE_MESSAGE =
  "This transient tool result could not be read just now. Try to read it again. Re-run the original tool call only if that keeps failing and the output is still needed.";
export { TOOL_RESULT_MAX_PAGE_CHARACTERS } from "./tool-result-window";

export type ToolResultArtifactStart =
  | { type: "offset"; offset: number }
  | { type: "line"; line: number; column?: number };

type ToolResultArtifactScope = { scopeId: string } | { sessionId: string };

type ToolResultArtifactScopeLimit = { maxBytesPerScope: number } | { maxBytesPerSession: number };

export type CreateToolResultArtifactBaseParams = ToolResultArtifactScope &
  ToolResultArtifactScopeLimit & {
    requestId: string;
    toolCallId: string;
    toolName: string;
    ttlMs: number;
  };

export type CreateToolResultArtifactParams = CreateToolResultArtifactBaseParams & {
  content: string;
};

export type CreateToolResultArtifactStreamParams = CreateToolResultArtifactBaseParams & {
  source: Readable;
};

export type CreatedToolResultArtifact = {
  id: string;
  uri: string;
  bytes: number;
  scopeBytes: number;
  /** @deprecated Use scopeBytes. */
  sessionBytes: number;
  evicted: number;
  oversized: boolean;
};

export class ToolResultArtifactNotRetained extends TaggedError("ToolResultArtifactNotRetained")<{
  readonly maxBytesPerScope: number;
  readonly message: string;
}> {}

export class ToolResultArtifactStorageFailure extends TaggedError(
  "ToolResultArtifactStorageFailure",
)<{
  readonly operation: ToolResultArtifactStorageOperation;
  readonly code: string;
  readonly message: string;
}> {}

export class ToolResultArtifactInvalidInput extends TaggedError("ToolResultArtifactInvalidInput")<{
  readonly message: string;
}> {}

export class ToolResultArtifactDecryptAuthenticationFailed extends TaggedError(
  "ToolResultArtifactDecryptAuthenticationFailed",
)<{
  readonly issueCode: "decrypt-auth-failed";
  readonly message: string;
}> {}

export class ToolResultArtifactContentMismatch extends TaggedError(
  "ToolResultArtifactContentMismatch",
)<{
  readonly issueCode: "content-mismatch";
  readonly message: string;
}> {}

export class ToolResultArtifactUnavailable extends TaggedError("ToolResultArtifactUnavailable")<{
  readonly reason: "invalid-uri" | "absent" | "scope-mismatch" | "expired-or-evicted";
  readonly message: string;
}> {}

export class ToolResultArtifactReadTooLarge extends TaggedError("ToolResultArtifactReadTooLarge")<{
  readonly maxBytes: number;
  readonly message: string;
}> {}

export class ToolResultArtifactReadCancelled extends TaggedError(
  "ToolResultArtifactReadCancelled",
)<{
  readonly message: string;
}> {}

export class ToolResultArtifactWriteAndCleanupFailure extends TaggedError(
  "ToolResultArtifactWriteAndCleanupFailure",
)<{
  readonly primaryError: ToolResultArtifactWriteOperationError;
  readonly cleanupErrors: readonly ToolResultArtifactStorageFailure[];
  readonly message: string;
}> {}

type ToolResultArtifactStorageOperation = "initialize" | "write-content" | "remove-artifact";

export type ToolResultArtifactWriteOperationError =
  | ToolResultArtifactStorageFailure
  | ToolResultArtifactContentMismatch
  | ToolResultArtifactNotRetained;

export type ToolResultArtifactWriteError =
  | ToolResultArtifactWriteOperationError
  | ToolResultArtifactWriteAndCleanupFailure;

export type ToolResultArtifactReadOperationError =
  | ToolResultArtifactInvalidInput
  | ToolResultArtifactDecryptAuthenticationFailed
  | ToolResultArtifactContentMismatch
  | ToolResultArtifactReadTooLarge
  | ToolResultArtifactReadCancelled
  | ToolResultArtifactUnavailable;

export type ToolResultArtifactReadError = ToolResultArtifactReadOperationError;

export type ToolResultArtifactError = ToolResultArtifactWriteError | ToolResultArtifactReadError;

export type ToolResultArtifactMaintenanceResult = {
  readonly removedExpired: number;
};

export type ToolResultArtifactRead = {
  readonly content: string;
  readonly id: string;
  readonly bytes: number;
  readonly createdAt: number;
  readonly expiresAt: number;
};

export type ToolResultArtifactReadWindow = ToolResultArtifactRead & {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly totalCharacters: number;
  readonly hasMore: boolean;
  readonly nextStart?: ToolResultArtifactStart;
};

export type ToolResultArtifactReadOptions = {
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
};

export type ToolResultArtifactAvailability<T> =
  | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly message: string };

export type ToolResultArtifactStore = {
  readonly rootDir: string;
  init(): Promise<ResultType<void, ToolResultArtifactError>>;
  create(
    params: CreateToolResultArtifactParams,
  ): Promise<ResultType<CreatedToolResultArtifact, ToolResultArtifactError>>;
  createFromStream(
    params: CreateToolResultArtifactStreamParams,
  ): Promise<ResultType<CreatedToolResultArtifact, ToolResultArtifactError>>;
  read(
    uri: string,
    scopeId: string,
    options?: ToolResultArtifactReadOptions,
  ): Promise<ResultType<ToolResultArtifactRead, ToolResultArtifactError>>;
  readWindow(
    uri: string,
    scopeId: string,
    options: {
      start: ToolResultArtifactStart;
      maxCharacters: number;
      maxLines: number;
      /** Must be at least 4 when set. */
      maxOutputBytes?: number;
    },
  ): Promise<ResultType<ToolResultArtifactReadWindow, ToolResultArtifactError>>;
  maintain(
    now?: number,
  ): Promise<ResultType<ToolResultArtifactMaintenanceResult, ToolResultArtifactStorageFailure>>;
};

/**
 * Whoever runs a request says when each of its steps starts. The model sees the results of a step
 * only after the step, so they never make room for another result of the same step.
 */
export type ToolResultArtifactSteps = {
  startStep(requestId: string): void;
  endSteps(requestId: string): void;
};

export function adaptToolResultArtifactReadToAvailability<T extends object>(
  result: ResultType<T, ToolResultArtifactError>,
): ToolResultArtifactAvailability<T> {
  const outcome = result.match<
    | { type: "available"; value: T }
    | { type: "unavailable"; message: string }
    | { type: "invalid"; error: ToolResultArtifactInvalidInput }
  >({
    ok: (value) => ({ type: "available", value }),
    err: (error) => {
      if (error instanceof ToolResultArtifactInvalidInput) return { type: "invalid", error };
      const isGone = error instanceof ToolResultArtifactUnavailable;
      const message = isGone ? TOOL_RESULT_UNAVAILABLE_MESSAGE : TOOL_RESULT_UNREADABLE_MESSAGE;
      return { type: "unavailable", message };
    },
  });
  if (outcome.type === "invalid") {
    throw new RangeError(outcome.error.message);
  }
  return outcome.type === "available"
    ? { ok: true, ...outcome.value }
    : { ok: false, message: outcome.message };
}

export function adaptToolResultArtifactStoreInitToHost(
  result: ResultType<void, ToolResultArtifactError>,
): void {
  if (result.isErr()) throw new Error(result.error.message);
}
