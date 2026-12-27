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
  atResizedEnd,
  resetBottomPosition,
  syncBottomPosition,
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
    pixelRatio: 3,
    height: CLIENT_HEIGHT,
    get clientHeight() {
      return Math.round(this.height);
    },
    set clientHeight(value: number) {
      this.height = value;
    },
    getBoundingClientRect() {
      return { height: this.height };
    },
    render(next: number) {
      height = next;
    },
    get scrollHeight() {
      return Math.round(
        height +
          (parseFloat(canvas.style.marginTop) || 0) +
          (parseFloat(canvas.style.marginBottom) || 0),
      );
    },
    get scrollTop() {
      const range = Math.max(0, this.scrollHeight - this.height);
      top = bottomOrigin ? Math.max(-range, Math.min(0, top)) : Math.max(0, Math.min(range, top));
      return top;
    },
    set scrollTop(value: number) {
      top = Math.fround(Math.round(value * this.pixelRatio) / this.pixelRatio);
    },
    scrollTo(options: ScrollToOptions) {
      if (options.top !== undefined) this.scrollTop = options.top;
    },
    querySelector: <T>() => canvas as T,
  };
}

describe("scroll shift", () => {
  test("viewport resizing compensates for partial and intermediate clamps near the top", () => {
    for (const height of [700, 760, 780, 850, 900]) {
      for (const fraction of [0, 1 / 3, 0.5]) {
        const viewport = scroller(-1230, 2000, true);
        viewport.clientHeight = 750;
        const original = contentOffset(viewport);
        resetBottomPosition(viewport);
        // The browser can clamp at a taller intermediate size before reporting a resize.
        viewport.clientHeight = 900;
        viewport.scrollTop += fraction;
        viewport.clientHeight = height;
        const virtual = { scrollOffset: original };
        syncBottomPosition(viewport, virtual);
        const offset = contentOffset(viewport);
        expect(virtual.scrollOffset).toBe(offset);
        expect(Math.abs(offset - original)).toBeLessThanOrEqual(1);
      }
    }
  });

  test("fractional viewport heights preserve the actual line through a clamp", () => {
    const viewport = scroller(Math.fround(-120 - 1 / 3), 2000, true);
    viewport.height = 750.484375;
    const line = viewport.height - viewport.scrollTop;
    const virtual = { scrollOffset: contentOffset(viewport) };
    resetBottomPosition(viewport);
    for (const height of [950, 869.515625, 750.484375]) {
      viewport.height = height;
      syncBottomPosition(viewport, virtual);
      expect(Math.abs(height - viewport.scrollTop - Math.max(height, line))).toBeLessThanOrEqual(1);
    }
  });

  test("a resize past the end preserves the reading line until the reader moves", () => {
    for (const step of [0, 1 / 3, 1, 50]) {
      const viewport = scroller(-120, 2000, true);
      const virtual = { scrollOffset: contentOffset(viewport) };
      resetBottomPosition(viewport);
      viewport.clientHeight += 200;
      syncBottomPosition(viewport, virtual);
      expect(viewport.scrollTop).toBe(0);
      viewport.scrollTop = -step;
      expect(syncBottomPosition(viewport, virtual)).toBe(true);
      viewport.clientHeight -= 200;
      syncBottomPosition(viewport, virtual);
      expect(viewport.scrollTop).toBeCloseTo(step ? -200 - step : -120);
    }
  });

  test("a clamp arriving as a scroll before resize stays in read mode through both callbacks", () => {
    const viewport = scroller(-200, 900, true);
    viewport.clientHeight = 700;
    resetBottomPosition(viewport);
    const virtual = { scrollOffset: 0 };
    viewport.clientHeight = 899;
    expect(viewport.scrollTop).toBe(-1);
    expect(syncBottomPosition(viewport, virtual)).toBe(true);
    expect(syncBottomPosition(viewport, virtual)).toBe(true);
    viewport.clientHeight = 700;
    syncBottomPosition(viewport, virtual);
    expect(contentOffset(viewport)).toBe(0);
    viewport.scrollTop = 0;
    expect(syncBottomPosition(viewport, virtual)).toBe(false);
  });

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

    test("rounding a fractional position at settlement does not request follow", () => {
      const start = Math.fround(-120 - 1 / 3);
      const { viewport, touch } = observed(start, true);
      resetBottomPosition(viewport);
      const virtual = { scrollOffset: contentOffset(viewport) };
      touch("touchstart");
      viewport.clientHeight += 120;
      expect(syncBottomPosition(viewport, virtual)).toBe(true);
      touch("touchend");
      flush(timers);
      flush(frames);
      flush(frames);
      expect(viewport.scrollTop).toBeCloseTo(-1 / 3);
      expect(syncBottomPosition(viewport, virtual)).toBe(true);
      viewport.scrollTop = 0;
      expect(syncBottomPosition(viewport, virtual)).toBe(false);
    });

    test("reconnecting during a resize preserves the target through integer scroll heights", () => {
      for (const start of [-120, Math.fround(-120 - 1 / 3)]) {
        for (const delta of [-100, 100, 120, 200]) {
          for (const resizeWhileHidden of [true, false]) {
            const { viewport, touch } = observed(start, true);
            const before = contentOffset(viewport);
            const virtual = { scrollElement: viewport, options: {}, scrollOffset: before };
            resetBottomPosition(viewport);
            touch("touchstart");
            viewport.clientHeight += delta;
            syncBottomPosition(viewport, virtual);
            if (resizeWhileHidden) viewport.clientHeight -= delta;
            scrollShifted(virtual.scrollOffset, {}, virtual as never);
            syncBottomPosition(viewport, virtual, true);
            if (!resizeWhileHidden) viewport.clientHeight -= delta;
            expect(syncBottomPosition(viewport, virtual)).toBe(true);
            expect(Math.abs(contentOffset(viewport) - before)).toBeLessThanOrEqual(1);
          }
        }
      }
    });

    test("a fractional height and pending margin preserve the line when chat reconnects", () => {
      const { viewport, touch } = observed(-70.5, true);
      viewport.pixelRatio = 2;
      viewport.render(900);
      viewport.height = 700.484375;
      const line = viewport.height - viewport.scrollTop;
      const virtual = {
        scrollElement: viewport,
        options: {},
        scrollOffset: contentOffset(viewport),
      };
      resetBottomPosition(viewport);
      touch("touchstart");
      viewport.height = 950.515625;
      syncBottomPosition(viewport, virtual);
      viewport.height = 600.515625;
      syncBottomPosition(viewport, virtual);
      scrollShifted(virtual.scrollOffset, {}, virtual as never);
      syncBottomPosition(viewport, virtual, true);
      expect(Math.abs(viewport.height - viewport.scrollTop - line)).toBeLessThanOrEqual(1);
    });

    test("a half-pixel resize and fractional content preserve the line on reconnect", () => {
      const { viewport, touch } = observed(-120, true);
      viewport.render(1200.3125);
      viewport.height = 700.5;
      const virtual = {
        scrollElement: viewport,
        options: {},
        scrollOffset: contentOffset(viewport),
      };
      resetBottomPosition(viewport);
      touch("touchstart");
      for (const height of [650.75, 650.25]) {
        viewport.height = height;
        syncBottomPosition(viewport, virtual);
      }
      scrollShifted(virtual.scrollOffset, {}, virtual as never);
      syncBottomPosition(viewport, virtual, true);
      expect(Math.abs(viewport.height + distanceFromEnd(viewport) - 820.5)).toBeLessThanOrEqual(1);
    });

    test("a viewport resize leaves room for a pending rewind below the reader", () => {
      for (const touching of [false, true]) {
        const { viewport, touch } = observed(-18_980, true);
        const virtual = { scrollOffset: contentOffset(viewport) };
        resetBottomPosition(viewport);
        if (touching) touch("touchstart");
        holdRoom(viewport, 60);
        viewport.render(19_940);
        viewport.height += 100;
        syncBottomPosition(viewport, virtual);
        expect(adjustFromBottom(viewport, 0, -60)).toBe(20);
        if (touching) touch("touchend");
        flush(timers);
        flush(frames);
        flush(frames);
        expect(contentOffset(viewport)).toBe(20);
      }
    });

    test("a pending touch resize can grow beyond the whole conversation and return", () => {
      const { viewport, touch } = observed(-70, true);
      viewport.render(900);
      viewport.clientHeight = 700;
      const virtual = { scrollOffset: contentOffset(viewport) };
      resetBottomPosition(viewport);
      touch("touchstart");
      for (const height of [750, 910, 910.46875, 750, 700]) {
        viewport.height = height;
        syncBottomPosition(viewport, virtual);
        if (height <= 750) expect(height + distanceFromEnd(viewport)).toBe(770);
      }
      touch("touchend");
      flush(timers);
      flush(frames);
      flush(frames);
      expect(contentOffset(viewport)).toBe(130);
    });

    test("visible replies restore a resize-clamped line as soon as it fits", () => {
      for (const touching of [false, true]) {
        const { viewport, touch } = observed(-120, true);
        viewport.render(1200);
        viewport.height = 750;
        const virtual = { scrollOffset: contentOffset(viewport) };
        resetBottomPosition(viewport);
        if (touching) touch("touchstart");
        viewport.height = 950;
        syncBottomPosition(viewport, virtual);
        expect(contentOffset(viewport)).toBe(250);
        viewport.render(1240);
        expect(adjustFromBottom(viewport, 0, 40)).toBe(290);
        viewport.render(1440);
        expect(adjustFromBottom(viewport, 0, 200)).toBe(330);
        viewport.height = 900;
        syncBottomPosition(viewport, virtual);
        expect(contentOffset(viewport)).toBe(330);
        if (touching) touch("touchend");
        flush(timers);
        flush(frames);
        flush(frames);
        expect(contentOffset(viewport)).toBe(330);
      }
    });

    test("content arriving after a resize ends the shortcut to follow", () => {
      const { viewport, touch } = observed(-120, true);
      resetBottomPosition(viewport);
      touch("touchstart");
      viewport.clientHeight += 120;
      syncBottomPosition(viewport, { scrollOffset: null });
      expect(atResizedEnd(viewport)).toBe(true);
      viewport.render(20_240);
      adjustFromBottom(viewport, 0, 240);
      expect(atResizedEnd(viewport)).toBe(false);
    });

    test("the settlement frame can precede the second resize callback near the top", () => {
      const { viewport, touch } = observed(-18_980, true);
      resetBottomPosition(viewport);
      const virtual = { scrollOffset: contentOffset(viewport) };
      touch("touchstart");
      viewport.clientHeight -= 100;
      syncBottomPosition(viewport, virtual);
      touch("touchend");
      flush(timers);
      viewport.clientHeight += 250;
      flush(frames);
      flush(frames);
      syncBottomPosition(viewport, virtual);
      expect(contentOffset(viewport)).toBe(20);
    });

    test("a second resize uses the pending shift between touch release and settlement", () => {
      const { viewport, touch } = observed(-120, true);
      resetBottomPosition(viewport);
      const virtual = { scrollOffset: contentOffset(viewport) };
      const before = contentOffset(viewport);
      touch("touchstart");
      viewport.clientHeight -= 100;
      syncBottomPosition(viewport, virtual);
      touch("touchend");
      flush(timers);
      viewport.clientHeight += 150;
      syncBottomPosition(viewport, virtual);
      expect(virtual.scrollOffset).toBe(before);
      flush(frames);
      flush(frames);
      expect(contentOffset(viewport)).toBe(before);
      expect(viewport.scrollTop).toBe(-70);
    });

    test("successive viewport resizes during a flick stop at the last message", () => {
      const { viewport, scrollTo } = observed(-85, true);
      resetBottomPosition(viewport);
      const virtual = { scrollOffset: contentOffset(viewport) };
      scrollTo(-85);
      const offset = contentOffset(viewport);
      viewport.clientHeight += 50;
      syncBottomPosition(viewport, virtual);
      expect(virtual.scrollOffset).toBe(offset);
      viewport.clientHeight += 150;
      const end = 20_000 - viewport.clientHeight;
      syncBottomPosition(viewport, virtual);
      expect(virtual.scrollOffset).toBe(end);
      expect(viewport.scrollTop).toBe(-85);
      flush(timers);
      flush(frames);
      flush(frames);
      expect(viewport.scrollTop).toBe(0);
      expect(contentOffset(viewport)).toBe(end);
    });

    test("the distance to the end includes a pending resize through growth above the reader", () => {
      const { viewport, scrollTo } = observed(-120, true);
      resetBottomPosition(viewport);
      const virtual = { scrollOffset: contentOffset(viewport) };
      scrollTo(-120);
      viewport.clientHeight += 119;
      syncBottomPosition(viewport, virtual);
      expect(distanceFromEnd(viewport)).toBe(1);
      viewport.render(20_060);
      adjustFromBottom(viewport, 60, 60);
      expect(distanceFromEnd(viewport)).toBe(1);
      flush(timers);
      flush(frames);
      flush(frames);
      expect(distanceFromEnd(viewport)).toBe(1);
    });

    test("reaching native zero during a shrink still leaves content below the reader", () => {
      const { viewport, scrollTo } = observed(-120, true);
      resetBottomPosition(viewport);
      const virtual = { scrollOffset: contentOffset(viewport) };
      scrollTo(-120);
      viewport.clientHeight -= 100;
      syncBottomPosition(viewport, virtual);
      scrollTo(0);
      expect(distanceFromEnd(viewport)).toBe(100);
      flush(timers);
      flush(frames);
      flush(frames);
      expect(distanceFromEnd(viewport)).toBe(100);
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
