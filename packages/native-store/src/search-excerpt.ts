import { searchTerms } from "./store-search";

const EXCERPT_LENGTH = 2048;
const EXCERPT_LEAD_CHARS = 40;
/** The sidebar shows about three lines, so words further apart than this are not seen together. */
const VISIBLE_AFTER_MATCH = 80;

/** Folds like SQLite `lower()`, so the excerpt shows what the search matched. Keeps the length. */
function foldCase(text: string): string {
  return text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

function matchStart(text: string, query: string): number {
  const folded = foldCase(text);
  const terms = searchTerms(query).map(foldCase);
  const phrase = folded.indexOf(terms.join(" "));
  if (phrase >= 0) return phrase;

  const next = [...new Set(terms)]
    .map((term) => ({ term, index: folded.indexOf(term) }))
    .filter((hit) => hit.index >= 0)
    .sort((a, b) => a.index - b.index);
  let best = { index: 0, words: 0 };
  while (next.length > best.words) {
    const first = next[0]!;
    // A place that shows more words than the best one must reach this hit.
    const earliest = next[best.words]!.index - VISIBLE_AFTER_MATCH;
    if (first.index >= earliest) {
      const end = first.index + VISIBLE_AFTER_MATCH;
      best = { index: first.index, words: next.filter((hit) => hit.index <= end).length };
      continue;
    }
    next.shift();
    const index = folded.indexOf(first.term, earliest);
    if (index < 0) continue;
    next.splice(next.findLastIndex((hit) => hit.index <= index) + 1, 0, { ...first, index });
  }
  return best.index;
}

/** Starts near the whole phrase, or else near the place that shows the most query words. */
export function searchExcerpt(text: string, query: string): string {
  const match = matchStart(text, query);
  if (match <= EXCERPT_LEAD_CHARS) return text.slice(0, EXCERPT_LENGTH);
  const lead = text
    .slice(match - EXCERPT_LEAD_CHARS, match)
    .replace(/^\S*\s+|^[\uDC00-\uDFFF]/, "");
  return `…${lead}${text.slice(match)}`.slice(0, EXCERPT_LENGTH);
}
