import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { FocusEvent, KeyboardEvent, PointerEvent, TouchEvent, WheelEvent } from "react";
import type { VirtualItem, Virtualizer } from "@tanstack/react-virtual";
import type { NativeThreadStore } from "@stanley2058/lilac-client";
import { useEventCallback } from "../use-event-callback";
import { useNarrowWorkspace } from "../workspace-breakpoint";
import { clearShift, contentOffset, distanceFromEnd, nativeOffset } from "./scroll-shift";
import { renderedRowStart } from "./timeline-slots";

type TimelineVirtualizer = Virtualizer<HTMLDivElement, HTMLDivElement>;

/**
 * The turn at the reading line when the reader left, and how far into its row the line was. Turns are
 * saved by slot id because a sent turn's render key changes when the thread opens again.
 */
export type SavedPosition = { slotId: string; offset: number };

/**
 * `position` while a thread opens, `follow` while it stays at the bottom, and `read` once the reader
 * leaves the bottom.
 */
export type ScrollMode = "position" | "follow" | "read";

/** Distances up to this are subpixel rounding, not a position above the bottom. */
const END_SLACK = 1;
/** Opening settles in a few renders; the cap only stops a layout that never settles. */
const MAX_POSITION_PASSES = 20;
const LEAVE_END_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);
const EDITABLE = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";

// Memory only, so a reload opens every thread at the bottom. Keying by store forgets evicted threads.
const savedPositions = new WeakMap<NativeThreadStore, SavedPosition>();

export const TIMELINE_PAGE = 10;
const NARROW_OPENING_TURNS = 3;

export function timelinePageStart(
  store: NativeThreadStore,
  ids: readonly string[],
  end: number,
  limit = TIMELINE_PAGE,
): number {
  const start = Math.max(0, end - limit);
  // Leave gaps out until the reader approaches them. A gap can span thousands of turns.
  for (let index = end - 1; index >= start; index--) {
    if (store.get(ids[index]!)?.kind !== "deferred") continue;
    return index === end - 1 ? index : index + 1;
  }
  return start;
}

type Boundary = { store: NativeThreadStore; before?: string };

/** Leave a page of context above an older destination so a jump can land away from the top edge. */
export function timelineTargetStart(
  store: NativeThreadStore,
  ids: readonly string[],
  start: number,
  target: number,
): number {
  if (target < 0 || target >= start) return start;
  return timelinePageStart(store, ids, target + 1);
}

export function timelineStart(
  store: NativeThreadStore,
  ids: readonly string[],
  boundary?: Boundary,
  saved?: SavedPosition,
  narrow = false,
): number {
  if (boundary?.store === store) {
    if (!boundary.before) return 0;
    const index = ids.lastIndexOf(boundary.before);
    if (index >= 0) return index + 1;
  }
  const start = timelinePageStart(
    store,
    ids,
    ids.length,
    narrow ? NARROW_OPENING_TURNS : TIMELINE_PAGE,
  );
  return saved ? timelineTargetStart(store, ids, start, ids.lastIndexOf(saved.slotId)) : start;
}

export function useTimelineWindow(store: NativeThreadStore, storedIds: readonly string[]) {
  // Anchor the boundary to a slot so incoming turns never push the reader's row out of view.
  const [boundary, setBoundary] = useState<Boundary>();
  const narrow = useNarrowWorkspace();
  const first = timelineStart(store, storedIds, boundary, savedPositions.get(store), narrow);
  // A closing reply can fold the first card into an earlier turn without changing the slot IDs.
  const subscribe = useCallback((notify: () => void) => store.subscribe(notify), [store]);
  const snapshot = () => renderedRowStart(store, first);
  const start = useSyncExternalStore(subscribe, snapshot, snapshot);
  const before = storedIds[start - 1];
  if (storedIds.length && (boundary?.store !== store || boundary.before !== before))
    setBoundary({ store, before });
  else if (boundary && !storedIds.length) setBoundary(undefined);
  const showEarlier = useEventCallback(() => {
    if (!start) return;
    const next = timelinePageStart(store, storedIds, start);
    setBoundary({ store, before: storedIds[next - 1] });
  });
  const showTarget = useEventCallback((target: number) => {
    // Resolving a link may have hydrated a gap since the last render.
    const ids = store.slotIds;
    const current = timelineStart(store, ids, boundary, savedPositions.get(store), narrow);
    const next = timelineTargetStart(store, ids, current, target);
    if (next !== current) setBoundary({ store, before: ids[next - 1] });
  });
  return { start, showEarlier, showTarget };
}

export function scrollOutcome(input: {
  mode: "follow" | "read";
  distance: number;
  scrollTop: number;
  /** Where the timeline last placed the bottom. */
  pinnedTop: number;
  dragging: boolean;
  /** The reader started scrolling up from the bottom, and the scroll has not yet passed the slack. */
  leaving: boolean;
}): "follow" | "pin" | "read" {
  if (input.distance <= END_SLACK) return input.leaving ? "read" : "follow";
  if (input.mode === "read") return "read";
  // Editors and focus changes scroll too; only a pointer drag upward is the reader leaving here.
  return input.dragging && input.scrollTop < input.pinnedTop - END_SLACK ? "read" : "pin";
}

