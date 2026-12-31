export class Semaphore {
  private active: number;
  private readonly waiters: Array<() => void> = [];
  private readonly reserved: Set<string>;

  /** What `reserved` names runs already, so it holds its place before it asks for it. */
  constructor(
    private readonly limit: number,
    reserved: Iterable<string> = [],
  ) {
    this.reserved = new Set(reserved);
    this.active = this.reserved.size;
  }

  async use<T>(fn: () => Promise<T>, id?: string): Promise<T> {
    const holdsPlace = id !== undefined && this.reserved.delete(id);
    if (!holdsPlace) await this.takePlace();
    return await fn().finally(() => {
      // Hand the slot straight to a waiter so a caller arriving before it resumes cannot take it.
      const next = this.active <= this.limit ? this.waiters.shift() : undefined;
      if (next) next();
      else this.active -= 1;
    });
  }

  private async takePlace(): Promise<void> {
    if (this.active >= this.limit)
      return await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.active += 1;
  }
}
