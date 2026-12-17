// The Markdown parser is synchronous, and its time grows with the square of these counts or worse.
// At these limits a 64 KB message parses in under half a second.
const MAX_BLOCK_MARKERS = 5_000;
const MAX_CONTAINERS_PER_LINE = 100;
const MAX_INLINE_MARKERS_PER_PARAGRAPH = 2_000;

/**
 * Whether parsing this Markdown could stall Core. Ordinary messages stay far below the limits, and
 * code blocks count too, because finding them takes the parse this check avoids.
 */
export function isCostlyMarkdown(text: string): boolean {
  let blockMarkers = 0;
  let inlineMarkers = 0;
  for (const line of text.split(/\r\n?|\n/u)) {
    const container = /[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$))/uy;
    let containers = 0;
    let contentStart = 0;
    while (container.test(line)) {
      containers += 1;
      contentStart = container.lastIndex;
    }
    blockMarkers += containers + 1;
    // Only a blank line surely ends a paragraph. An empty list item or an indented `>` can be its text.
    if (/^(?:> ?)*[ \t]*$/u.test(line)) inlineMarkers = 0;
    inlineMarkers += line.slice(contentStart).match(/[*_\]]/gu)?.length ?? 0;
    if (
      containers > MAX_CONTAINERS_PER_LINE ||
      blockMarkers > MAX_BLOCK_MARKERS ||
      inlineMarkers > MAX_INLINE_MARKERS_PER_PARAGRAPH
    )
      return true;
  }
  return false;
}
