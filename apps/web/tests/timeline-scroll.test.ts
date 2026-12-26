import { describe, expect, test } from "bun:test";
import { distanceFromEnd } from "../src/components/scroll-shift";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { Virtualizer } from "@tanstack/react-virtual";
import { NativeThreadStore } from "@stanley2058/lilac-client";
import {
  openingOffset,
  readingPosition,
  restoredOffset,
  savedRowIndex,
  scrollOutcome,
  timelinePageStart,
  timelineStart,
  timelineTargetStart,
  useTimelineScroll,
} from "../src/components/use-timeline-scroll";

describe("scrollOutcome", () => {
  const following = { mode: "follow", pinnedTop: 900, dragging: false, leaving: false } as const;

  test("reaching the bottom follows it again", () => {
    expect(scrollOutcome({ ...following, mode: "read", distance: 0.5, scrollTop: 899.5 })).toBe(
      "follow",
    );
  });

  test("the first frames of a scroll up from the bottom keep reading", () => {
    // Chrome at 1.25x moves a wheel notch's first frame 0.8px, still inside the slack.
    expect(
      scrollOutcome({ ...following, mode: "read", leaving: true, distance: 0.6, scrollTop: 899.4 }),
    ).toBe("read");
  });

  test("a scroll nobody dragged, such as an editor revealing its caret, returns to the bottom", () => {
    expect(scrollOutcome({ ...following, distance: 48, scrollTop: 852 })).toBe("pin");
  });

  test("a pointer drag upward, on the scrollbar or a text selection, leaves the bottom", () => {
    expect(scrollOutcome({ ...following, dragging: true, distance: 120, scrollTop: 780 })).toBe(
      "read",
    );
  });

  test("content that grew before the next pin is not a drag upward", () => {
    expect(scrollOutcome({ ...following, dragging: true, distance: 120, scrollTop: 900 })).toBe(
      "pin",
    );
  });

  test("reading stays reading above the bottom", () => {
    expect(scrollOutcome({ ...following, mode: "read", distance: 300, scrollTop: 600 })).toBe(
      "read",
    );
  });
});

describe("saved reading positions", () => {
  test("a sent turn restores by slot id after its render key changes", () => {
    // Before the switch, the confirmed turn renders under its optimistic key; after, under its slot id.
    const saved = readingPosition(["first", "server"], { index: 2, start: 1000 }, 1040);
    expect(saved).toEqual({ slotId: "server", offset: 40 });
    expect(savedRowIndex(["first", "server"], saved!)).toBe(2);
  });

  test("the header and footer rows are not saved", () => {
    expect(readingPosition(["turn"], { index: 0, start: 0 }, 10)).toBeUndefined();
    expect(readingPosition(["turn"], { index: 2, start: 500 }, 510)).toBeUndefined();
  });

  test("a turn that left the thread has no row", () => {
    expect(savedRowIndex(["other"], { slotId: "gone", offset: 0 })).toBe(-1);
  });

  test("restoredOffset puts the saved point of the row back under the reading line", () => {
    expect(restoredOffset({ slotId: "turn", offset: 40 }, 1000, 64)).toBe(976);
  });
});

