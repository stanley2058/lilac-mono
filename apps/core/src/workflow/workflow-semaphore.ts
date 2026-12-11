export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async use<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active < this.limit) this.active += 1;
    else await new Promise<void>((resolve) => this.waiters.push(resolve));
    return await fn().finally(() => {
      // Hand the slot straight to a waiter so a caller arriving before it resumes cannot take it.
      const next = this.waiters.shift();
      if (next) next();
      else this.active -= 1;
    });
  }
}
