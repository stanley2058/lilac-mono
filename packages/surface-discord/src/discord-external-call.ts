import { Result, TaggedError, type Result as ResultType } from "better-result";

import { preserveSurfacePanic } from "@stanley2058/lilac-surface-contracts/adapter";
import { captureError, type CapturedError } from "@stanley2058/lilac-utils/error-capture";
import { redactErrorTextForLog } from "@stanley2058/lilac-utils";

export class DiscordExternalCallFailed extends TaggedError("DiscordExternalCallFailed")<{
  readonly operation: string;
  readonly message: string;
}> {}

export function discordExternalCallFailure(
  operation: string,
  cause: Error,
): DiscordExternalCallFailed {
  const reason = redactErrorTextForLog(cause.message);
  return new DiscordExternalCallFailed({
    operation,
    message: `Discord SDK call failed: ${operation}: ${reason}`,
  });
}

function settleExternalCall<T>(
  operation: string,
  attempt: ResultType<T, CapturedError>,
): ResultType<T, DiscordExternalCallFailed> {
  return attempt.mapError(({ cause }) => {
    preserveSurfacePanic(cause);
    return discordExternalCallFailure(operation, cause);
  });
}

export async function captureExternalCall<T>(
  operation: string,
  run: () => Promise<T>,
): Promise<ResultType<T, DiscordExternalCallFailed>> {
  return settleExternalCall(operation, await Result.tryPromise({ try: run, catch: captureError }));
}

export function captureExternalCallSync<T>(
  operation: string,
  run: () => Awaited<T>,
): ResultType<T, DiscordExternalCallFailed> {
  return settleExternalCall(operation, Result.try({ try: run, catch: captureError }));
}

/** For a call whose failure the caller answers with a default. A Panic still propagates. */
export async function callOr<T, F>(run: () => Promise<T>, fallback: F): Promise<T | F> {
  const attempt = await Result.tryPromise({ try: run, catch: captureError });
  return attempt.mapError(({ cause }) => preserveSurfacePanic(cause)).unwrapOr(fallback);
}

/** `callOr` for a synchronous call. */
export function callSyncOr<T, F>(run: () => Awaited<T>, fallback: F): T | F {
  const attempt = Result.try({ try: run, catch: captureError });
  return attempt.mapError(({ cause }) => preserveSurfacePanic(cause)).unwrapOr(fallback);
}
