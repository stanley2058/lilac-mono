// The Markdown parser is synchronous, and its time grows with the square of these counts or worse.
const MAX_CONTAINERS_PER_LINE = 100;
const MAX_INLINE_MARKERS_PER_PARAGRAPH = 2_000;

export type MarkdownCounts = {
  readonly lines: number;
  readonly containers: number;
  readonly hasDeepLine: boolean;
  readonly hasMarkedParagraph: boolean;
};

export function hasTooManyInlineMarkers(paragraph: string): boolean {
  return countInlineMarkers(paragraph) > MAX_INLINE_MARKERS_PER_PARAGRAPH;
}

function countInlineMarkers(text: string): number {
  return text.match(/[*_\]]/gu)?.length ?? 0;
}

/**
 * Counts code blocks, list items, and table rows as paragraph text too, because finding them takes
 * the parse that the caller wants to avoid.
 */
export function countMarkdown(text: string): MarkdownCounts {
  const lines = text.split(/\r\n?|\n/u);
  let containers = 0;
  let hasDeepLine = false;
  let inlineMarkers = 0;
  let hasMarkedParagraph = false;
  for (const line of lines) {
    const container = /[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$))/uy;
    let lineContainers = 0;
    let contentStart = 0;
    while (container.test(line)) {
      lineContainers += 1;
      contentStart = container.lastIndex;
    }
    containers += lineContainers;
    hasDeepLine ||= lineContainers > MAX_CONTAINERS_PER_LINE;
    // Only a blank line surely ends a paragraph. An empty list item or an indented `>` can be its text.
    if (/^(?:> ?)*[ \t]*$/u.test(line)) inlineMarkers = 0;
    inlineMarkers += countInlineMarkers(line.slice(contentStart));
    hasMarkedParagraph ||= inlineMarkers > MAX_INLINE_MARKERS_PER_PARAGRAPH;
  }
  return { lines: lines.length, containers, hasDeepLine, hasMarkedParagraph };
}
