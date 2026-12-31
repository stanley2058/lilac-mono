import { describe, expect, it } from "bun:test";
import type { Generation, Simulation } from "./engine/simulation";
import { Deadlines } from "./scenarios/core/deadline";
import { subagentsStopFrom } from "./scenarios/core/subagent-checks";

describe("subagentsStopFrom", () => {
  it("gives Core another minute once the database has refused to cancel them", () => {
    expect(subagentsStopFrom(1_000, 5_000, ["workflow.db BEGIN"])).toBe(65_000);
    expect(subagentsStopFrom(5_000, 1_000, ["workflow.db BEGIN"])).toBe(65_000);
  });

  it("is the end of the parent after any other trouble", () => {
    expect(subagentsStopFrom(1_000, 5_000, [])).toBe(1_000);
    expect(subagentsStopFrom(1_000, 5_000, ["request-delivery.db BEGIN"])).toBe(1_000);
  });
});

describe("Deadlines", () => {
  /** When something that is wrong from the start is late, while a fault comes every second. */
  const lateAt = (notBefore: number, life?: Generation): number | undefined => {
    const clock = { now: 0, disturbedUntil: 0 };
    const deadlines = new Deadlines(clock as Simulation);
    let late: number | undefined;
    for (; clock.now <= 300_000 && late === undefined; clock.now += 1_000) {
      clock.disturbedUntil = clock.now;
      deadlines.require("child", false, () => (late = clock.now), notBefore, life);
    }
    return late;
  };
  const life = { startedAt: 0, pausedUntil: 0 } as Generation;

  it("ends in one life of Core however often a fault comes", () => {
    expect(lateAt(0)).toBeUndefined();
    expect(lateAt(0, life)).toBe(91_000);
  });

  it("does not begin before Core means to try again", () => {
    expect(lateAt(60_000, life)).toBe(151_000);
  });
});
