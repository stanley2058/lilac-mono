import { expect, test } from "bun:test";
import { isCostlyMarkdown } from "../src/markdown-cost";

const SIZE = 64_000;
const ORDINARY_SIZE = 20_000;
const fill = (unit: string, size = SIZE) =>
  unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

test.each([
  ["nested quotes", fill(">")],
  ["nested bullets", fill("- ")],
  ["nested numbers", fill("1. ")],
  ["mixed nesting", fill("> - ")],
  ["nesting below a paragraph", `a\n\n${fill("- ")}`],
  ["many list items", fill("- a\n")],
  ["many lines in one list item", `- a\n${fill("b\n")}`],
  ["many lines ended by carriage returns", `- a\r${fill("b\r")}`],
  ["unclosed emphasis", fill("*a _")],
  ["closing brackets", fill("]")],
  ["a paragraph an empty list item does not end", fill(`${"a*b".repeat(400)}\n1.\n`)],
  ["a paragraph an indented quote does not end", fill(`${"a*b".repeat(400)}\n    >\n`)],
  ["a paragraph a no-break space does not end", fill(`${"a*b".repeat(400)}\n\u00a0\n`)],
])("Markdown with %s is costly", (_name, text) => {
  expect(isCostlyMarkdown(text)).toBe(true);
});

test.each([
  [
    "prose",
    fill("Some words with `code`, **bold**, and a [link](https://example.com).\n\n", ORDINARY_SIZE),
  ],
  [
    "a long list",
    fill("- An item with some *emphasis* and a [link](https://example.com)\n", ORDINARY_SIZE),
  ],
  ["a long quote", fill("> A quoted line with **bold** text\n>\n", ORDINARY_SIZE)],
  ["nested lists", fill("- one\n  - two\n    - three with a few more words\n", ORDINARY_SIZE)],
  ["code", "```ts\n" + fill("const value = items[index] * 2;\n\n", ORDINARY_SIZE) + "```"],
])("ordinary %s is not costly", (_name, text) => {
  expect(isCostlyMarkdown(text)).toBe(false);
});
