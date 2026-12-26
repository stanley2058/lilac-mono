import { describe, expect, test } from "bun:test";
import { historyLoadTop, lookaheadRows } from "../src/components/use-row-lookahead";

type Kind = "ready" | "deferred" | "failed";

/** Row 0 is the header; every row is 500px tall. */
function rows(
  kinds: Kind[],
  measured: number[],
  input: { before: number; loadTop?: number; measureTop?: number },
) {
  return lookaheadRows({
    before: input.before,
    loadTop: input.loadTop ?? 0,
    measureTop: input.measureTop ?? 0,
    items: [undefined, ...kinds].map((_, index) => ({ end: (index + 1) * 500 })),
    kind: (index) => kinds[index - 1],
    measured: (index) => measured.includes(index),
  });
}

describe("lookaheadRows", () => {
  test("measures the turn nearest to the reader first", () => {
    expect(rows(["ready", "ready", "ready", "ready"], [3], { before: 4 })).toEqual([2]);
  });

  test("loads history while nearer turns are still unmeasured", () => {
    expect(rows(["deferred", "ready", "ready"], [], { before: 4 })).toEqual([1, 3]);
  });

  test("does not look past history that has to load first", () => {
    expect(rows(["ready", "deferred", "ready"], [3], { before: 4 })).toEqual([2]);
  });

  test("leaves turns beyond the distance alone", () => {
    expect(
      rows(["deferred", "ready", "ready"], [3], { before: 4, loadTop: 1600, measureTop: 1600 }),
    ).toEqual([]);
  });

  test("measures ready turns but waits until two screens away to load the gap", () => {
    const above = (offset: number) =>
      rows(["deferred", "ready", "ready"], [3], {
        before: 4,
        loadTop: historyLoadTop(offset, 500),
      });
    expect(above(2001)).toEqual([2]);
    expect(above(2000)).toEqual([1, 2]);
    expect(historyLoadTop(1000, 500)).toBe(0);
  });

  test("does not retry history that failed to load", () => {
    expect(rows(["failed", "ready"], [2], { before: 3 })).toEqual([]);
  });
});
