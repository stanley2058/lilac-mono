import { elementScroll, observeElementOffset } from "@tanstack/react-virtual";
import type { Virtualizer } from "@tanstack/react-virtual";

/**
 * Writing `scrollTop` during a scroll makes the browser restart the scroll animation, which shows as
 * a stall and a jump. While the reader scrolls, a height change above them moves the canvas instead.
 * The move becomes real scroll distance once the scroll stops.
 */
const shifts = new WeakMap<object, number>();
// A pending row shrink and a touch shift can share the same bottom margin.
const heldRoom = new WeakMap<object, number>();

/** Viewports that scrolled and haven't come to rest since. */
const scrolling = new WeakSet<object>();
/** Viewports under a finger. */
const touched = new WeakSet<object>();
/** Momentum can start this long after the finger lifts, before its first scroll event. */
const MOMENTUM_START_MS = 150;

/** The browser rounds written offsets to physical pixels; the virtualizer allows the same slack. */
const OFFSET_ROUNDING = 1.5;

type ScrollMetrics = Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight"> & {
  dataset?: DOMStringMap;
};

export type ShiftViewport = ScrollMetrics & Pick<HTMLElement, "querySelector">;

/** In a reversed flex column scrollTop is zero at the bottom and negative above it. */
export function nativeOffset(viewport: ScrollMetrics, offset: number): number {
  if (!viewport.dataset?.bottomOrigin) return offset;
  return offset - (viewport.scrollHeight - viewport.clientHeight);
}

// On reconnect the virtualizer replaces the temporary margin with real scroll
// distance. Both forms must give the same position to the resize observer.
function bottomOffset(viewport: ScrollMetrics) {
  return viewport.scrollTop + (shifts.get(viewport) ?? 0);
}

export function distanceFromEnd(viewport: ScrollMetrics): number {
  if (viewport.dataset?.bottomOrigin) return Math.max(0, -bottomOffset(viewport));
  return viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
}

function canvasOf(viewport: ShiftViewport): HTMLElement | null {
  return viewport.querySelector<HTMLElement>("[data-timeline-canvas]");
}

function setShift(viewport: ShiftViewport, shift: number): void {
  shifts.set(viewport, shift);
  const canvas = canvasOf(viewport);
  if (!canvas) return;
  if (viewport.dataset?.bottomOrigin) {
    const margin = shift + (heldRoom.get(viewport) ?? 0);
    canvas.style.marginBottom = margin ? `${margin}px` : "";
    return;
  }
  canvas.style.marginTop = shift ? `${-shift}px` : "";
}

/** The scroll position in row coordinates, which `scrollTop` differs from during a scroll. */
export function contentOffset(viewport: ShiftViewport): number {
  if (viewport.dataset?.bottomOrigin)
    return viewport.scrollHeight - viewport.clientHeight + viewport.scrollTop;
  return viewport.scrollTop + (shifts.get(viewport) ?? 0);
}

/** Drops the shift without keeping the content in place, for a caller about to set the position. */
export function clearShift(viewport: ShiftViewport): void {
  if (shifts.get(viewport)) setShift(viewport, 0);
}

function isMoving(viewport: ShiftViewport): boolean {
  return scrolling.has(viewport) || touched.has(viewport);
}

export function settleShift(viewport: ShiftViewport): void {
  const shift = shifts.get(viewport) ?? 0;
  if (!shift || (viewport.dataset?.bottomOrigin && isMoving(viewport))) return;
  const top = viewport.scrollTop;
  const target = viewport.dataset?.bottomOrigin || top > 0 ? top + shift : 0;
  setShift(viewport, 0);
  viewport.scrollTop = target;
  rememberBottomOffset(viewport);
}

function nearTop(viewport: ShiftViewport, shift: number): boolean {
  // One Page Up covers almost a screen, and the browser stops it at scrollTop 0.
  return viewport.scrollTop + Math.min(0, shift) < viewport.clientHeight;
}

function canAbsorb(viewport: ShiftViewport, by: number): boolean {
  const shift = (shifts.get(viewport) ?? 0) + by;
  if (nearTop(viewport, shift)) return false;
  // Without this room the browser would clamp `scrollTop`, now or when the shift settles.
  const room = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
  return room >= by;
}

/** Returns false near either end, where the caller has to write the scroll position instead. */
export function absorbShift(viewport: ShiftViewport, by: number): boolean {
  if (!canAbsorb(viewport, by)) return false;
  const shift = (shifts.get(viewport) ?? 0) + by;
  setShift(viewport, Math.max(-viewport.scrollTop, shift));
  return true;
}

/**
 * Settles a shift that can't take `by`. The virtualizer compares its next write with the scroll range
 * to know whether to retry it, so the range has to be real before that write.
 */
export function makeRoomForAdjustment(viewport: ShiftViewport, by: number): void {
  if (!canAbsorb(viewport, by)) settleShift(viewport);
}

