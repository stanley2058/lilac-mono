import { isRecord } from "@stanley2058/lilac-utils/runtime-utils";

const MAX_ERROR_DEPTH = 8;

/** Yields the error, then what its `error`, `cause`, and `lastError` fields wrap. */
export function* errorChain(
  error: unknown,
  seen = new Set<unknown>(),
  depth = 0,
): Generator<Record<string, unknown>> {
  if (depth > MAX_ERROR_DEPTH || !isRecord(error) || seen.has(error)) return;
  seen.add(error);
  yield error;
  yield* errorChain(error.error, seen, depth + 1);
  yield* errorChain(error.cause, seen, depth + 1);
  yield* errorChain(error.lastError, seen, depth + 1);
}

/** Some providers put the HTTP status in `code`. A success status says nothing about the error. */
export function readErrorStatus(error: Record<string, unknown>): number | undefined {
  return [error.statusCode, error.status, error.code]
    .map(readNumber)
    .find((status) => status !== undefined && status >= 400 && status < 600);
}

export function readNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/u.test(value.trim())) return Number(value.trim());
  return undefined;
}
