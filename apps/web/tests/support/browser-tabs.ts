import type { IDBFactory } from "fake-indexeddb";
import { WebNativeCache } from "../../src/cache";

type Waiter = { name: string; tab: symbol; grant: () => void };

/** Tabs of one browser: they share a database and Web Locks, and closing one frees its locks. */
export class BrowserTabs {
  private readonly held = new Map<string, symbol>();
  private waiting: Waiter[] = [];
  constructor(private readonly factory: IDBFactory) {}

  open(options: { draftWriteDelayMs?: number } = {}) {
    const tab = Symbol("tab");
    const request = async (
      name: string,
      ...rest: [LockGrantedCallback<unknown>] | [LockOptions, LockGrantedCallback<unknown>]
    ) => {
      const [lockOptions, callback] = rest.length === 1 ? [{}, rest[0]] : rest;
      if (this.held.has(name) && lockOptions.ifAvailable) return callback(null);
      if (this.held.has(name)) {
        const granted = Promise.withResolvers<void>();
        this.waiting.push({ name, tab, grant: granted.resolve });
        lockOptions.signal?.addEventListener("abort", () =>
          granted.reject(lockOptions.signal?.reason),
        );
        await granted.promise;
      }
      this.held.set(name, tab);
      const result = await callback({ name, mode: "exclusive" });
      this.release(name);
      return result;
    };
    const cache = new WebNativeCache({
      indexedDB: this.factory,
      draftWriteDelayMs: 0,
      ...options,
      locks: { request: request as LockManager["request"] },
    });
    return {
      cache,
      close: () => {
        cache.close();
        this.waiting = this.waiting.filter((waiter) => waiter.tab !== tab);
        for (const [name, owner] of this.held) if (owner === tab) this.release(name);
      },
    };
  }
  private release(name: string) {
    this.held.delete(name);
    const index = this.waiting.findIndex((waiter) => waiter.name === name);
    if (index >= 0) this.waiting.splice(index, 1)[0]?.grant();
  }
}
