import { Result, type Result as ResultType } from "better-result";

import { settlePromiseResult, settleSyncResult } from "./runtime-utils";

export type ResponsesRetirementReason =
  | "acquisition_aborted"
  | "idle_expired"
  | "lease_released"
  | "pool_closed"
  | "settings_changed"
  | "unhealthy";

export type ResponsesConnectionLease<Connection> = {
  readonly connection: Connection;
  readonly connectionId: number;
  /** Whether this lease holds the reusable connection. Other leases own a connection for one use. */
  readonly pooled: boolean;
  readonly reused: boolean;
  release(options: { reusable: boolean }): void;
};

export type ResponsesConnectionPoolOptions<Connection, Failure> = {
  readonly idleTimeoutMs: number;
  readonly afterClose: "refuse" | "reopen";
  /** What a request gets when its connection opened but close() or its own abort came first. */
  readonly openedAfterAbort: "failure" | "lease";
  readonly closeReason?: Error;
  isOpen(connection: Connection): boolean;
  /** Closes a connection that the pool has already forgotten. */
  retire(connection: Connection, reason: ResponsesRetirementReason): void;
  /** The failure of a request that the pool ends itself, because it closed or the request was aborted. */
  unavailable(): Failure;
  readonly scheduleIdleClose?: (close: () => void, milliseconds: number) => () => void;
};

/** Keeps one reusable connection, and opens a dedicated one for each request while that is busy. */
export function createResponsesConnectionPool<Connection, Failure>(
  options: ResponsesConnectionPoolOptions<Connection, Failure>,
) {
  type Entry = { readonly id: number; readonly key: string; readonly connection: Connection };
  const entries = new Set<Entry>();
  const opening = new Set<AbortController>();
  let nextId = 0;
  let reusable: Entry | undefined;
  let holder: symbol | undefined;
  let closed = false;
  let cancelIdleClose: (() => void) | undefined;

  function clearIdleClose(): void {
    cancelIdleClose?.();
    cancelIdleClose = undefined;
  }

  function retire(entry: Entry, reason: ResponsesRetirementReason): void {
    if (!entries.delete(entry)) return;
    if (reusable === entry) reusable = undefined;
    options.retire(entry.connection, reason);
  }

  function scheduleIdleClose(entry: Entry): void {
    clearIdleClose();
    if (options.idleTimeoutMs <= 0) {
      retire(entry, "idle_expired");
      return;
    }
    cancelIdleClose = (options.scheduleIdleClose ?? scheduleTimer)(() => {
      cancelIdleClose = undefined;
      if (holder === undefined) retire(entry, "idle_expired");
    }, options.idleTimeoutMs);
  }

  async function acquire(request: {
    readonly key: string;
    readonly signal?: AbortSignal;
    open(
      signal: AbortSignal,
      details: { readonly connectionId: number; readonly pooled: boolean },
    ): Promise<ResultType<Connection, Failure>>;
  }): Promise<ResultType<ResponsesConnectionLease<Connection>, Failure>> {
    if (closed) return Result.err(options.unavailable());
    const token = Symbol("lease");
    const pooled = holder === undefined;
    if (pooled) {
      holder = token;
      clearIdleClose();
    }
    const freeSlot = () => {
      if (holder === token) holder = undefined;
    };
    let released = false;
    const lease = (entry: Entry, reused: boolean): ResponsesConnectionLease<Connection> => ({
      connection: entry.connection,
      connectionId: entry.id,
      pooled: holder === token,
      reused,
      release({ reusable: reuse }) {
        if (released) return;
        released = true;
        freeSlot();
        if (reuse && entry === reusable) scheduleIdleClose(entry);
        else retire(entry, "lease_released");
      },
    });

    const previous = pooled ? reusable : undefined;
    const matches = previous?.key === request.key;
    if (previous && matches && options.isOpen(previous.connection))
      return Result.ok(lease(previous, true));

    const connectionId = ++nextId;
    const controller = new AbortController();
    opening.add(controller);
    const signal = request.signal
      ? AbortSignal.any([request.signal, controller.signal])
      : controller.signal;
    const settled = await settlePromiseResult(async () => {
      if (previous) retire(previous, matches ? "unhealthy" : "settings_changed");
      return await request.open(signal, { connectionId, pooled });
    });
    opening.delete(controller);
    if (settled.kind !== "value") {
      freeSlot();
      throw settled.kind === "panic" ? settled.panic : settled.restoreCause();
    }
    const opened = settled.value;
    if (opened.isErr()) {
      freeSlot();
      return Result.err(opened.error);
    }
    const entry: Entry = { id: connectionId, key: request.key, connection: opened.value };
    entries.add(entry);
    if (signal.aborted && options.openedAfterAbort === "failure") {
      freeSlot();
      retire(entry, "acquisition_aborted");
      return Result.err(options.unavailable());
    }
    if (holder === token) reusable = entry;
    return Result.ok(lease(entry, false));
  }

  function close(): void {
    closed = options.afterClose === "refuse";
    clearIdleClose();
    holder = undefined;
    for (const controller of opening) controller.abort(options.closeReason);
    opening.clear();
    const outcomes = [...entries].map((entry) =>
      settleSyncResult(() => retire(entry, "pool_closed")),
    );
    for (const outcome of outcomes) if (outcome.kind === "panic") throw outcome.panic;
  }

  return { acquire, close };
}

function scheduleTimer(close: () => void, milliseconds: number): () => void {
  const timer = setTimeout(close, milliseconds);
  timer.unref();
  return () => clearTimeout(timer);
}
