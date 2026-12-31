import type { NativeStoreError, NativeStoreResult } from "@stanley2058/lilac-native-store/store";

/** After this, a transaction that the store has refused gets another attempt. */
export const STORE_RETRY_MS = 5_000;

export function isRefusal(error: NativeStoreError): boolean {
  return error._tag === "NativeStoreFailure" && error.temporary === true;
}

/** Closes the cards that nobody waits for any more, once the store takes it. */
export class LateCloses {
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private isStopped = false;

  add(close: () => NativeStoreResult<void>): void {
    if (this.isStopped) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      close().tapError((error) => {
        if (isRefusal(error)) this.add(close);
      });
    }, STORE_RETRY_MS);
    this.timers.add(timer);
  }

  /** The next start closes the cards that are left. */
  stop(): void {
    this.isStopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }
}
