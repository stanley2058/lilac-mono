import { expect, test } from "bun:test";
import { searchExcerpt } from "../src/search-excerpt";

const filler = "Some earlier words that push the match far down the message. ".repeat(4);

test("starts at the message when the match is already near the start or only in the title", () => {
  expect(searchExcerpt("Well, you know how it is", "you know")).toBe("Well, you know how it is");
  expect(searchExcerpt(filler, "billing ops")).toBe(filler);
});

test("prefers the whole phrase to earlier single words", () => {
  const excerpt = searchExcerpt(
    `You start. I know. ${filler}Because, You Know, it helps.`,
    "you know",
  );
  expect(excerpt).toBe("…match far down the message. Because, You Know, it helps.");
});

test("shows the words together when the phrase is absent", () => {
  const excerpt = searchExcerpt(`You start. ${filler}What do you really know?`, "know you");
  expect(excerpt).toBe("…match far down the message. What do you really know?");
});

test("counts overlapping words", () => {
  const text = `Alpha and beta. ${filler}An alphabet and beta.`;
  expect(searchExcerpt(text, "alpha beta alphabet")).toEndWith("message. An alphabet and beta.");
});

test("counts a repeated query word once", () => {
  const text = `Foo and bar. ${filler}A bar with baz and qux.`;
  expect(searchExcerpt(text, "foo Foo bar baz qux")).toEndWith("message. A bar with baz and qux.");
});

test("follows the case folding of the search", () => {
  expect(searchExcerpt(`café noir. ${filler}CAFÉ NOIR here`, "CAFÉ noir")).toEndWith(
    "message. CAFÉ NOIR here",
  );
});

test("treats query punctuation as text and keeps whole characters without spaces", () => {
  expect(searchExcerpt(`${filler}costs $5 (net)`, "$5 (net)")).toEndWith("costs $5 (net)");
  expect(searchExcerpt(`a${"😀".repeat(60)}漢字`, "漢字")).toBe(`…${"😀".repeat(20)}漢字`);
  expect(searchExcerpt(`${"😀".repeat(60)}a漢字`, "漢字")).toBe(`…${"😀".repeat(19)}a漢字`);
});

test("stays within the excerpt limit of the wire contract", () => {
  expect(searchExcerpt(`${filler}needle ${"x".repeat(5000)}`, "needle")).toHaveLength(2048);
});
