import { useEffect, useRef, useState } from "react";
import type { VirtualItem, Virtualizer } from "@tanstack/react-virtual";
import type { TurnSlot } from "@stanley2058/lilac-client-protocol";
import { useEventCallback } from "../use-event-callback";
import type { ScrollMode } from "./use-timeline-scroll";

const LOAD_VIEWPORTS = 2;

export function historyLoadTop(offset: number, height: number): number {
  return offset - height * LOAD_VIEWPORTS;
}

/** Mounting a turn to measure it costs a frame, so only the turns the reader reaches next get it. */
const MEASURE_VIEWPORTS = 5;

/**
 * The rows above `before` to mount next: the nearest one without a real height, and the nearest
 * history that still has to load. The search ends there, because what lies past it is unknown.
 */
export function lookaheadRows(input: {
  before: number;
  items: readonly Pick<VirtualItem, "end">[];
  loadTop: number;
  measureTop: number;
  kind: (index: number) => TurnSlot["kind"] | undefined;
  measured: (index: number) => boolean;
}): number[] {
  let unmeasured: number | undefined;
  for (let index = input.before - 1; index > 0; index--) {
    const end = input.items[index]?.end ?? 0;
    if (end < Math.min(input.loadTop, input.measureTop)) break;
    const kind = input.kind(index);
    if (kind === "deferred") {
      if (end < input.loadTop) break;
      return unmeasured === undefined ? [index] : [index, unmeasured];
    }
    if (unmeasured !== undefined || kind !== "ready" || end < input.measureTop) continue;
    if (!input.measured(index)) unmeasured = index;
  }
  return unmeasured === undefined ? [] : [unmeasured];
}

/**
 * Mounts rows above the screen ahead of the reader: the placeholder of unloaded history, which starts
 * its request, and one turn a frame to learn its height. A row stays only until that is done.
 */
export function useRowLookahead({
  virtual,
  viewport,
  currentMode,
  ids,
  kind,
  onNearStart,
}: {
  virtual: Virtualizer<HTMLDivElement, HTMLDivElement>;
  viewport: HTMLDivElement | null;
  currentMode: () => ScrollMode;
  onNearStart: (gap?: string) => void;
  ids: readonly string[];
  kind: (index: number) => TurnSlot["kind"] | undefined;
}) {
  const [lookahead, setLookahead] = useState<{ ids: readonly string[]; indexes: number[] }>();
  // A prepend changes the row numbers. Discard the old selection until the next frame.
  const indexes = lookahead?.ids === ids ? lookahead.indexes : [];
  const measured = useRef(new Set<VirtualItem["key"]>());
  const width = useRef(0);
  const frame = useRef(0);

  // iOS may defer animation frames during a flick. Start the request on the scroll event,
  // independently of when the virtualizer mounts the placeholder.
  const requested = useRef<readonly string[]>(undefined);
  const checkStart = useEventCallback(() => {
    if (!viewport || currentMode() !== "read" || !ids.length || requested.current === ids) return;
    const gap = kind(1) === "deferred";
    const edge = gap ? (virtual.measurementsCache[1]?.end ?? 0) : 0;
    if (historyLoadTop(virtual.scrollOffset ?? 0, viewport.clientHeight) > edge) return;
    requested.current = ids;
    onNearStart(gap ? ids[0] : undefined);
  });
  const advance = useEventCallback(() => {
    frame.current = 0;
    if (!viewport) return;
    // Text wraps differently at another width, so every known height is out of date.
    if (width.current !== viewport.clientWidth) measured.current.clear();
    width.current = viewport.clientWidth;
    const offset = virtual.scrollOffset ?? 0;
    const loadTop = historyLoadTop(offset, viewport.clientHeight);
    const reading = currentMode() === "read";
    checkStart();
    const next = reading
      ? lookaheadRows({
          before: virtual.range?.startIndex ?? 0,
          items: virtual.measurementsCache,
          loadTop,
          measureTop: offset - viewport.clientHeight * MEASURE_VIEWPORTS,
          kind,
          measured: (index) => measured.current.has(virtual.options.getItemKey(index)),
        })
      : [];
    if (next.length !== indexes.length || next.some((index, i) => index !== indexes[i]))
      setLookahead({ ids, indexes: next });
  });
  const schedule = useEventCallback(() => {
    if (!frame.current) frame.current = requestAnimationFrame(advance);
  });
  useEffect(schedule);
  // A single tall turn can span the threshold without changing the virtualizer's visible range.
  useEffect(() => {
    if (!viewport) return;
    const onScroll = () => {
      checkStart();
      schedule();
    };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    return () => viewport.removeEventListener("scroll", onScroll);
  }, [viewport, checkStart, schedule]);
  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    },
    [],
  );

  const onMeasure = useEventCallback((index: number) => {
    const key = virtual.options.getItemKey(index);
    if (measured.current.has(key)) return;
    measured.current.add(key);
    // A height that matched the estimate causes no render, which would leave the next row waiting.
    schedule();
  });
  return { indexes, onMeasure };
}
