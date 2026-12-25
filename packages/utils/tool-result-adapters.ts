import { captureError } from "./error-capture";
import { isPanic } from "./runtime-utils";
import { Result, type Panic, type Result as ResultType } from "better-result";

export function preserveToolPanic(cause: Panic): never;
export function preserveToolPanic(cause: Error): Error;
export function preserveToolPanic(cause: Error | Panic): Error {
  if (isPanic(cause)) return adaptToolResultToHost(Result.err(cause));
  return cause;
}

type ToolCapture<T, E> = {
  readonly run: () => T;
  /** The message for a thrown value that is not an Error. */
  readonly fallback: string;
  readonly mapError: (cause: Error) => E;
};

/** A Panic from `run` is thrown again instead of mapped. */
export function captureToolOperation<T, E>({
  run,
  fallback,
  mapError,
}: ToolCapture<Awaited<T>, E>): ResultType<T, E> {
  return Result.try({ try: run, catch: (cause) => captureError(cause, fallback) }).mapError(
    ({ cause }) => mapError(preserveToolPanic(cause)),
  );
}

/** A Panic from `run` is thrown again instead of mapped. */
export async function captureToolPromise<T, E>({
  run,
  fallback,
  mapError,
}: ToolCapture<Promise<T>, E>): Promise<ResultType<T, E>> {
  const captured = await Result.tryPromise({
    try: run,
    catch: (cause) => captureError(cause, fallback),
  });
  return captured.mapError(({ cause }) => mapError(preserveToolPanic(cause)));
}

/** Translate an internal Result back to a host API whose contract requires rejection. */
export function adaptToolResultToHost<T, E extends Error>(result: ResultType<T, E>): T {
  return result.match<() => T>({
    ok: (value) => () => value,
    err: (error) => () => {
      throw error;
    },
  })();
}