/** The header and footer rows are not turns. */
export function readingPosition(
  ids: readonly string[],
  item: Pick<VirtualItem, "index" | "start"> | undefined,
  line: number,
): SavedPosition | undefined {
  const slotId = item ? ids[item.index - 1] : undefined;
  return item && slotId !== undefined ? { slotId, offset: line - item.start } : undefined;
}

export function savedRowIndex(ids: readonly string[], saved: SavedPosition): number {
  const index = ids.indexOf(saved.slotId);
  return index < 0 ? -1 : index + 1;
}

export function restoredOffset(saved: SavedPosition, rowStart: number, readingInset: number) {
  return rowStart + saved.offset - readingInset;
}

type SavedRow = {
  ids: readonly string[];
  saved: SavedPosition | undefined;
  rows: readonly Pick<VirtualItem, "start">[];
  readingInset: number;
};

/** Undefined when nothing was saved, or the saved turn is no longer in the thread. */
function savedOffset({ ids, saved, rows, readingInset }: SavedRow): number | undefined {
  if (!saved) return undefined;
  const row = rows[savedRowIndex(ids, saved)];
  return row && restoredOffset(saved, row.start, readingInset);
}

/** The scroll offset a thread opens at, from row sizes that can still be estimates. */
export function openingOffset({
  totalSize,
  viewportSize,
  ...input
}: SavedRow & {
  totalSize: number;
  viewportSize: number;
}): number {
  const end = Math.max(0, totalSize - viewportSize);
  return Math.min(end, Math.max(0, savedOffset(input) ?? end));
}

/**
 * After a thread switch or a prepend at the bottom, the previous offset can mount rows that
 * immediately disappear and request older history nobody scrolled to.
 */
function primeOffset(
  virtual: TimelineVirtualizer,
  input: Pick<SavedRow, "ids" | "saved" | "readingInset">,
): void {
  if (!virtual.scrollRect) return;
  const totalSize = virtual.getTotalSize();
  virtual.scrollOffset = openingOffset({
    ...input,
    rows: virtual.measurementsCache,
    totalSize,
    viewportSize: virtual.scrollRect.height,
  });
}

/**
 * Opens each thread at the bottom, or where the reader left it earlier in this page session, before
 * the first paint, then keeps the bottom in view until the reader scrolls away from it.
 */
