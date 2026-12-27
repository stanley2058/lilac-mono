import { useEffect, useInsertionEffect, useLayoutEffect, useReducer, useRef } from "react";
import { flushSync } from "react-dom";
import type { Range, VirtualItem, Virtualizer } from "@tanstack/react-virtual";
import { useEventCallback } from "../use-event-callback";
import {
  absorbRowChange,
  accountForHiddenGrowth,
  adjustFromBottom,
  absorbWhileScrolling,
  contentOffset,
  holdRoom,
  makeRoomForAdjustment,
  releaseRoom,
} from "./scroll-shift";
import type { ShiftViewport } from "./scroll-shift";
import type { ScrollMode } from "./use-timeline-scroll";

type TimelineVirtualizer = Virtualizer<HTMLDivElement, HTMLDivElement>;
type Key = VirtualItem["key"];

type ReadingAnchor = {
  key: Key;
  /** The row's offset in the list, kept current through compensated size changes. */
  start: number;
  /** The block at the reading line, and its offset inside the row. */
  block: HTMLElement | undefined;
  inset: number;
};

/** Rows this far past the screen stay mounted, so their heights settle before the reader arrives. */
const BUFFER_VIEWPORTS = 1.5;
const ATOMIC_BLOCKS = "pre, table, svg, iframe, img";

export function bufferedRange(
  range: Range,
  items: readonly { start: number; end: number }[],
  offset: number,
  size: number,
): Range {
  const reach = size * BUFFER_VIEWPORTS;
  // While a turn grows, the offset can run ahead of the measured heights. Past the end of the list, it
  // would unmount the turn that is on screen.
  const top = Math.min(offset, (items[items.length - 1]?.end ?? Infinity) - size);
  let { startIndex, endIndex } = range;
  while (startIndex > 0 && (items[startIndex]?.start ?? 0) > top - reach) startIndex--;
  while (endIndex < range.count - 1 && (items[endIndex]?.end ?? Infinity) < top + size + reach)
    endIndex++;
  return { ...range, startIndex, endIndex };
}

/**
 * `moved` is how far the reader's content moved inside this row, or undefined when it is in another
 * row.
 */
export function resizeCorrection(input: {
  start: number;
  end: number;
  line: number;
  firstMeasure: boolean;
  /** The reader's content is in a later row; the line alone lags a fast scroll by a frame. */
  aboveAnchor: boolean;
  delta: number;
  moved: number | undefined;
}): number {
  if (input.aboveAnchor || input.end <= input.line) return input.delta;
  if (input.start >= input.line) return 0;
  // A row first measured across the line grew from an estimate, so what follows it is what was on screen.
  if (input.firstMeasure) return input.delta;
  const moved = input.moved ?? 0;
  if (Math.abs(moved) <= 0.5) return 0;
  return Math.abs(moved - input.delta) <= 1 ? input.delta : moved;
}

/** The header row's key, which tells a pending scroll correction which thread it belongs to. */
function headerKey(virtual: TimelineVirtualizer): Key | undefined {
  return virtual.options.count > 0 ? virtual.options.getItemKey(0) : undefined;
}

function readingBlock(row: HTMLElement, line: number): HTMLElement {
  let node = row;
  while (!node.matches(ATOMIC_BLOCKS)) {
    const child = [...node.children].find((element): element is HTMLElement => {
      const box = element.getBoundingClientRect();
      return element instanceof HTMLElement && box.height > 0 && box.bottom > line;
    });
    if (!child) return node;
    node = child;
  }
  return node;
}

function indexOfKey(virtual: Pick<TimelineVirtualizer, "options">, key: Key): number {
  for (let index = 0; index < virtual.options.count; index++)
    if (virtual.options.getItemKey(index) === key) return index;
  return -1;
}

// During a flick TanStack defers ref measurements. A newly visible page would paint with
// overlapping rows and then move again when the observer reports their real heights.
function measureNewRows(virtual: TimelineVirtualizer) {
  for (const item of virtual.getVirtualItems()) {
    if (virtual.itemSizeCache.has(item.key)) continue;
    const row = virtual.elementsCache.get(item.key);
    if (!row) continue;
    virtual.resizeItem(item.index, virtual.options.measureElement(row, undefined, virtual));
  }
}

