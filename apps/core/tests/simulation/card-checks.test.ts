import { describe, expect, it } from "bun:test";
import { hasActed } from "./scenarios/core/card-checks";

const first = { kind: "Pause", token: "first" };
const second = { kind: "Pause", token: "second" };
const pausedAfter = (afterPresses: number) => ({ by: "Pause", to: "paused", afterPresses });

describe("hasActed", () => {
  it("counts a change that came before the press of a newer button", () => {
    expect(hasActed(first, [first, second], [pausedAfter(1)])).toBe(true);
  });

  it("asks nothing of a press that finds the run in its state already", () => {
    const resumed = { by: "Resume", to: "queued", afterPresses: 2 };
    const resume = { kind: "Resume", token: "resume" };
    expect(hasActed(second, [first, second], [pausedAfter(1)])).toBe(true);
    expect(hasActed(resume, [first, resume], [pausedAfter(1)])).toBe(false);
    expect(hasActed(second, [first, resume, second], [pausedAfter(1), resumed])).toBe(false);
  });

  it("does not count a change that came after the press of a newer button", () => {
    expect(hasActed(first, [first, second], [pausedAfter(2)])).toBe(false);
    expect(hasActed(second, [first, second], [pausedAfter(2)])).toBe(true);
  });

  it("counts a change after the same button is pressed again", () => {
    expect(hasActed(first, [first, first], [pausedAfter(2)])).toBe(true);
  });
});