export function useTimelineScroll({
  threadId,
  store,
  virtual,
  viewport,
  readingInset,
  ready,
  ids,
}: {
  threadId: string;
  store: NativeThreadStore;
  virtual: TimelineVirtualizer;
  viewport: HTMLDivElement | null;
  /** The reading line's distance below the top of the viewport. */
  readingInset: number;
  /** The thread's checkpoint and newest turn are loaded. */
  ready: boolean;
  /** The turn slot ids, one per virtual row after the header. */
  ids: readonly string[];
}) {
  const [positioned, setPositioned] = useState<string>();
  const positioning = positioned !== threadId;
  // A draft never becomes ready, so the thread shown before it must position again on return.
  if (positioned !== undefined && positioning) setPositioned(undefined);
  const [settledMode, setSettledMode] = useState<"follow" | "read">("follow");
  if (positioning || settledMode === "follow")
    primeOffset(virtual, {
      ids,
      saved: positioning ? savedPositions.get(store) : undefined,
      readingInset,
    });
  const modeRef = useRef<"follow" | "read">("follow");
  const pinnedTop = useRef(0);
  const dragging = useRef(false);
  // A wheel notch animates from frames under 1px, so its first scroll events still sit at the bottom.
  const leaving = useRef(false);
  const touchY = useRef<number>(undefined);
  const opening = useRef<{
    threadId: string;
    saved: SavedPosition | undefined;
    passes: number;
    state?: string;
  }>(undefined);
  const [, rerender] = useReducer((count: number) => count + 1, 0);

  const currentMode = useEventCallback((): ScrollMode =>
    positioning ? "position" : modeRef.current,
  );
  const setMode = useEventCallback((next: "follow" | "read") => {
    modeRef.current = next;
    setSettledMode(next);
    if (next !== "follow") return;
    leaving.current = false;
    savedPositions.delete(store);
  });
  const place = useEventCallback((element: HTMLDivElement, offset?: number) => {
    clearShift(element);
    element.scrollTop = nativeOffset(
      element,
      offset ?? element.scrollHeight - element.clientHeight,
    );
    // The scroll event arrives after paint; the next render should already use the new offset.
    virtual.scrollOffset = contentOffset(element);
    pinnedTop.current = virtual.scrollOffset;
  });
  const pin = useEventCallback(() => {
    if (!viewport || currentMode() !== "follow") return;
    if (distanceFromEnd(viewport) > 0) place(viewport);
    else pinnedTop.current = contentOffset(viewport);
  });
  const follow = useEventCallback(() => {
    if (modeRef.current !== "follow") setMode("follow");
    pin();
  });
  const positionAgain = useEventCallback((state: string) => {
    if (!opening.current) return;
    opening.current.state = state;
    opening.current.passes++;
    rerender();
  });

  useLayoutEffect(() => {
    if (!positioning || !viewport) return;
    if (opening.current?.threadId !== threadId)
      opening.current = { threadId, saved: savedPositions.get(store), passes: 0 };
    if (!ready) {
      place(viewport);
      return;
    }
    const { saved } = opening.current;
    const restored = savedOffset({ ids, saved, rows: virtual.measurementsCache, readingInset });
    place(viewport, restored);
    // Rendering the rows at the new offset measures them, which can move the target again.
    const state = [
      viewport.scrollTop,
      viewport.scrollHeight,
      readingInset,
      ...virtual.getVirtualItems().map((item) => item.key),
    ].join();
    if (state !== opening.current.state && opening.current.passes < MAX_POSITION_PASSES) {
      positionAgain(state);
      return;
    }
    opening.current = undefined;
    setMode(restored === undefined ? "follow" : "read");
    setPositioned(threadId);
  });

  useLayoutEffect(() => {
    pin();
  });

  useLayoutEffect(() => {
    if (!viewport) return;
    const observer = new ResizeObserver(() => pin());
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [viewport, pin]);

  useEffect(() => {
    const release = () => {
      dragging.current = false;
    };
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
    };
  }, []);

  const leaveEnd = useEventCallback(() => {
    // One step can reach the top before its wheel event arrives, so `scrollTop` cannot tell a short thread.
    if (currentMode() !== "follow" || pinnedTop.current <= 0) return;
    setMode("read");
    leaving.current = true;
  });

  const onScroll = useEventCallback(() => {
    if (!viewport || currentMode() === "position") return;
    const distance = distanceFromEnd(viewport);
    if (distance > END_SLACK) leaving.current = false;
    const outcome = scrollOutcome({
      mode: modeRef.current,
      distance,
      scrollTop: contentOffset(viewport),
      pinnedTop: pinnedTop.current,
      dragging: dragging.current,
      leaving: leaving.current,
    });
    if (outcome !== "read") {
      follow();
      return;
    }
    if (modeRef.current !== "read") setMode("read");
    const line = contentOffset(viewport) + readingInset;
    const position = readingPosition(ids, virtual.getVirtualItemForOffset(line), line);
    if (position) savedPositions.set(store, position);
  });

  // Wheel and key scrolling animate, so leaving before the first frame keeps a pin from cancelling it.
  const onWheel = useEventCallback((event: Pick<WheelEvent, "deltaY">) => {
    if (event.deltaY < 0) leaveEnd();
  });
  const onKeyDown = useEventCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.target.closest(EDITABLE)) return;
    if (LEAVE_END_KEYS.has(event.key) || (event.key === " " && event.shiftKey)) leaveEnd();
  });
  const onTouchStart = useEventCallback((event: TouchEvent<HTMLDivElement>) => {
    touchY.current = event.touches[0]?.clientY;
  });
  const onTouchMove = useEventCallback((event: TouchEvent<HTMLDivElement>) => {
    const y = event.touches[0]?.clientY;
    if (y !== undefined && touchY.current !== undefined && y > touchY.current) leaveEnd();
    touchY.current = y;
  });
  const onPointerDown = useEventCallback((event: PointerEvent<HTMLDivElement>) => {
    // A selection drag past the edge scrolls the conversation; one inside the composer scrolls the composer.
    if (event.target instanceof Element && !event.target.closest(EDITABLE)) dragging.current = true;
  });
  const onFocus = useEventCallback((event: FocusEvent<HTMLDivElement>) => {
    const target = event.target;
    if (target.closest("[data-timeline-canvas]") && target.matches(":focus-visible")) leaveEnd();
  });

  const stopFollowing = useEventCallback(() => {
    if (currentMode() === "follow") setMode("read");
  });
  const followEnd = useEventCallback(() => {
    if (currentMode() !== "position") follow();
  });

  const onScrollEnd = useEventCallback(() => {
    if (!leaving.current) return;
    leaving.current = false;
    // A scroll too short to pass the slack ends at the bottom, which the reader still follows.
    if (viewport && distanceFromEnd(viewport) <= END_SLACK) followEnd();
  });

  return {
    positioning,
    mode: positioning ? ("position" as const) : settledMode,
    currentMode,
    handlers: {
      onScroll,
      onScrollEnd,
      onWheel,
      onKeyDown,
      onTouchStart,
      onTouchMove,
      onPointerDown,
      onFocus,
    },
    stopFollowing,
    followEnd,
  };
}
