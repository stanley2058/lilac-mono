import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Virtualizer } from "@tanstack/react-virtual";
import {
  absorbRowChange,
  absorbShift,
  adjustFromBottom,
  clearShift,
  contentOffset,
  distanceFromEnd,
  holdRoom,
  nativeOffset,
  makeRoomForAdjustment,
  observeShiftedOffset,
  releaseRoom,
  scrollShifted,
  settleShift,
} from "../src/components/scroll-shift";
import { shiftScroll } from "../src/components/use-reading-anchor";

const CLIENT_HEIGHT = 1000;

/** A scroller whose range shrinks as its canvas moves up, like the timeline's. */
function scroller(start: number, initialHeight = 20_000, bottomOrigin = false) {
  const canvas = { style: { marginTop: "", marginBottom: "" } };
  let height = initialHeight;
  let top = start;
  return {
    canvas,
    dataset: { bottomOrigin: bottomOrigin ? "true" : undefined },
    clientHeight: CLIENT_HEIGHT,
    render(next: number) {
      height = next;
    },
    get scrollHeight() {
      return (
        height +
        (parseFloat(canvas.style.marginTop) || 0) +
        (parseFloat(canvas.style.marginBottom) || 0)
      );
    },
    get scrollTop() {
      const range = this.scrollHeight - CLIENT_HEIGHT;
      top = bottomOrigin ? Math.max(-range, Math.min(0, top)) : Math.max(0, Math.min(range, top));
      return top;
    },
    set scrollTop(value: number) {
      top = value;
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

  test("a row growing near the end is absorbed before the list renders", () => {
    const canvas = { style: { marginTop: "", marginBottom: "" } };
    let height = 20_000;
    const viewport = {
      style: { overflowY: "" },
      clientHeight: CLIENT_HEIGHT,
      scrollTop: 18_900,
      get scrollHeight() {
        const { marginTop, marginBottom } = canvas.style;
        return height + (parseFloat(marginTop) || 0) + (parseFloat(marginBottom) || 0);
      },
      querySelector: <T>() => canvas as T,
    };
    expect(absorbRowChange({ scrollOffset: 18_900, isScrolling: true }, viewport, 600)).toBe(true);
    height += 600;
    releaseRoom(viewport);
    expect(contentOffset(viewport)).toBe(19_500);
    expect(viewport.scrollHeight).toBe(20_000);
    settleShift(viewport);
    expect(viewport.scrollTop).toBe(19_500);
  });

  test("after a collapse the virtualizer and bottom-origin reader agree on the reading line", () => {
    for (const start of [200, 2000]) {
      for (const above of [0, 100, 500, 1000]) {
        const viewport = scroller(start - 19_000, 20_000, true);
        viewport.render(19_000);
        holdRoom(viewport, 1000);
        const offset = adjustFromBottom(viewport, -above, -1000);
        expect(offset).toBe(Math.max(0, start - above));
        expect(offset).toBe(contentOffset(viewport));
        expect(viewport.scrollHeight).toBe(19_000);
      }
    }
  });

  describe("with a scroll in progress", () => {
    const { setTimeout, clearTimeout, requestAnimationFrame, cancelAnimationFrame } = globalThis;
    let timers = new Map<number, () => void>();
    let frames = new Map<number, () => void>();
    let nextId = 1;

    function queueIn(queue: () => Map<number, () => void>) {
      return ((run: () => void) => {
        queue().set(nextId, run);
        return nextId++;
      }) as never;
    }
    function flush(queue: Map<number, () => void>) {
      const due = [...queue.values()];
      queue.clear();
      for (const run of due) run();
    }

    beforeEach(() => {
      timers = new Map();
      frames = new Map();
      globalThis.setTimeout = queueIn(() => timers);
      globalThis.clearTimeout = ((id: number) => timers.delete(id)) as never;
      globalThis.requestAnimationFrame = queueIn(() => frames);
      globalThis.cancelAnimationFrame = ((id: number) => frames.delete(id)) as never;
    });
    afterEach(() => {
      Object.assign(globalThis, {
        setTimeout,
        clearTimeout,
        requestAnimationFrame,
        cancelAnimationFrame,
      });
    });

    function observed(start: number, bottomOrigin = false) {
      const listeners = new Map<string, (event: unknown) => void>();
      const viewport = Object.assign(scroller(start, 20_000, bottomOrigin), {
        addEventListener: (name: string, run: (event: unknown) => void) => listeners.set(name, run),
        removeEventListener: () => {},
      });
      const instance = {
        scrollElement: viewport,
        targetWindow: globalThis,
        isScrolling: false,
        options: { isScrollingResetDelay: 150 },
      };
      observeShiftedOffset(instance as never, (_, isScrolling) => {
        instance.isScrolling = isScrolling;
      });
      return {
        viewport,
        touch: (name: "touchstart" | "touchend") =>
          listeners.get(name)!({ touches: name === "touchstart" ? [{}] : [], target: viewport }),
        scrollTo: (top: number) => {
          viewport.scrollTop = top;
          listeners.get("scroll")!({});
        },
      };
    }

    test("a finger resting on the screen keeps the shift until it lifts", () => {
      const { viewport, touch, scrollTo } = observed(5000);
      touch("touchstart");
      absorbShift(viewport, 300);
      scrollTo(5000);
      flush(timers);
      flush(frames);
      flush(frames);
      expect(viewport.scrollTop).toBe(5000);
      touch("touchend");
      flush(timers);
      flush(frames);
      flush(frames);
      expect(viewport.scrollTop).toBe(5300);
    });

    test("a scroll event held up by a long task keeps the shift", () => {
      const { viewport, scrollTo } = observed(5000);
      scrollTo(5000);
      absorbShift(viewport, 300);
      flush(timers);
      flush(frames);
      scrollTo(4900);
      flush(frames);
      flush(frames);
      expect(viewport.scrollTop).toBe(4900);
      flush(timers);
      flush(frames);
      flush(frames);
      expect(viewport.scrollTop).toBe(5200);
    });

    test("a bottom-origin timeline grows past the old top during one continuous flick", () => {
      const { viewport, touch, scrollTo } = observed(-17_000, true);
      touch("touchstart");
      expect(viewport.scrollHeight).toBe(20_000);
      expect(contentOffset(viewport)).toBe(2000);
      scrollTo(-18_000);
      touch("touchend");
      for (let page = 1; page <= 4; page++) {
        const before = viewport.scrollTop;
        viewport.render(20_000 + page * 5000);
        adjustFromBottom(viewport, 5000, 5000);
        expect(viewport.scrollTop).toBe(before);
        expect(contentOffset(viewport)).toBe(6000);
        scrollTo(before - 5000);
        expect(contentOffset(viewport)).toBe(1000);
      }
      expect(viewport.canvas.style.marginBottom).toBe("");
      expect(distanceFromEnd(viewport)).toBe(38_000);
    });

    test("a bottom-origin timeline translates absolute jump targets", () => {
      const viewport = scroller(0, 20_000, true);
      expect(distanceFromEnd(viewport)).toBe(0);
      expect(contentOffset(viewport)).toBe(19_000);
      expect(nativeOffset(viewport, 0)).toBe(-19_000);
      scrollShifted(4000, {}, { scrollElement: viewport, options: {} } as never);
      expect(viewport.scrollTop).toBe(-15_000);
      expect(contentOffset(viewport)).toBe(4000);
    });

    test("growth below the reader waits until a bottom-origin flick ends", () => {
      const { viewport, scrollTo } = observed(-5000, true);
      scrollTo(-6000);
      viewport.render(20_800);
      expect(adjustFromBottom(viewport, 300, 800)).toBe(13_300);
      expect(viewport.scrollTop).toBe(-6000);
      expect(contentOffset(viewport)).toBe(13_300);
      flush(timers);
      flush(frames);
      flush(frames);
      expect(viewport.canvas.style.marginBottom).toBe("");
      expect(viewport.scrollTop).toBe(-6500);
      expect(contentOffset(viewport)).toBe(13_300);
    });
  });
});
