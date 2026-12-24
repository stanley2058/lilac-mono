import { countMarkdown } from "@stanley2058/lilac-client-protocol";

// Below this and the limits of `countMarkdown`, a 64 KB message parses in under half a second.
const MAX_BLOCK_MARKERS = 5_000;

/** Ordinary messages stay far below the limits. */
export function isCostlyMarkdown(text: string): boolean {
  const { lines, containers, hasDeepLine, hasMarkedParagraph } = countMarkdown(text);
  return hasDeepLine || hasMarkedParagraph || lines + containers > MAX_BLOCK_MARKERS;
}