export function anchorShift(
  virtual: TimelineVirtualizer,
  anchor: Pick<ReadingAnchor, "key" | "start"> | undefined,
  pending = 0,
) {
  if (!anchor) return;
  // Row refs can change heights after render. Include the last resize before restoring the anchor.
  virtual.getTotalSize();
  const start = virtual.measurementsCache[indexOfKey(virtual, anchor.key)]?.start;
  if (start === undefined) return;
  const shift = start - anchor.start + pending;
  return Math.abs(shift) <= 0.5 ? 0 : shift;
}

export function rowsChangeCorrection(virtual: TimelineVirtualizer, anchor: ReadingAnchor): number {
  if (virtual.isScrolling) measureNewRows(virtual);
  const shift = anchorShift(virtual, anchor);
  if (shift === undefined) return 0;
  anchor.start += shift;
  // Loading the preceding DM can also reveal a timestamp inside the anchored row.
  return shift + (movedInsideRow(virtual, anchor) ?? 0);
}

/** Updates the anchor to match. */
function movedInsideRow(virtual: TimelineVirtualizer, anchor: ReadingAnchor): number | undefined {
  const row = virtual.elementsCache.get(anchor.key);
  if (!row || !anchor.block?.isConnected) return undefined;
  const inset = anchor.block.getBoundingClientRect().top - row.getBoundingClientRect().top;
  const moved = inset - anchor.inset;
  anchor.inset = inset;
  return moved;
}

/** Part of a correction the scroll range couldn't take yet, because the list hasn't grown. */
export type ClampedShift = { amount: number; scrollTop: number; header: Key | undefined };

export function shiftScroll(
  virtual: Pick<TimelineVirtualizer, "scrollOffset" | "isScrolling">,
  viewport: ShiftViewport,
  by: number,
  header: Key | undefined,
): ClampedShift | undefined {
  if (absorbWhileScrolling(virtual, viewport, by)) {
    virtual.scrollOffset = contentOffset(viewport);
    return undefined;
  }
  const before = viewport.scrollTop;
  viewport.scrollTop = before + by;
  // The scroll event arrives after this paint; the next render should already use the new offset.
  virtual.scrollOffset = contentOffset(viewport);
  const amount = by - (viewport.scrollTop - before);
  return Math.abs(amount) > 0.5 ? { amount, scrollTop: viewport.scrollTop, header } : undefined;
}

/** Applies a clamped remainder, unless the reader has since scrolled or changed threads. */
export function retryClampedShift(
  pending: ClampedShift,
  virtual: Pick<TimelineVirtualizer, "scrollOffset" | "isScrolling">,
  viewport: ShiftViewport,
  header: Key | undefined,
): ClampedShift | undefined {
  if (pending.scrollTop !== viewport.scrollTop || pending.header !== header) return undefined;
  return shiftScroll(virtual, viewport, pending.amount, header);
}

/**
 * Keeps the content at the reading line in place while rows around it change height or fill in. The
 * virtualizer alone only anchors on the row at the scroll offset, which is the header at the top and
 * can be a placeholder that the update removes, and it skips corrections while scrolling up.
 */
