import { Panic, Result, TaggedError, type Result as ResultType } from "better-result";

import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import type { ConversationThreadRepairKind } from "./thread-store";

const DEFAULT_DEBOUNCE_MS = 100;

export type ThreadMaterializerScheduler = (task: () => void, delayMs: number) => () => void;

export type ThreadMaterializerErrorContext =
  | { operation: "list-channels" }
  | {
      operation: "repair-channel";
      channelId: string;
      kind: ConversationThreadRepairKind;
    };

export class ThreadMaterializerOperationFailed extends TaggedError(
  "ThreadMaterializerOperationFailed",
)<{
  readonly operation:
    | "list-channels"
    | "repair-channel"
    | "worker-crashed"
    | "worker-protocol"
    | "worker-stopped"
    | "worker-watchdog";
  readonly message: string;
}> {}

export type ThreadMaterializer = {
  markDirty(
    input:
      | { channelId: string; kind: "topology" }
      | { channelId: string; kind: "content"; messageId: string },
  ): void;
  markAllDirty(): void;
  /** Waits for the work that is there now, not for work that arrives meanwhile. */
  flush(): Promise<void>;
  waitUntilIdle(): Promise<void>;
  hasIncompleteWork(): boolean;
  stop(): Promise<void>;
};

type ChannelRepair = {
  kind: ConversationThreadRepairKind;
  messageIds: ReadonlySet<string>;
};

type DirtyChannel = ChannelRepair & { readonly attempted: PromiseWithResolvers<void> };

