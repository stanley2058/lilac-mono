export const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export type TextSearchQuery = {
  /** Words for an FTS5 index. */
  ftsQuery: string | null;
  /** Patterns for `LIKE ? ESCAPE '\'`. */
  likePatterns: string[];
};

/**
 * FTS5 splits text at spaces and punctuation. Chinese and Japanese text has none inside a sentence,
 * so its words can only be found in the text itself.
 */
export function parseTextSearchQuery(input: string): TextSearchQuery | null {
  // FTS5 rejects a query with a NUL.
  const words = input.replaceAll("\0", " ").split(/\s+/u).filter(Boolean);
  if (words.length === 0) return null;
  const indexed = words.filter((word) => !CJK_RE.test(word));
  return {
    ftsQuery: indexed.map((word) => `"${word.replaceAll('"', '""')}"`).join(" ") || null,
    likePatterns: words.filter((word) => CJK_RE.test(word)).map(toLikePattern),
  };
}

function toLikePattern(word: string): string {
  const text = word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  return `%${text.replace(/[\\%_]/gu, "\\$&")}%`;
}
