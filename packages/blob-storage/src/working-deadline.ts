const STEP_MS = 1_000;
const LATE_MS = 100;

/**
 * A limit on the time in which the process could work. After a standstill, timers that are due run before whatever has
 * arrived meanwhile, so a plain timer would give up on a transfer that is complete. A step that ends late counts only
 * with its own length, and never ends the limit.
 */
export class WorkingDeadline implements Disposable {
  readonly ended: Promise<void>;
  readonly #end: () => void;
  #leftMs: number;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    limitMs: number,
    private readonly options: { readonly keepsProcess: boolean } = { keepsProcess: true },
  ) {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.ended = promise;
    this.#end = resolve;
    this.#leftMs = limitMs;
    this.#startStep();
  }

  get hasEnded(): boolean {
    return this.#leftMs <= 0;
  }

  [Symbol.dispose](): void {
    clearTimeout(this.#timer);
  }

  #startStep(): void {
    const stepMs = Math.min(this.#leftMs, STEP_MS);
    const startedAt = Date.now();
    this.#timer = setTimeout(() => this.#endStep(stepMs, Date.now() - startedAt), stepMs);
    if (!this.options.keepsProcess) this.#timer.unref();
  }

  #endStep(stepMs: number, passedMs: number): void {
    const wasLate = passedMs > stepMs + LATE_MS;
    const leftMs = this.#leftMs - (wasLate ? stepMs : Math.max(stepMs, passedMs));
    if (leftMs <= 0 && !wasLate) {
      this.#leftMs = 0;
      return this.#end();
    }
    this.#leftMs = leftMs > 0 ? leftMs : stepMs;
    this.#startStep();
  }
}
