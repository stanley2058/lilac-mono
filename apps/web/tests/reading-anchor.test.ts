import { describe, expect, test } from "bun:test";
import { Virtualizer } from "@tanstack/react-virtual";
import {
  anchorShift,
  bufferedRange,
  resizeCorrection,
  retryClampedShift,
  rowsChangeCorrection,
  shiftScroll,
} from "../src/components/use-reading-anchor";
import { readRows } from "../src/components/use-virtual-rows";

function scroller(start: number, max: number) {
  let top = start;
  return {
    get scrollTop() {
      return top;
    },
    set scrollTop(value: number) {
      top = Math.max(0, Math.min(max, value));
    },
    scrollHeight: max + 500,
    clientHeight: 500,
    querySelector: () => null,
    style: { overflowY: "" },
  };
}

describe("filling in earlier turns", () => {
  function timeline(initialOffset = 490, inserted = 6) {
    const virtual = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: 20,
      estimateSize: () => 240,
      getScrollElement: () => null,
      initialRect: { width: 400, height: 500 },
      initialOffset,
      overscan: 0,
      scrollToFn: () => {},
      observeElementRect: () => {},
      observeElementOffset: () => {},
    });
    const { key, start } = virtual.getVirtualItems()[0]!;
    virtual.setOptions({
      ...virtual.options,
      count: 20 + inserted,
      getItemKey: (index) => index - inserted,
    });
    return { virtual, anchor: { key, start, inset: 0, block: undefined } };
  }

  test("renders the anchored turns before layout without moving the scroll offset", () => {
    const { virtual, anchor } = timeline();
    const shift = anchorShift(virtual, anchor)!;
    expect(shift).toBe(6 * 240);
    expect(readRows(virtual, 490 + shift).map((row) => row.key)).toEqual([2, 3, 4]);
    expect(virtual.scrollOffset).toBe(490);
    expect(readRows(virtual).map((row) => row.key)).toEqual([-4, -3, -2]);
  });

  test("a row removed above the anchor shifts the rendered window back", () => {
    const { virtual, anchor } = timeline(490, -1);
    const shift = anchorShift(virtual, anchor)!;
    expect(shift).toBe(-240);
    expect(readRows(virtual, 490 + shift).map((row) => row.key)).toEqual([2, 3, 4]);
    expect(virtual.scrollOffset).toBe(490);
  });

  test("a measurement retry keeps the reading row mounted through a large prepend", () => {
    const { virtual, anchor } = timeline(490, 10);
    const windowKeys = (pending: number) =>
      readRows(virtual, 490 + anchorShift(virtual, anchor, pending)!).map((row) => row.key);
    expect(windowKeys(0)).toContain(anchor.key);
    virtual.shouldAdjustScrollPositionOnItemSizeChange = () => false;
    virtual.resizeItem(9, 420);
    const pending = rowsChangeCorrection(virtual, anchor);
    expect(pending).toBe(2580);
    expect(windowKeys(pending)).toContain(anchor.key);
    expect(virtual.scrollOffset).toBe(490);
  });

  test("growth near the end is applied once even when layout changes the estimate", () => {
    const { virtual, anchor } = timeline(4250, 2);
    expect(anchorShift(virtual, anchor)).toBe(480);
    virtual.shouldAdjustScrollPositionOnItemSizeChange = () => false;
    virtual.resizeItem(1, 640);
    expect(rowsChangeCorrection(virtual, anchor)).toBe(880);
    expect(rowsChangeCorrection(virtual, anchor)).toBe(0);
  });

  test("restoring includes the last height measured by a ref after render", () => {
    const { virtual, anchor } = timeline();
    const predicted = anchorShift(virtual, anchor)!;
    virtual.shouldAdjustScrollPositionOnItemSizeChange = () => false;
    virtual.resizeItem(5, 429);
    expect(anchorShift(virtual, anchor)).toBe(predicted + 189);
    expect(anchorShift(virtual, { ...anchor, start: anchor.start + 189 })).toBe(predicted);
    expect(anchorShift(virtual, { ...anchor, key: "removed" })).toBeUndefined();
  });
});

const rows = Array.from({ length: 20 }, (_, index) => ({
  start: index * 500,
  end: (index + 1) * 500,
}));

describe("bufferedRange", () => {
  test("widens the range by pixels on both sides", () => {
    const range = { startIndex: 10, endIndex: 11, overscan: 1, count: 20 };
    // At offset 5000 with an 800px viewport, the buffer reaches 3800 and 7000.
    expect(bufferedRange(range, rows, 5000, 800)).toEqual({
      ...range,
      startIndex: 7,
      endIndex: 13,
    });
  });

  test("stops at the ends of the list", () => {
    const range = { startIndex: 0, endIndex: 1, overscan: 1, count: 3 };
    expect(bufferedRange(range, rows.slice(0, 3), 0, 800)).toEqual({ ...range, endIndex: 2 });
  });

  test("keeps the last turn when its growth moved the offset past the end of the list", () => {
    const [header, turn, trailing, footer] = [
      { start: 0, end: 48 },
      { start: 48, end: 96_877 },
      { start: 96_877, end: 96_877 },
      { start: 96_877, end: 97_017 },
    ];
    const range = { startIndex: 3, endIndex: 3, overscan: 1, count: 4 };
    expect(bufferedRange(range, [header, turn, trailing, footer], 99_585, 900)).toEqual({
      ...range,
      startIndex: 1,
    });
  });
});

