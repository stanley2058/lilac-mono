import { describe, expect, it } from "bun:test";
import { needsChannel } from "./scenarios/core/prompt-checks";

describe("needsChannel", () => {
  it("asks for the channel when Core made the prompt in the active mode", () => {
    expect(needsChannel("active", false)).toBe(true);
  });

  it("lets Core finish in the mode of a mention when the mode changes meanwhile", () => {
    expect(needsChannel("mention", false)).toBe(false);
  });

  it("does not let Core miss a mode that the channel had before Core began", () => {
    expect(needsChannel("mention", true)).toBe(true);
  });
});
