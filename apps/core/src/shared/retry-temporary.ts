import type { Result } from "better-result";

const FIRST_DELAY_MS = 1_000;
const MAX_DELAY_MS = 15_000;
const TOTAL_LIMIT_MS = 2 * 60 * 1_000;

export type RetryClock = {
  now(): number;
  sleep(durationMs: number): Promise<unknown>;
};

const systemClock: RetryClock = { now: Date.now, sleep: (durationMs) => Bun.sleep(durationMs) };

/** The operations that share one budget wait for no longer than its limit after the first failure. */
export class RetryBudget {
  private delayMs = FIRST_DELAY_MS;
  private deadline: number | undefined;
  private isCancelled = false;
  private readonly cancellation = Promise.withResolvers<void>();

  constructor(
    private readonly clock: RetryClock = systemClock,
    private readonly limitMs = TOTAL_LIMIT_MS,
  ) {}

  static none(): RetryBudget {
    return new RetryBudget(systemClock, 0);
  }

  get cancelled(): boolean {
    return this.isCancelled;
  }

  /** Ends a wait. An attempt that has started goes on, but no other one follows. */
  cancel(): void {
    this.isCancelled = true;
    this.cancellation.resolve();
  }

  /** Waits before another attempt. Resolves to false at once when the limit leaves no time for it. */
  async wait(retryAfterMs: number): Promise<boolean> {
    if (this.isCancelled) return false;
    const now = this.clock.now();
    this.deadline ??= now + this.limitMs;
    const delayMs = Math.max(this.delayMs, retryAfterMs);
    if (now + delayMs > this.deadline) return false;
    this.delayMs = Math.min(this.delayMs * 2, MAX_DELAY_MS);
    await Promise.race([this.clock.sleep(delayMs), this.cancellation.promise]);
    return !this.isCancelled;
  }
}

/** `retryAfterMs` returns null for an error that another attempt cannot change. */
export async function retryTemporary<T, E>(
  budget: RetryBudget,
  attempt: () => Promise<Result<T, E>>,
  retryAfterMs: (error: E) => number | null,
): Promise<Result<T, E>> {
  while (true) {
    const result = await attempt();
    if (result.isErr()) {
      const waitMs = retryAfterMs(result.error);
      if (waitMs !== null && (await budget.wait(waitMs))) continue;
    }
    return result;
  }
}