/**
 * The browser clamped a write at the end of the list, and the virtualizer will retry it once the list
 * has grown. It runs ahead of the browser until then.
 */
function awaitsRetry(
  virtual: Pick<Virtualizer<HTMLDivElement, HTMLDivElement>, "scrollOffset">,
  viewport: ShiftViewport,
): boolean {
  const room = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
  const ahead = (virtual.scrollOffset ?? 0) - contentOffset(viewport);
  return room < OFFSET_ROUNDING && ahead > OFFSET_ROUNDING;
}

export function absorbWhileScrolling(
  virtual: Pick<Virtualizer<HTMLDivElement, HTMLDivElement>, "scrollOffset" | "isScrolling">,
  viewport: ShiftViewport,
  by: number,
): boolean {
  // A shift during the wait would trigger the retry too early and lose the rest of the write.
  const moving = virtual.isScrolling || isMoving(viewport);
  return moving && !awaitsRetry(virtual, viewport) && absorbShift(viewport, by);
}

/** Growth above the reader already extends the native range toward older turns. Only changes
 * below the reading line need compensating. Avoid writes during a flick, which stop iOS momentum. */
export function adjustFromBottom(
  viewport: ShiftViewport,
  correction: number | undefined,
  growth: number,
): number {
  let by = correction === undefined ? 0 : correction - growth;
  const previous = bottomPositions.get(viewport);
  if (previous && Math.abs(by) > 0.5) {
    previous.endY -= by;
    // A reply can make a resize-clamped line reachable before the next resize.
    if (previous.resized && previous.offset === bottomOffset(viewport))
      by = bottomTarget(previous) - previous.offset;
  }
  moveFromBottom(viewport, by);
  // Only the row adjustment consumes the space retained through a shrink.
  releaseRoom(viewport);
  return contentOffset(viewport);
}

function moveFromBottom(viewport: ShiftViewport, by: number) {
  if (Math.abs(by) <= 0.5) return;
  const shift = shifts.get(viewport) ?? 0;
  // After touch release the shift can still be waiting for its settlement frame.
  if (isMoving(viewport) || shift) setShift(viewport, shift + by);
  else viewport.scrollTop += by;
  rememberBottomOffset(viewport);
}

type BottomViewport = ShiftViewport & { getBoundingClientRect(): Pick<DOMRect, "height"> };

// A browser may clamp the native position at an intermediate height, before
// reporting either scroll or resize. Keep the last observed position across both.
const bottomPositions = new WeakMap<
  ShiftViewport,
  {
    height: number;
    offset: number;
    resized: boolean;
    // Keep the end's intended screen coordinate even when the viewport is
    // temporarily too tall to put it there or the browser rounds a write.
    endY: number;
  }
>();

export function resetBottomPosition(viewport: BottomViewport) {
  if (!viewport.dataset?.bottomOrigin) return;
  const height = viewport.getBoundingClientRect().height;
  const offset = bottomOffset(viewport);
  bottomPositions.set(viewport, { height, offset, resized: false, endY: height - offset });
}

export function accountForHiddenGrowth(viewport: ShiftViewport, growth: number) {
  const previous = bottomPositions.get(viewport);
  if (previous) previous.endY += growth;
}

function bottomTarget(position: { height: number; endY: number }) {
  return Math.min(0, position.height - position.endY);
}

function rememberBottomOffset(viewport: ShiftViewport) {
  const previous = bottomPositions.get(viewport);
  if (previous) previous.offset = bottomOffset(viewport);
}

export function syncBottomPosition(
  viewport: BottomViewport,
  virtual: Pick<Virtualizer<HTMLDivElement, HTMLDivElement>, "scrollOffset">,
  reconnecting = false,
): boolean {
  const previous = bottomPositions.get(viewport);
  if (!previous) {
    resetBottomPosition(viewport);
    return false;
  }
  const height = viewport.getBoundingClientRect().height;
  const offset = bottomOffset(viewport);
  // Reconnecting can round a fractional shift through integer scrollHeight,
  // even if the viewport returned at exactly the same height.
  if (height !== previous.height || (reconnecting && previous.resized)) {
    previous.height = height;
    moveFromBottom(viewport, bottomTarget(previous) - offset);
    virtual.scrollOffset = contentOffset(viewport);
    previous.resized = true;
    previous.offset = bottomOffset(viewport);
    return true;
  }
  if (previous.offset !== offset) {
    // The first frame toward older messages may still be within the follow threshold.
    if (offset > previous.offset) previous.resized = false;
    previous.endY = height - offset;
    previous.offset = offset;
  }
  return previous.resized;
}

export function atResizedEnd(viewport: ShiftViewport) {
  return bottomPositions.get(viewport)?.resized === true && distanceFromEnd(viewport) === 0;
}

