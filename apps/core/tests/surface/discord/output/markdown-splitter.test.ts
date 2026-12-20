import { describe, expect, it } from "bun:test";
import { buildMarkdownIndex } from "../../../../src/surface/discord/output/markdown-index";
import {
  findLexicalSafeSplitPoint,
  findRawSplitPoint,
} from "../../../../src/surface/discord/output/markdown-splitter";

// Intentionally copied/adapted from ref/js-llmcord.

describe("markdown-splitter", () => {
  describe("integration: findLexicalSafeSplitPoint + tokenComplete", () => {
    it("findLexicalSafeSplitPoint should prefer whitespace", () => {
      const input = "This is a sentence";
      const splitPos = findLexicalSafeSplitPoint(input, 12, {
        maxBacktrack: 100,
        newlineBacktrack: 100,
        locale: "en-US",
      });
      // "This is a " ends at 10.
      expect(splitPos).toBe(10);
    });

    it("findRawSplitPoint should search forward out of unsafe zones", () => {
      const input = `prefix [${"a".repeat(40)}](x) suffix`;
      const index = buildMarkdownIndex(input);
      const target = input.indexOf("a".repeat(40)) + 20;

      const splitPos = findRawSplitPoint(input, 0, target, target - 10, index, {
        maxBacktrack: 30,
        newlineBacktrack: 30,
        locale: "en-US",
      });

      expect(splitPos).toBe(input.indexOf(" suffix"));
      expect(index.isSafeOffset(splitPos)).toBe(true);
    });
  });
});
