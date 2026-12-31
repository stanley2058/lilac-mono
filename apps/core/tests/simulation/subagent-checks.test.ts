import { describe, expect, it } from "bun:test";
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
