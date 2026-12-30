import { replaceEqualDeep } from "@tanstack/react-query";
import { createStore } from "zustand/vanilla";
import type { NativeClient } from "@stanley2058/lilac-client";
import type { NativeThread } from "@stanley2058/lilac-client-protocol";

export type ThreadMetadataStore = ReturnType<typeof createThreadMetadataStore>;

export function threadHeaderDetails(thread: NativeThread | undefined) {
  if (!thread) return;
  return {
    id: thread.id,
    kind: thread.kind,
    title: thread.title,
    archived: thread.archived,
    hasActiveSchedule: thread.hasActiveSchedule,
    starterId: thread.starterId,
    canEdit: thread.capabilities.edit,
    canShare: thread.capabilities.share,
  };
}

/** A list page can arrive after a live update. */
export function newerThread(current: NativeThread | undefined, next: NativeThread): NativeThread {
  if (!current) return next;
  if (next.revision !== current.revision) return next.revision > current.revision ? next : current;
  return next.updatedAt >= current.updatedAt ? next : current;
}

export function mergeThread(current: NativeThread | undefined, next: NativeThread): NativeThread {
  if (!current || current === next) return next;
  if (current.revision !== next.revision || current.updatedAt !== next.updatedAt)
    return newerThread(current, next);
  // The catalog and the open thread can report the same update. Viewer state can change
  // without a new revision, so only reuse the record when every field still matches.
  return replaceEqualDeep(current, next);
}

/**
 * Lists keep their own order and membership but render each conversation from here, so a rename or
 * status change shows everywhere.
 */
export function createThreadMetadataStore(initial: readonly NativeThread[] = []) {
  const store = createStore<{
    threads: ReadonlyMap<string, NativeThread>;
    /** The archive page or the bootstrap list shown while the sidebar connects. */
    listed: readonly NativeThread[];
    setListed: (update: (current: readonly NativeThread[]) => readonly NativeThread[]) => void;
    put: (threads: readonly NativeThread[]) => void;
    remove: (threadId: string) => void;
  }>((set, get) => ({
    threads: new Map(initial.map((thread) => [thread.id, thread])),
    listed: initial,
    setListed: (update) => {
      const current = get().listed;
      const listed = update(current);
      if (listed !== current) set({ listed });
    },
    put: (threads) => {
      const current = get().threads;
      let changed: Map<string, NativeThread> | undefined;
      for (const thread of threads) {
        const known = (changed ?? current).get(thread.id);
        const next = mergeThread(known, thread);
        if (next === known) continue;
        changed ??= new Map(current);
        changed.set(thread.id, next);
      }
      if (changed) set({ threads: changed });
    },
    remove: (threadId) => {
      if (!get().threads.has(threadId)) return;
      const threads = new Map(get().threads);
      threads.delete(threadId);
      set({ threads });
    },
  }));
  return store;
}

export function followClientThreads(
  store: ThreadMetadataStore,
  client: Pick<NativeClient, "subscribe">,
) {
  return client.subscribe((event) => {
    if (event.kind === "thread") store.getState().put([event.thread]);
    if (event.kind === "bootstrap") store.getState().put(event.bootstrap.threads.items);
    if (event.kind === "removed") store.getState().remove(event.threadId);
  });
}