/** Adds room below the list until `releaseRoom`, so the browser doesn't clamp `scrollTop` meanwhile. */
export function holdRoom(viewport: ShiftViewport, by: number): void {
  const canvas = canvasOf(viewport);
  if (!canvas) return;
  if (viewport.dataset?.bottomOrigin) heldRoom.set(viewport, (heldRoom.get(viewport) ?? 0) + by);
  canvas.style.marginBottom = `${(parseFloat(canvas.style.marginBottom) || 0) + by}px`;
}

/**
 * Absorbs a row's height change ahead of the render that shows it. A reader near the end needs the
 * room which that render is about to add, so a margin stands in for it until `releaseRoom`.
 */
export function absorbRowChange(
  virtual: Pick<Virtualizer<HTMLDivElement, HTMLDivElement>, "scrollOffset" | "isScrolling">,
  viewport: ShiftViewport,
  delta: number,
): boolean {
  const canvas = canvasOf(viewport);
  const room = canvas?.style.marginBottom ?? "";
  if (delta > 0) holdRoom(viewport, delta);
  if (absorbWhileScrolling(virtual, viewport, delta)) return true;
  if (canvas) canvas.style.marginBottom = room;
  return false;
}

export function releaseRoom(viewport: ShiftViewport): void {
  if (viewport.dataset?.bottomOrigin) heldRoom.delete(viewport);
  const canvas = canvasOf(viewport);
  if (!canvas) return;
  // The bottom margin also carries the shift until a bottom-origin flick settles.
  const shift = viewport.dataset?.bottomOrigin && shifts.get(viewport);
  canvas.style.marginBottom = shift ? `${shift}px` : "";
}

export function scrollShifted(
  offset: number,
  options: { adjustments?: number; behavior?: ScrollBehavior },
  instance: Virtualizer<HTMLDivElement, HTMLDivElement>,
): void {
  const viewport = instance.scrollElement;
  if (!viewport) return;
  if (
    !viewport.dataset?.bottomOrigin &&
    options.adjustments &&
    absorbWhileScrolling(instance, viewport, options.adjustments)
  )
    return;
  clearShift(viewport);
  elementScroll(nativeOffset(viewport, offset), options, instance);
}

/** `onRelease` also covers a drag that ended without momentum, which sends no scroll event. */
function observeTouch(viewport: HTMLElement, onRelease: () => void): () => void {
  let settling: ReturnType<typeof setTimeout> | undefined;
  let target: EventTarget | null = null;
  const release = () => {
    target?.removeEventListener("touchend", onTouchEnd);
    target?.removeEventListener("touchcancel", onTouchEnd);
    target = null;
  };
  const onTouchStart = (event: TouchEvent) => {
    clearTimeout(settling);
    touched.add(viewport);
    release();
    // Touch events keep going to the element first touched, and stop bubbling once it is removed.
    target = event.target;
    target?.addEventListener("touchend", onTouchEnd, { passive: true });
    target?.addEventListener("touchcancel", onTouchEnd, { passive: true });
  };
  const onTouchEnd = (event: Event) => {
    if ("touches" in event && (event as TouchEvent).touches.length) return;
    release();
    settling = setTimeout(() => {
      touched.delete(viewport);
      onRelease();
    }, MOMENTUM_START_MS);
  };
  viewport.addEventListener("touchstart", onTouchStart, { passive: true });
  return () => {
    clearTimeout(settling);
    release();
    touched.delete(viewport);
    viewport.removeEventListener("touchstart", onTouchStart);
  };
}

export function observeShiftedOffset(
  instance: Virtualizer<HTMLDivElement, HTMLDivElement>,
  callback: (offset: number, isScrolling: boolean) => void,
): (() => void) | undefined {
  const viewport = instance.scrollElement;
  if (!viewport) return undefined;
  let frame = 0;
  // After a long task, the timer that reports the end of a scroll can run ahead of the scroll events
  // still waiting. Those arrive within the next frames, so only a scroll without any has ended.
  const settleAtRest = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        scrolling.delete(viewport);
        if (touched.has(viewport)) return;
        // The height can already have changed before ResizeObserver runs this frame.
        if (viewport.dataset?.bottomOrigin && shifts.get(viewport))
          syncBottomPosition(viewport, instance);
        settleShift(viewport);
      });
    });
  };
  const stopTouch = observeTouch(viewport, () => {
    if (!instance.isScrolling) settleAtRest();
  });
  const stopOffset = observeElementOffset(instance, (_, isScrolling) => {
    if (isScrolling) {
      cancelAnimationFrame(frame);
      scrolling.add(viewport);
    } else settleAtRest();
    if (!viewport.dataset?.bottomOrigin && nearTop(viewport, shifts.get(viewport) ?? 0))
      settleShift(viewport);
    callback(contentOffset(viewport), isScrolling);
  });
  return () => {
    stopTouch();
    stopOffset?.();
    cancelAnimationFrame(frame);
    scrolling.delete(viewport);
  };
}
