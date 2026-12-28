import { Result } from "better-result";

import type { FileEdit } from "./fs-impl";

type FoundChange = {
  /** Positions count UTF-16 units. */
  readonly start: number;
  readonly end: number;
  /** Units when the text has half of a surrogate pair, which JSON cannot carry. */
  readonly text: string | readonly number[];
};

/** What the runner needs to know about a regex edit. */
export type RegexSearch =
  | { readonly error: string }
  | { readonly count: number; readonly changes: readonly FoundChange[] };

const REPLACEMENT_TOKEN = /\$(\$|&|`|'|[0-9]{1,2}|<[^>]*>)/g;

/** The runner has no JavaScript engine, so Core finds the matches in the text that it returns. */
export function searchForEdit(content: string, edit: FileEdit): RegexSearch {
  return Result.try({
    try: () => new RegExp(normalizeNewlines(edit.target), "gm"),
    catch: (cause) => (cause instanceof Error ? cause.message : "unknown error"),
  }).match<RegexSearch>({
    ok: (pattern) => findChanges(content, pattern, edit),
    err: (message) => ({ error: `Invalid regex: ${message}` }),
  });
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function findChanges(content: string, pattern: RegExp, edit: FileEdit): RegexSearch {
  const { occurrence = "first", expectedMatches = 1 } = edit;
  const count = countMatches(content, pattern);
  if (expectedMatches !== "any" && count !== expectedMatches) return { count, changes: [] };
  const limit = occurrence === "all" ? count : 1;
  const replacement = normalizeNewlines(edit.newText);
  const changes: FoundChange[] = [];
  pattern.lastIndex = 0;
  while (changes.length < limit) {
    const match = pattern.exec(content);
    if (!match) break;
    if (match[0].length === 0) pattern.lastIndex++;
    changes.push({
      start: match.index,
      end: match.index + match[0].length,
      text: transferable(expandReplacement(replacement, content, match)),
    });
  }
  return { count, changes };
}

function countMatches(content: string, pattern: RegExp): number {
  let count = 0;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(content); match; match = pattern.exec(content)) {
    count++;
    if (match[0].length === 0) pattern.lastIndex++;
  }
  return count;
}

/** The `$` patterns of `String.prototype.replace`. */
function expandReplacement(replacement: string, content: string, match: RegExpExecArray): string {
  const [matched, ...captures] = match;
  const end = match.index + matched.length;
  return replacement.replace(REPLACEMENT_TOKEN, (token: string, key: string) => {
    switch (key) {
      case "$":
        return "$";
      case "&":
        return matched;
      case "`":
        return content.slice(0, match.index);
      case "'":
        return content.slice(end);
    }
    if (key.startsWith("<")) return match.groups ? (match.groups[key.slice(1, -1)] ?? "") : token;
    const index = Number(key);
    if (index > 0 && index <= captures.length) return captures[index - 1] ?? "";
    const first = Number(key[0]);
    if (key.length === 2 && first > 0 && first <= captures.length)
      return (captures[first - 1] ?? "") + key[1];
    return token;
  });
}

function transferable(text: string): FoundChange["text"] {
  if (text.isWellFormed()) return text;
  return text.split("").map((unit) => unit.charCodeAt(0));
}
