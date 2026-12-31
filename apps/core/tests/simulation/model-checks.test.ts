import { describe, expect, it } from "bun:test";
import { repeatedResult } from "./scenarios/core/model-checks";

const summary = (...results: readonly string[]): string =>
  [
    "<context-compaction>",
    ...results.map((result) => `- tool: ${result} is done`),
    "</context-compaction>",
  ].join("\n");

describe("a tool result that a prompt has twice", () => {
  const first = "channel-1/message-1/tool-1/1";
  const second = "channel-1/message-2/tool-1/2";

  it("is no fault when a second summary repeats the first", () => {
    const texts = [summary(first), summary(first, second)];
    expect(repeatedResult({ texts, results: [first, first, second] })).toBeUndefined();
  });

  it("is no fault when a second summary repeats a result behind the first", () => {
    const texts = [summary(), summary(first, second)];
    expect(repeatedResult({ texts, results: [first, second, first] })).toBeUndefined();
  });

  it("is a fault when only one summary has it", () => {
    expect(repeatedResult({ texts: [summary(first)], results: [first, first] })).toBe(first);
  });

  it("is a fault when a second summary has it twice", () => {
    const texts = [summary(), summary(first, first)];
    expect(repeatedResult({ texts, results: [first, first] })).toBe(first);
  });

  it("is a fault when the prompt has it twice besides a second summary", () => {
    const texts = [summary(first), summary(first)];
    expect(repeatedResult({ texts, results: [first, first, first] })).toBe(first);
  });
});
