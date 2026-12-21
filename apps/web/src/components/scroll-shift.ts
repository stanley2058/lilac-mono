import { elementScroll, observeElementOffset } from "@tanstack/react-virtual";
import type { Virtualizer } from "@tanstack/react-virtual";

/**
 * Writing `scrollTop` during a scroll makes the browser restart the scroll animation, which shows as
 * a stall and a jump. While the reader scrolls, a height change above them moves the canvas instead.
 * The move becomes real scroll distance once the scroll stops.
 */
const shifts = new WeakMap<object, number>();

/** The browser rounds written offsets to physical pixels; the virtualizer allows the same slack. */
const OFFSET_ROUNDING = 1.5;

export type ShiftViewport = Pick<
  HTMLElement,
  "scrollTop" | "scrollHeight" | "clientHeight" | "querySelector"
>;

function setShift(viewport: ShiftViewport, shift: number): void {
  shifts.set(viewport, shift);
  const canvas = viewport.querySelector<HTMLElement>("[data-timeline-canvas]");
  if (canvas) canvas.style.marginTop = shift ? `${-shift}px` : "";
}

/** The scroll position in row coordinates, which `scrollTop` differs from during a scroll. */
export function contentOffset(viewport: ShiftViewport): number {
  return viewport.scrollTop + (shifts.get(viewport) ?? 0);
}

/** Drops the shift without keeping the content in place, for a caller about to set the position. */
export function clearShift(viewport: ShiftViewport): void {
  if (shifts.get(viewport)) setShift(viewport, 0);
}

export function settleShift(viewport: ShiftViewport): void {
  const shift = shifts.get(viewport) ?? 0;
  if (!shift) return;
  // Moving the canvas back can clamp `scrollTop`, so read it first. A shift settles a screen before
  // the top, so finding the top here means the reader jumped to it and should stay there.
  const target = viewport.scrollTop > 0 ? viewport.scrollTop + shift : 0;
  setShift(viewport, 0);
  viewport.scrollTop = target;
}

/** A shift hides rows above the first screen, or leaves a gap there, until it settles. */
function nearTop(viewport: ShiftViewport, shift: number): boolean {
  const { scrollTop, clientHeight } = viewport;
  // One Page Up covers almost a screen, and the browser stops it at `scrollTop` 0.
  return Math.min(scrollTop, scrollTop + shift) < clientHeight;
}

function canAbsorb(viewport: ShiftViewport, by: number): boolean {
  const shift = (shifts.get(viewport) ?? 0) + by;
  if (nearTop(viewport, shift)) return false;
  // The canvas moves before the list renders at its new height. Without this room the browser would
  // clamp `scrollTop`, now or when the shift settles.
  const room = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
  return room >= Math.max(by, shift);
}

/** Returns false near either end, where the caller has to write the scroll position instead. */
export function absorbShift(viewport: ShiftViewport, by: number): boolean {
  if (!canAbsorb(viewport, by)) return false;
  setShift(viewport, (shifts.get(viewport) ?? 0) + by);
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
  return virtual.isScrolling && !awaitsRetry(virtual, viewport) && absorbShift(viewport, by);
}

export function scrollShifted(
  offset: number,
  options: { adjustments?: number; behavior?: ScrollBehavior },
  instance: Virtualizer<HTMLDivElement, HTMLDivElement>,
): void {
  const viewport = instance.scrollElement;
  if (!viewport) return;
  if (options.adjustments && absorbWhileScrolling(instance, viewport, options.adjustments)) return;
  clearShift(viewport);
  elementScroll(offset, options, instance);
}

export function observeShiftedOffset(
  instance: Virtualizer<HTMLDivElement, HTMLDivElement>,
  callback: (offset: number, isScrolling: boolean) => void,
): (() => void) | undefined {
  return observeElementOffset(instance, (scrollTop, isScrolling) => {
    const viewport = instance.scrollElement;
    if (!viewport) return callback(scrollTop, isScrolling);
    if (!isScrolling || nearTop(viewport, shifts.get(viewport) ?? 0)) settleShift(viewport);
    callback(contentOffset(viewport), isScrolling);
  });
}
