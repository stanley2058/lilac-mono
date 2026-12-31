import type { Result as ResultType } from "better-result";

import { isEventBusUnavailable, type EventBusFailure } from "./event-bus-failure";

const FIRST_DELAY_MS = 100;
const MAX_DELAY_MS = 5_000;

/** Waits before an operation that Redis could not take is repeated. An abort ends the wait at once. */
export function waitToRepeat(
  failures: number,
  signal: AbortSignal,
  maxDelayMs = MAX_DELAY_MS,
): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const delayMs = Math.min(FIRST_DELAY_MS * 2 ** Math.min(failures - 1, 10), maxDelayMs);
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/**
 * Repeats an operation until the bus takes it, refuses it for good, or the caller ends. The operation must be
 * safe to repeat, because Redis can have run it although its answer was lost.
 */
export async function repeatWhileUnavailable<T, E extends EventBusFailure>(
  operation: () => Promise<ResultType<T, E>>,
  options: {
    readonly signal: AbortSignal;
    /** Looked at after each try, for what ends without a signal. */
    readonly ended?: () => boolean;
    readonly maxDelayMs?: number;
    /** Called once, when the first try has failed. */
    readonly onUnavailable?: (error: E) => void;
  },
): Promise<ResultType<T, E>> {
  const isOver = (): boolean => options.signal.aborted || options.ended?.() === true;
  for (let failures = 1; ; failures += 1) {
    const attempted = await operation();
    const unavailable = attempted.match({
      ok: () => null,
      err: (error) => (isEventBusUnavailable(error) ? error : null),
    });
    if (unavailable === null || isOver()) return attempted;
    if (failures === 1) options.onUnavailable?.(unavailable);
    await waitToRepeat(failures, options.signal, options.maxDelayMs);
    if (isOver()) return attempted;
  }
}