describe("timeline history window", () => {
  function cachedThread(count: number, gap = 0) {
    const store = new NativeThreadStore();
    store.restore({
      checkpoint: { protocolVersion: 1, historyGeneration: 0, projectionRevision: 1, cursor: "c" },
      slots: [
        ...(gap
          ? [
              {
                revision: 1,
                slot: { kind: "deferred" as const, slotId: "gap", position: 0, endPosition: gap },
              },
            ]
          : []),
        ...Array.from({ length: count }, (_, index) => ({
          revision: 1,
          slot: {
            kind: "ready" as const,
            slotId: String(index),
            turnId: String(index),
            position: index + gap,
            messages: [],
          },
        })),
      ],
    });
    return store;
  }

  test("opens on ten cached turns and expands one page at a time", () => {
    const store = cachedThread(23);
    const ids = store.slotIds;
    const start = timelineStart(store, ids);
    expect(start).toBe(13);
    const earlier = timelinePageStart(store, ids, start);
    expect(earlier).toBe(3);
    expect(timelinePageStart(store, ids, earlier)).toBe(0);
  });

  test("keeps a large placeholder out of a short opening page", () => {
    const store = cachedThread(5, 595);
    expect(timelineStart(store, store.slotIds)).toBe(1);
    expect(timelinePageStart(store, store.slotIds, 1)).toBe(0);
  });

  test("narrow screens open on three turns and expand by a full page", () => {
    const store = cachedThread(23);
    const start = timelineStart(store, store.slotIds, undefined, undefined, true);
    expect(start).toBe(20);
    expect(timelinePageStart(store, store.slotIds, start)).toBe(10);
  });

  test("keeps the boundary as turns arrive and forgets it on a thread switch", () => {
    const store = cachedThread(20);
    const boundary = { store, before: "9" };
    expect(timelineStart(store, [...store.slotIds, "new"], boundary)).toBe(10);
    const other = cachedThread(25);
    expect(timelineStart(other, other.slotIds, boundary)).toBe(15);
  });

  test("restores an older reading position only if the slot still exists", () => {
    const store = cachedThread(25);
    const start = (slotId: string) =>
      timelineStart(store, store.slotIds, undefined, { slotId, offset: 50 });
    expect(start("3")).toBe(0);
    expect(start("gone")).toBe(15);
  });

  test("returning to a recent turn keeps the normal opening window", () => {
    const store = cachedThread(600);
    const saved = { slotId: "598", offset: 10 };
    expect(timelineStart(store, store.slotIds, undefined, saved)).toBe(590);
    expect(timelineStart(store, store.slotIds, undefined, saved, true)).toBe(597);
    expect(timelineStart(store, store.slotIds, undefined, { ...saved, slotId: "450" })).toBe(441);
  });

  test("jumps widen the current window only for a resolved, older target", () => {
    const store = cachedThread(600);
    const jump = (target: number) => timelineTargetStart(store, store.slotIds, 570, target);
    expect(jump(-1)).toBe(570);
    expect(jump(572)).toBe(570);
    expect(jump(450)).toBe(441);
  });
});

describe("opening position", () => {
  const opening = {
    ids: ["first", "second", "third"],
    rows: [0, 64, 1064, 2064, 3064].map((start) => ({ start })),
    totalSize: 3164,
    viewportSize: 600,
    readingInset: 64,
  };

  test("a thread without a saved position opens at the bottom", () => {
    expect(openingOffset({ ...opening, saved: undefined })).toBe(2564);
    expect(openingOffset({ ...opening, saved: { slotId: "gone", offset: 40 } })).toBe(2564);
  });

  test("a thread shorter than the viewport opens at the top", () => {
    expect(openingOffset({ ...opening, totalSize: 300, saved: undefined })).toBe(0);
  });

  test("a saved position opens at its row, within the scroll range", () => {
    expect(openingOffset({ ...opening, saved: { slotId: "second", offset: 40 } })).toBe(1040);
    expect(openingOffset({ ...opening, saved: { slotId: "third", offset: 900 } })).toBe(2564);
    expect(openingOffset({ ...opening, saved: { slotId: "first", offset: -20 } })).toBe(0);
  });

  test("the first render of a thread skips the rows at the last thread's offset", () => {
    const ids = Array.from({ length: 400 }, (_, index) => `turn-${index}`);
    const virtual = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: ids.length + 3,
      getScrollElement: () => null,
      estimateSize: () => 240,
      scrollToFn: () => {},
      observeElementRect: () => {},
      observeElementOffset: () => {},
    });
    virtual.scrollRect = { width: 800, height: 900 };
    virtual.scrollOffset = 0;
    const store = new NativeThreadStore();
    let rows: number[] = [];
    function Opening() {
      useTimelineScroll({
        threadId: "long",
        store,
        virtual,
        viewport: null,
        readingInset: 64,
        ready: true,
        ids,
      });
      rows = virtual.getVirtualItems().map((row) => row.index);
      return null;
    }
    renderToString(createElement(Opening));
    expect(rows.at(-1)).toBe(ids.length + 2);
    expect(rows[0]).toBeGreaterThan(ids.length - 10);
  });
});

test("distanceFromEnd measures the browser's scroll range", () => {
  expect(distanceFromEnd({ scrollHeight: 2000, clientHeight: 600, scrollTop: 1300 })).toBe(100);
});
