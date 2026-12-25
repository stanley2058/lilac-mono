import type { Result } from "better-result";

export function success<T, E>(result: Result<T, E>): T {
  return result.match({
    ok: (value) => value,
    err: (error) => {
      throw error;
    },
  });
}

export function failure<T, E>(result: Result<T, E>): E {
  return result.match({
    ok: () => {
      throw new Error("Expected an error Result");
    },
    err: (error) => error,
  });
}

export function controlledStream(): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly enqueue: (value: Uint8Array) => void;
  readonly close: () => void;
} {
  let sourceController: ReadableStreamDefaultController<Uint8Array> | undefined;
  return {
    stream: new ReadableStream<Uint8Array>({
      start(controller) {
        sourceController = controller;
      },
    }),
    enqueue: (value) => sourceController?.enqueue(value),
    close: () => sourceController?.close(),
  };
}
