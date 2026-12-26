import {
  isWorkflowPost,
  joinMessageTurns,
  lastTurnMessageTime,
  workflowPostsDuring,
} from "../message-grouping";
import { useMemo, useSyncExternalStore } from "react";
import type { NativeThreadStore } from "@stanley2058/lilac-client";
import { type ReadyTurnSlot, type TurnSlot } from "@stanley2058/lilac-client-protocol";
import { cancelNotification, notifyBeforePaint } from "../frame-updates";

/**
 * An unsettled turn can change many times before the page paints, so those changes are joined. Core
 * keeps the turn of a message `pending` while its answer streams.
 */
export function subscribeSlotPaints(
  store: NativeThreadStore,
  slotId: string,
  listener: () => void,
): () => void {
  const stop = store.subscribeSlot(slotId, () => {
    const slot = store.get(slotId);
    if (slot?.kind === "ready" && (slot.state === "pending" || slot.state === "running")) {
      notifyBeforePaint(listener);
      return;
    }
    listener();
  });
  return () => {
    stop();
    cancelNotification(listener);
  };
}

export function useSlot(store: NativeThreadStore, slotId: string | undefined) {
  const subscribe = (listener: () => void) =>
    slotId ? subscribeSlotPaints(store, slotId, listener) : () => {};
  const snapshot = () => (slotId ? store.get(slotId) : undefined);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
export function turnTime(slot: TurnSlot | undefined): number | undefined {
  if (slot?.kind !== "ready") return undefined;
  return (
    slot.messages.find((message) => message.role === "user")?.metadata?.createdAt ??
    slot.messages[0]?.metadata?.createdAt ??
    slot.startedAt
  );
}
export function useSlotTime(store: NativeThreadStore, slotId: string | undefined) {
  const subscribe = (listener: () => void) =>
    slotId ? store.subscribeSlot(slotId, listener) : () => {};
  const snapshot = () => (slotId ? lastTurnMessageTime(store.get(slotId)) : undefined);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
export function useJoinedTurns(
  store: NativeThreadStore,
  leftId: string | undefined,
  rightId: string | undefined,
  contextStart: number | null | undefined,
  gapMs: number | undefined,
) {
  const subscribe = (listener: () => void) => {
    const left = leftId ? store.subscribeSlot(leftId, listener) : () => {};
    const right = rightId ? store.subscribeSlot(rightId, listener) : () => {};
    return () => {
      left();
      right();
    };
  };
  const snapshot = () =>
    joinMessageTurns(
      leftId ? store.get(leftId) : undefined,
      rightId ? store.get(rightId) : undefined,
      contextStart,
      gapMs,
    );
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
export type TurnPosts = {
  posts: readonly ReadyTurnSlot[];
  folded: boolean;
  previous?: string;
  next?: string;
};
export const noPosts: TurnPosts = { posts: [], folded: false };
export const foldedPost: TurnPosts = { posts: [], folded: true };

/** Workflow cards fold into the turn that posted them, so their own rows render nothing. */
export function useTurnPosts(
  store: NativeThreadStore,
  slotId: string,
  previousId: string | undefined,
  nextId: string | undefined,
): TurnPosts {
  const subscribe = (listener: () => void) => store.subscribe(() => listener());
  const key = () => turnPostsKey(store, slotId, previousId, nextId);
  const snapshot = useSyncExternalStore(subscribe, key, key);
  return useMemo(() => {
    if (!snapshot) return noPosts;
    if (snapshot === "folded") return foldedPost;
    const { ids, previous, next } = JSON.parse(snapshot) as {
      ids: string[];
      previous: string | null;
      next: string | null;
    };
    const posts = ids.flatMap((id) => {
      const slot = store.get(id);
      return slot?.kind === "ready" ? [slot] : [];
    });
    return { posts, folded: false, previous: previous ?? undefined, next: next ?? undefined };
  }, [snapshot, store]);
}

function postsAfter(store: NativeThreadStore, from: number) {
  const slots: TurnSlot[] = [];
  for (let at = from; at < store.size; at++) {
    const slot = store.at(at);
    if (!isWorkflowPost(slot)) break;
    slots.push(slot!);
  }
  return slots;
}

function ownerBefore(store: NativeThreadStore, at: number) {
  let owner = at - 1;
  while (owner >= 0 && isWorkflowPost(store.at(owner))) owner--;
  if (owner < 0) return undefined;
  return { owner, folded: workflowPostsDuring(store.at(owner), postsAfter(store, owner + 1)) };
}

/** Page boundaries and jumps must include the row that actually renders a folded card. */
export function renderedRowStart(store: NativeThreadStore, index: number): number {
  if (index <= 0 || !isWorkflowPost(store.at(index))) return index;
  const before = ownerBefore(store, index);
  return before?.folded.includes(store.slotIds[index]!) ? before.owner : index;
}

export function renderedRowIndex(store: NativeThreadStore, slotId: string): number {
  return renderedRowStart(store, store.slotIds.indexOf(slotId));
}

// The key carries revisions so a card's progress updates still rerender the turn that shows it.
export function turnPostsKey(
  store: NativeThreadStore,
  slotId: string,
  previousId: string | undefined,
  nextId: string | undefined,
): string {
  const post = isWorkflowPost(store.get(slotId));
  const afterPost = isWorkflowPost(previousId ? store.get(previousId) : undefined);
  // Most rows have no workflow card beside them; skip the scan of the whole thread.
  if (!post && !afterPost && !isWorkflowPost(nextId ? store.get(nextId) : undefined)) return "";
  const ids = store.slotIds;
  const index = ids.indexOf(slotId);
  if (index < 0) return "";
  const before = post || afterPost ? ownerBefore(store, index) : undefined;
  if (post && before?.folded.includes(slotId)) return "folded";
  // Only when every card between them folded does this row sit directly after the owner.
  const previous =
    before && before.folded.length === index - 1 - before.owner ? ids[before.owner]! : null;
  const posts = post ? [] : workflowPostsDuring(store.get(slotId), postsAfter(store, index + 1));
  if (!posts.length && !previous) return "";
  return JSON.stringify({
    ids: posts,
    revisions: posts.map((id) => store.getVersioned(id)?.revision),
    previous,
    next: posts.length ? (ids[index + 1 + posts.length] ?? null) : (nextId ?? null),
  });
}

export function startsNewDay(previous: number, next: number): boolean {
  return new Date(previous).toDateString() !== new Date(next).toDateString();
}
export function useSlotIds(store: NativeThreadStore) {
  const subscribe = (listener: () => void) =>
    store.subscribe((change) => {
      if (change.structure) listener();
    });
  const snapshot = () => store.slotIds;
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
