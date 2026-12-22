import { describe, expect, test } from "bun:test";
import { payload, verify, type Shape } from "./payload";

const SHAPES: readonly Shape[] = [
  "lines",
  "paragraphs",
  "long-paragraphs",
  "one-line",
  "cjk",
  "emoji",
  "markup",
  "fences",
  "headers",
  "compact",
];

describe("stress payload verifier", () => {
  test.each(SHAPES)("accepts an intact %s payload and is reproducible", (shape) => {
    const sent = payload(shape, 32 * 1024, 7);
    expect(Buffer.byteLength(sent.text)).toBeGreaterThan(31 * 1024);
    expect(verify(sent, sent.text)).toEqual([]);
    expect(payload(shape, 32 * 1024, 7)).toEqual(sent);
    expect(payload(shape, 32 * 1024, 8).text).not.toBe(sent.text);
  });

  test("names missing, repeated, altered, and reordered records", () => {
    const sent = payload("lines", 1024);
    const lines = sent.text.split("\n");
    const of = (received: readonly string[]) => verify(sent, received.join("\n"));

    expect(of([...lines.slice(0, 2), ...lines.slice(5)])).toEqual([
      { verdict: "LOSS", detail: `missing 3 of ${sent.records} records: 2-4` },
    ]);
    expect(of([...lines, lines[3]!])).toEqual([
      { verdict: "REPEAT", detail: `repeated 1 of ${sent.records} records: 3` },
    ]);
    expect(of([lines[1]!, lines[0]!, ...lines.slice(2)])).toEqual([
      { verdict: "CORRUPT", detail: `1 of ${sent.records} records arrived out of order` },
    ]);
    expect(
      of(lines.with(4, lines[4]!.replace(/.\]$/u, "?]"))).map(({ verdict }) => verdict),
    ).toEqual(["LOSS", "CORRUPT"]);
    expect(verify(sent, sent.text.slice(0, -1)).map(({ verdict }) => verdict)).toEqual(["LOSS"]);
    expect(verify(sent, "").map(({ verdict }) => verdict)).toEqual(["LOSS"]);
  });
});