function defaultScheduler(task: () => void, delayMs: number): () => void {
  const timer = setTimeout(task, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

async function captureMaterializerOperation<T>(
  run: () => Promise<T>,
): Promise<ResultType<T, ThreadMaterializerOperationFailed>> {
  const [settled] = await Promise.allSettled([run()]);
  if (settled.status === "fulfilled") return Result.ok(settled.value);
  if (ThreadMaterializerOperationFailed.is(settled.reason)) return Result.err(settled.reason);
  if (settled.reason instanceof Error) return adaptToolResultToHost(Result.err(settled.reason));
  return adaptToolResultToHost(
    Result.err(
      new Panic({ message: "Conversation thread materializer defect", cause: settled.reason }),
    ),
  );
}

export function createThreadMaterializer(params: {
  repairChannel: (
    input:
      | { channelId: string; kind: "topology" }
      | { channelId: string; kind: "content"; messageIds: readonly string[] },
  ) => Promise<void>;
  listChannelIds: () => Promise<readonly string[]>;
  debounceMs?: number;
  schedule?: ThreadMaterializerScheduler;
  onError?: (error: Error, context: ThreadMaterializerErrorContext) => void;
}): ThreadMaterializer {
  const debounceMs = params.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const schedule = params.schedule ?? defaultScheduler;
  const dirtyChannels = new Map<string, DirtyChannel>();
  const retries = new Map<
    string,
    { repair: ChannelRepair; attempts: number; cancel: () => void }
  >();
  const listingTasks = new Set<Promise<void>>();
  let accepting = true;
  let listingFailed = false;
  let cancelScheduledDrain: (() => void) | null = null;
  let drainPromise: Promise<void> | null = null;
  let repairing: DirtyChannel | null = null;
  let stopPromise: Promise<void> | null = null;

  const reportError = (error: Error, context: ThreadMaterializerErrorContext) => {
    params.onError?.(error, context);
  };

  const cancelDebounce = () => {
    cancelScheduledDrain?.();
    cancelScheduledDrain = null;
  };

  const drain = async () => {
    while (dirtyChannels.size > 0) {
      const first = dirtyChannels.entries().next();
      if (first.done) return;

      const [channelId, repair] = first.value;
      dirtyChannels.delete(channelId);
      repairing = repair;
      const repaired = await captureMaterializerOperation(() =>
        params.repairChannel(
          repair.kind === "topology"
            ? { channelId, kind: "topology" }
            : { channelId, kind: "content", messageIds: [...repair.messageIds] },
        ),
      );
      const finishRepair = repaired.match<() => void>({
        ok: () => () => {
          retries.get(channelId)?.cancel();
          retries.delete(channelId);
        },
        err: (error) => () => {
          reportError(error, { operation: "repair-channel", channelId, kind: repair.kind });
          if (!accepting) return;
          const previous = retries.get(channelId);
          previous?.cancel();
          const attempts = (previous?.attempts ?? 0) + 1;
          const pending = dirtyChannels.get(channelId);
          dirtyChannels.delete(channelId);
          pending?.attempted.resolve();
          const combined: ChannelRepair = {
            kind:
              repair.kind === "topology" || pending?.kind === "topology" ? "topology" : "content",
            messageIds: new Set([...repair.messageIds, ...(pending?.messageIds ?? [])]),
          };
          const cancel = schedule(
            () => {
              if (!accepting) return;
              dirtyChannels.set(channelId, { ...combined, attempted: Promise.withResolvers() });
              void startDrain();
            },
            Math.min(30_000, 1000 * 2 ** Math.min(attempts - 1, 5)),
          );
          retries.set(channelId, { repair: combined, attempts, cancel });
        },
      });
      finishRepair();
      repairing = null;
      repair.attempted.resolve();
    }
  };

  const startDrain = (): Promise<void> => {
    cancelDebounce();
    if (drainPromise) return drainPromise;

    drainPromise = drain().finally(() => {
      drainPromise = null;
      repairing = null;
      if (dirtyChannels.size > 0) scheduleDrain();
    });
    void Promise.allSettled([drainPromise]);
    return drainPromise;
  };

  function scheduleDrain(): void {
    if (drainPromise) return;
    cancelDebounce();
    cancelScheduledDrain = schedule(() => {
      cancelScheduledDrain = null;
      void startDrain();
    }, debounceMs);
  }

  const enqueueDirty = (
    input:
      | { channelId: string; kind: "topology" }
      | { channelId: string; kind: "content"; messageId: string },
  ) => {
    const channelId = input.channelId.trim();
    if (!channelId) return;

    const retry = retries.get(channelId);
    const dirty = dirtyChannels.get(channelId);
    const current = dirty ?? retry?.repair;
    retry?.cancel();
    const kind = current?.kind === "topology" || input.kind === "topology" ? "topology" : "content";
    const messageIds = new Set(kind === "content" ? current?.messageIds : []);
    if (kind === "content" && input.kind === "content") {
      const messageId = input.messageId.trim();
      if (!messageId) return;
      messageIds.add(messageId);
    }
    dirtyChannels.set(channelId, {
      kind,
      messageIds,
      attempted: dirty?.attempted ?? Promise.withResolvers(),
    });
    scheduleDrain();
  };

  const flush = async () => {
    if (listingTasks.size > 0) await Promise.all(listingTasks);
    const repairs = [...(repairing ? [repairing] : []), ...dirtyChannels.values()];
    let attempted = false;
    const attempts = Promise.all(repairs.map((repair) => repair.attempted.promise)).then(() => {
      attempted = true;
    });
    // A drain that is just ending does not take the new work.
    while (!attempted) await Promise.race([startDrain(), attempts]);
    if (!repairing && dirtyChannels.size === 0) await startDrain();
  };

  const waitUntilIdle = async () => {
    cancelDebounce();
    while (true) {
      const currentListings = [...listingTasks];
      if (currentListings.length > 0) await Promise.all(currentListings);
      await startDrain();
      if (listingTasks.size === 0 && dirtyChannels.size === 0) return;
    }
  };

  return {
    markDirty(input) {
      if (!accepting) return;
      enqueueDirty(input);
    },
    markAllDirty() {
      if (!accepting) return;

      let listingTask: Promise<void>;
      listingTask = (async () => {
        const listed = await captureMaterializerOperation(params.listChannelIds);
        const finishListing = listed.match<() => void>({
          err: (error) => () => {
            listingFailed = true;
            reportError(error, { operation: "list-channels" });
          },
          ok: (channelIds) => () => {
            listingFailed = false;
            for (const channelId of channelIds) {
              enqueueDirty({ channelId, kind: "topology" });
            }
          },
        });
        finishListing();
      })().finally(() => {
        listingTasks.delete(listingTask);
      });
      listingTasks.add(listingTask);
    },
    flush,
    waitUntilIdle,
    hasIncompleteWork() {
      return (
        !accepting ||
        drainPromise !== null ||
        listingFailed ||
        listingTasks.size > 0 ||
        dirtyChannels.size > 0 ||
        retries.size > 0
      );
    },
    stop() {
      if (stopPromise) return stopPromise;
      accepting = false;
      for (const retry of retries.values()) retry.cancel();
      retries.clear();
      stopPromise = waitUntilIdle();
      return stopPromise;
    },
  };
}