export function useReadingAnchor({
  virtual,
  viewport,
  headerInset,
  isReady,
  mode,
  currentMode,
  ids,
}: {
  virtual: TimelineVirtualizer;
  viewport: HTMLDivElement | null;
  headerInset: number;
  isReady: (index: number) => boolean;
  /** The anchor applies only while reading; the timeline places the content otherwise. */
  mode: ScrollMode;
  currentMode: () => ScrollMode;
  ids: readonly string[];
}) {
  const anchor = useRef<ReadingAnchor>(undefined);
  const inset = useRef(headerInset);
  inset.current = headerInset;
  const ready = useRef(isReady);
  ready.current = isReady;
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const previous = useRef<readonly string[]>(undefined);
  const rowsChanging = useRef(false);
  const pendingCorrection = useRef(0);
  const clamped = useRef<ClampedShift>(undefined);
  const renderQueued = useRef(false);

  /** The canvas has already moved, so the rows have to follow in the same frame. */
  const renderBeforePaint = useEventCallback(() => {
    if (renderQueued.current) return;
    renderQueued.current = true;
    queueMicrotask(() => {
      renderQueued.current = false;
      flushSync(rerender);
      if (viewport && !viewport.dataset.bottomOrigin) releaseRoom(viewport);
    });
  });

  const capture = useEventCallback(() => {
    if (currentMode() !== "read") {
      anchor.current = undefined;
      return;
    }
    const offset = viewport ? contentOffset(viewport) : (virtual.scrollOffset ?? 0);
    const line = offset + inset.current;
    const item = virtual
      .getVirtualItems()
      .find(
        (row) => row.end > line && row.end > row.start && row.index > 0 && ready.current(row.index),
      );
    if (!item) return;
    const row = virtual.elementsCache.get(item.key);
    // A turn that just loaded has only an estimated height, so it can't hold the content below it still.
    if (!row && anchor.current) return;
    // A size change the observer hasn't reported yet still needs comparing with the current anchor.
    if (row && Math.abs(row.getBoundingClientRect().height - item.size) > 1) return;
    const lineY = (viewport?.getBoundingClientRect().top ?? 0) + inset.current;
    const block = row ? readingBlock(row, lineY) : undefined;
    anchor.current = {
      key: item.key,
      start: item.start,
      block,
      inset: row && block ? block.getBoundingClientRect().top - row.getBoundingClientRect().top : 0,
    };
  });

  // Refs measure rows before layout, including the first rows after reconnect.
  useInsertionEffect(() => {
    virtual.shouldAdjustScrollPositionOnItemSizeChange = (changed, delta, instance) => {
      const current = currentMode();
      // Following keeps the bottom still; the timeline pins it again after the render.
      if (current === "follow") return !viewport?.dataset.bottomOrigin;
      // Ref callbacks can measure new rows before the anchor has its new position. The layout
      // effect accounts for the entire prepend, including those measurements.
      if (current === "position" || (rowsChanging.current && anchor.current)) return false;
      // Rows measured in one batch arrive with offsets from before the batch's earlier corrections.
      instance.getTotalSize();
      const item = instance.measurementsCache[changed.index] ?? changed;
      const reading = anchor.current;
      const sameRow = reading?.key === item.key;
      const aboveAnchor = !!reading && !sameRow && item.start < reading.start;
      const correction = resizeCorrection({
        start: item.start,
        end: item.end,
        line: (viewport ? contentOffset(viewport) : (instance.scrollOffset ?? 0)) + inset.current,
        firstMeasure: !instance.itemSizeCache.has(item.key),
        aboveAnchor,
        delta,
        moved: sameRow ? movedInsideRow(virtual, reading) : undefined,
      });
      if (aboveAnchor) reading.start += delta;
      if (viewport?.dataset.bottomOrigin) {
        pendingCorrection.current += correction;
        return false;
      }
      const whole = correction === delta;
      if (whole && viewport && absorbRowChange(virtual, viewport, delta)) {
        virtual.scrollOffset = contentOffset(viewport);
        renderBeforePaint();
        return false;
      }
      if (whole && viewport) makeRoomForAdjustment(viewport, delta);
      if (whole) return true;
      // The virtualizer can only apply the whole delta, and part of this change is below the reader.
      if (correction !== 0 && viewport)
        clamped.current = shiftScroll(
          virtual,
          viewport,
          correction + (clamped.current?.amount ?? 0),
          headerKey(virtual),
        );
      return false;
    };
    return () => {
      virtual.shouldAdjustScrollPositionOnItemSizeChange = undefined;
    };
  }, [virtual, viewport, currentMode, renderBeforePaint]);

  useEffect(() => {
    if (!viewport) return;
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(capture);
    };
    viewport.addEventListener("scroll", schedule, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("scroll", schedule);
    };
  }, [viewport, capture]);

  const totalSize = virtual.getTotalSize();
  const restoreAfterRowsChange = useEventCallback(() => {
    const current = anchor.current;
    if (!current || currentMode() !== "read" || !viewport) return;
    const by = rowsChangeCorrection(virtual, current);
    if (Math.abs(by) <= 0.5) return;
    const growth = virtual.getTotalSize() - totalSize;
    if (growth > 0) holdRoom(viewport, growth);
    shiftScroll(virtual, viewport, by, headerKey(virtual));
    rerender();
  });

  useLayoutEffect(() => {
    if (!clamped.current || !viewport) return;
    if (currentMode() !== "read") {
      clamped.current = undefined;
      return;
    }
    clamped.current = retryClampedShift(clamped.current, virtual, viewport, headerKey(virtual));
  });

  const previousSize = useRef(totalSize);
  const syncFromBottom = useEventCallback((element: HTMLDivElement) => {
    const reading = currentMode() === "read";
    const current = anchor.current;
    if (reading && rowsChanging.current && current)
      pendingCorrection.current += rowsChangeCorrection(virtual, current);
    const size = virtual.getTotalSize();
    // Refs can measure a taller row below the reader before the canvas grows.
    // Writing against the old range would clamp the correction near the top.
    if (reading && current && size !== totalSize) {
      rerender();
      return false;
    }
    const growth = size - previousSize.current;
    previousSize.current = size;
    const correction = reading && current ? pendingCorrection.current : undefined;
    pendingCorrection.current = 0;
    // A prepend changes the offset from the top without firing a native scroll event.
    const offset = adjustFromBottom(element, correction, growth);
    if (Math.abs(offset - (virtual.scrollOffset ?? 0)) > 0.5) {
      virtual.scrollOffset = offset;
      rerender();
    }
    return true;
  });

  const committedSize = useRef(totalSize);
  // Keep the old range through layout. A shrink can clamp scrollTop near the bottom, or near
  // the top on iOS, before we can compensate for the part that moved the reading line.
  useInsertionEffect(() => {
    if (!viewport) return;
    // TanStack restores from the top. Include the same growth in the bottom
    // coordinate so reconnecting at a new height preserves that restoration.
    if (
      viewport.dataset.bottomOrigin &&
      !virtual.scrollElement &&
      totalSize > previousSize.current
    ) {
      accountForHiddenGrowth(viewport, totalSize - previousSize.current);
      previousSize.current = totalSize;
    }
    const shrunk = committedSize.current - totalSize;
    committedSize.current = totalSize;
    if (shrunk > 0 && mode === "read") holdRoom(viewport, shrunk);
  }, [totalSize, viewport, mode, virtual]);
  useInsertionEffect(() => {
    rowsChanging.current = true;
  }, [ids, viewport]);
  useLayoutEffect(() => {
    // A page can arrive while Design hides the viewport. Keep its shift pending until reveal.
    if (!viewport) return;
    if (viewport.dataset.bottomOrigin) {
      if (!syncFromBottom(viewport)) return;
    } else {
      if (rowsChanging.current) restoreAfterRowsChange();
      if (virtual.getTotalSize() === totalSize) releaseRoom(viewport);
    }
    previous.current = ids;
    rowsChanging.current = false;
    capture();
  }, [
    ids,
    totalSize,
    mode,
    virtual,
    // Rows on opposite sides of the reading line can resize by equal and opposite amounts.
    virtual.measurementsCache,
    virtual.scrollRect?.height,
    viewport,
    restoreAfterRowsChange,
    syncFromBottom,
    capture,
  ]);

  if (
    mode !== "read" ||
    (previous.current === ids && pendingCorrection.current === 0) ||
    virtual.scrollOffset === null ||
    !virtual.scrollRect
  )
    return;
  // Keep the reading block mounted while hidden and through measurement retries.
  // The anchor can advance before the scroll offset takes its correction.
  const shift = anchorShift(virtual, anchor.current, pendingCorrection.current);
  if (!shift) return;
  return Math.max(0, Math.min(totalSize - virtual.scrollRect.height, virtual.scrollOffset + shift));
}