test("prepending DMs compensates for measured turns and a newly revealed timestamp once", () => {
  const virtual = new Virtualizer<HTMLDivElement, HTMLDivElement>({
    count: 5,
    initialRect: { width: 393, height: 852 },
    measureElement: (row) => row.offsetHeight,
    getScrollElement: () => null,
    estimateSize: () => 240,
    scrollToFn: () => {},
    observeElementRect: () => {},
    observeElementOffset: () => {},
  });
  virtual.getTotalSize();
  virtual.resizeItem(1, 179);
  virtual.isScrolling = true;
  virtual.elementsCache.set(2, { offsetHeight: 314 } as HTMLDivElement);
  virtual.elementsCache.set(3, {
    offsetHeight: 350,
    getBoundingClientRect: () => ({ top: 100 }),
  } as HTMLDivElement);
  const anchor = {
    key: 3,
    start: 240,
    block: {
      isConnected: true,
      getBoundingClientRect: () => ({ top: 156 }),
    } as HTMLElement,
    inset: 20,
  };
  expect(rowsChangeCorrection(virtual, anchor)).toBe(179 + 314 + 36);
  expect(rowsChangeCorrection(virtual, anchor)).toBe(0);
});

describe("resizeCorrection", () => {
  const resize = {
    line: 1000,
    firstMeasure: false,
    aboveAnchor: false,
    delta: 100,
    moved: undefined,
  };

  test("a row above the reading line moves the scroll position by its whole change", () => {
    expect(resizeCorrection({ ...resize, start: 200, end: 1000 })).toBe(100);
  });

  test("a row above the anchored row moves the scroll position even across the line", () => {
    expect(resizeCorrection({ ...resize, start: 800, end: 1400, aboveAnchor: true })).toBe(100);
  });

  test("a row below the reading line leaves the scroll position", () => {
    expect(resizeCorrection({ ...resize, start: 1000, end: 1400 })).toBe(0);
  });

  test("a row first measured across the line keeps what follows it in place", () => {
    expect(resizeCorrection({ ...resize, start: 800, end: 1040, firstMeasure: true })).toBe(100);
  });

  test("growth above the anchored block in the same row is compensated", () => {
    expect(resizeCorrection({ ...resize, start: 800, end: 1400, moved: 100 })).toBe(100);
  });

  test("growth below the anchored block, such as streaming text, leaves the scroll position", () => {
    expect(resizeCorrection({ ...resize, start: 800, end: 1400, moved: 0 })).toBe(0);
  });

  test("mixed growth above and below the anchored block corrects only the part above", () => {
    expect(resizeCorrection({ ...resize, delta: 200, start: 800, end: 1400, moved: 100 })).toBe(
      100,
    );
  });

  test("opposing changes around the anchored block still correct the part above", () => {
    expect(resizeCorrection({ ...resize, delta: -50, start: 800, end: 1400, moved: 100 })).toBe(
      100,
    );
  });

  test("a row across the line without an anchored block is left alone", () => {
    expect(resizeCorrection({ ...resize, start: 800, end: 1400 })).toBe(0);
  });
});

describe("shiftScroll", () => {
  test("keeps nothing when the scroll range takes the whole shift", () => {
    const virtual = { scrollOffset: 1000, isScrolling: false };
    expect(shiftScroll(virtual, scroller(1000, 2000), 100, "t")).toBeUndefined();
    expect(virtual.scrollOffset).toBe(1100);
  });

  test("keeps the part a list too short to scroll that far could not take", () => {
    const virtual = { scrollOffset: 1200, isScrolling: false };
    expect(shiftScroll(virtual, scroller(1200, 1220), 100, "t")).toEqual({
      amount: 80,
      scrollTop: 1220,
      header: "t",
    });
    expect(virtual.scrollOffset).toBe(1220);
  });

  const pending = { amount: 88, scrollTop: 1012, header: "t" };

  test("a retry against a list that still hasn't grown keeps the remainder", () => {
    const viewport = scroller(1012, 1012);
    expect(
      retryClampedShift(pending, { scrollOffset: 1012, isScrolling: false }, viewport, "t"),
    ).toEqual(pending);
  });

  test("a retry after the list grows applies the remainder", () => {
    const viewport = scroller(1012, 2000);
    expect(
      retryClampedShift(pending, { scrollOffset: 1012, isScrolling: false }, viewport, "t"),
    ).toBeUndefined();
    expect(viewport.scrollTop).toBe(1100);
  });

  test("a retry after the reader scrolled drops the remainder", () => {
    const viewport = scroller(700, 2000);
    expect(
      retryClampedShift(pending, { scrollOffset: 700, isScrolling: false }, viewport, "t"),
    ).toBeUndefined();
    expect(viewport.scrollTop).toBe(700);
  });

  test("a retry in another thread drops the remainder", () => {
    const viewport = scroller(1012, 2000);
    expect(
      retryClampedShift(pending, { scrollOffset: 1012, isScrolling: false }, viewport, "u"),
    ).toBeUndefined();
    expect(viewport.scrollTop).toBe(1012);
  });
});
