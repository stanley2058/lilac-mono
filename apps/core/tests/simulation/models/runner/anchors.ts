import { createHash } from "node:crypto";
import type { Replaced } from "./edit";

export type AnchoredEdit = {
  readonly op: "replace" | "append" | "prepend";
  readonly pos: string;
  readonly end?: string;
  readonly lines?: string | readonly string[] | null;
};

const ANCHOR = /^(\d+)#([0-9a-f]{4})(?!\w)/iu;
const ANCHORED_LINE = /^\d+#[0-9a-f]{4}:/iu;

/** A line with the anchor that an edit can name, as src/files/hashline.rs writes it. */
export function anchored(number: number, line: string): string {
  const hash = createHash("sha1").update(`${number}:${line}`).digest("hex").slice(0, 4);
  return `${number}#${hash}:${line}`;
}

function nearby(lines: readonly string[], target: number): string {
  const shown = [];
  for (
    let number = Math.max(1, target - 1);
    number <= Math.min(lines.length, target + 1);
    number += 1
  )
    shown.push(`${number === target ? ">>>" : "   "} ${anchored(number, lines[number - 1]!)}`);
  return shown.join("\n");
}

function lineAt(
  lines: readonly string[],
  input: string,
): number | Extract<Replaced, { code: string }> {
  const [text, digits, hash] = ANCHOR.exec(input.trim()) ?? [];
  const number = Number(digits);
  if (!text || number < 1)
    return { code: "INVALID_EDIT", message: `Invalid hashline anchor: ${input}` };
  const stale = (message: string) => ({ code: "STALE_ANCHOR", message });
  const named = input.trim();
  if (number > lines.length)
    return stale(`Stale anchor ${named}: file now has only ${lines.length} lines.`);
  if (!anchored(number, lines[number - 1]!).startsWith(`${number}#${hash!.toLowerCase()}:`))
    return stale(
      `Stale anchor ${named}. Re-read the file and use the current anchors.\n${nearby(lines, number)}`,
    );
  return number;
}

function insertedLines(lines: AnchoredEdit["lines"]): readonly string[] {
  if (lines === undefined || lines === null) return [];
  const given = typeof lines === "string" ? lines.split("\n") : lines;
  const written = given.filter((line) => line !== "");
  // A model that copies whole lines copies their anchors with them.
  const isCopied = written.length > 0 && written.every((line) => ANCHORED_LINE.test(line));
  return isCopied ? given.map((line) => line.replace(ANCHORED_LINE, "")) : given;
}

export function applyAnchoredEdit(text: string, { op, pos, end, lines }: AnchoredEdit): Replaced {
  const all = text.split("\n");
  const line = lineAt(all, pos);
  if (typeof line !== "number") return line;
  const last = op === "replace" && end ? lineAt(all, end) : line;
  if (typeof last !== "number") return last;
  if (last < line)
    return { code: "INVALID_EDIT", message: `Invalid hashline range ${pos} -> ${end}` };
  const start = op === "append" ? line : line - 1;
  all.splice(start, op === "replace" ? last - line + 1 : 0, ...insertedLines(lines));
  return { text: all.join("\n"), count: 1 };
}
