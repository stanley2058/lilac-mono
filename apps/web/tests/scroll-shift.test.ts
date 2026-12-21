import { describe, expect, test } from "bun:test";
import { Virtualizer } from "@tanstack/react-virtual";
import {
  absorbShift,
  clearShift,
  contentOffset,
  makeRoomForAdjustment,
  scrollShifted,
  settleShift,
} from "../src/components/scroll-shift";
import { shiftScroll } from "../src/components/use-reading-anchor";

const CLIENT_HEIGHT = 1000;

/** A scroller whose range shrinks as its canvas moves up, like the timeline's. */
function scroller(start: number, initialHeight = 20_000) {
  const canvas = { style: { marginTop: "" } };
  let height = initialHeight;
  let top = start;
  return {
    canvas,
    clientHeight: CLIENT_HEIGHT,
    render(next: number) {
      height = next;
    },
    get scrollHeight() {
      return height + (parseFloat(canvas.style.marginTop) || 0);
    },
    get scrollTop() {
      top = Math.max(0, Math.min(this.scrollHeight - CLIENT_HEIGHT, top));
      return top;
    },
    set scrollTop(value: number) {
      top = Math.max(0, Math.min(this.scrollHeight - CLIENT_HEIGHT, value));
    },
    scrollTo(options: ScrollToOptions) {
      if (options.top !== undefined) this.scrollTop = options.top;
    },
    querySelector: <T>() => canvas as T,
  };
}

describe("scroll shift", () => {
  test("moves the canvas and leaves the scroll position alone", () => {
    const viewport = scroller(5000);
    expect(absorbShift(viewport, 300)).toBe(true);
    expect(absorbShift(viewport, -100)).toBe(true);
    expect(viewport.scrollTop).toBe(5000);
    expect(viewport.canvas.style.marginTop).toBe("-200px");
    expect(contentOffset(viewport)).toBe(5200);
  });

  test("becomes scroll distance once settled", () => {
    const viewport = scroller(5000);
    absorbShift(viewport, 300);
    settleShift(viewport);
    expect(viewport.scrollTop).toBe(5300);
    expect(viewport.canvas.style.marginTop).toBe("");
    expect(contentOffset(viewport)).toBe(5300);
  });

  test("settles in place when the list shrank and the range shrinks with it", () => {
    const viewport = scroller(17_000);
    absorbShift(viewport, -1500);
    viewport.scrollTop = 20_400;
    settleShift(viewport);
    expect(viewport.scrollTop).toBe(18_900);
  });

  test("a jump to the top stays there", () => {
    const viewport = scroller(5000);
    absorbShift(viewport, 300);
    viewport.scrollTop = 0;
    settleShift(viewport);
    expect(contentOffset(viewport)).toBe(0);
  });

  test("clearing drops the shift", () => {
    const viewport = scroller(5000);
    absorbShift(viewport, 300);
    clearShift(viewport);
    expect(viewport.scrollTop).toBe(5000);
    expect(contentOffset(viewport)).toBe(5000);
  });

  test("refuses a shift that would put the first row out of reach", () => {
    expect(absorbShift(scroller(900), 300)).toBe(false);
    expect(absorbShift(scroller(1200), -300)).toBe(false);
  });

  test("refuses a shift that would clamp the scroll position before the list grows", () => {
    expect(absorbShift(scroller(18_800), 300)).toBe(false);
    expect(absorbShift(scroller(18_700), 300)).toBe(true);
  });

  function scrollingList(viewport: ReturnType<typeof scroller>, onChange: () => void) {
    const virtual = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: 20,
      getScrollElement: () => viewport as unknown as HTMLDivElement,
      estimateSize: () => 1000,
      scrollToFn: scrollShifted,
      observeElementRect: () => {},
      observeElementOffset: () => {},
      onChange,
    });
    virtual.scrollElement = viewport as unknown as HTMLDivElement;
    virtual.scrollOffset = viewport.scrollTop;
    virtual.isScrolling = true;
    virtual.shouldAdjustScrollPositionOnItemSizeChange = (_, delta) => {
      makeRoomForAdjustment(viewport, delta);
      return true;
    };
    virtual.getTotalSize();
    return virtual;
  }

  test("a row growing near the end keeps its whole correction after an earlier row shrank", () => {
    const viewport = scroller(18_600);
    const virtual = scrollingList(viewport, () => viewport.render(virtual.getTotalSize()));
    virtual.resizeItem(2, 700);
    expect(viewport.scrollTop).toBe(18_600);
    expect(contentOffset(viewport)).toBe(18_300);
    virtual.resizeItem(3, 1600);
    expect(contentOffset(viewport)).toBe(18_900);
  });

  test("a row shrinking before the list renders keeps an earlier clamped correction", () => {
    const viewport = scroller(18_900);
    const virtual = scrollingList(viewport, () => {});
    virtual.resizeItem(2, 1300);
    virtual.resizeItem(3, 900);
    viewport.render(virtual.getTotalSize());
    virtual._willUpdate();
    expect(contentOffset(viewport)).toBe(19_100);
  });

  test("a partial correction before the list renders keeps an earlier clamped correction", () => {
    const viewport = scroller(18_900);
    const virtual = scrollingList(viewport, () => {});
    virtual.resizeItem(2, 1300);
    virtual.shouldAdjustScrollPositionOnItemSizeChange = () => {
      shiftScroll(virtual, viewport, -100, "t");
      return false;
    };
    virtual.resizeItem(3, 800);
    viewport.render(virtual.getTotalSize());
    virtual._willUpdate();
    expect(contentOffset(viewport)).toBe(19_100);
  });

  test("a correction keeps a scroll the virtualizer has not seen yet", () => {
    const viewport = scroller(8100);
    const virtual = scrollingList(viewport, () => {});
    viewport.scrollTop = 8160;
    virtual.resizeItem(2, 1080);
    expect(contentOffset(viewport)).toBe(8240);
  });
});
