import type { Verdict } from "./audit";

/**
 * Failures the harness is expected to find. A case fails when its verdicts differ from its entry
 * here, so a new failure and a fixed one both show. Remove the entry with the fix.
 */
export const KNOWN: Readonly<Record<string, readonly Verdict[]>> = {
  // withBlankLineBetweenTextParts tests the whole text with a regex that backtracks over whitespace.
  "space-line-run": ["STALL"],
  // The same regex. Each empty line is also a paragraph event, which leaves rows in the native store.
  "empty-line-run": ["AMPLIFY", "STALL"],
  // Native output searches all text since the last blank line again for every delta.
  "no-blank-line": ["MEMORY", "STALL"],
  // Each flush publishes the whole reasoning text so far, cut at 4,000 characters.
  "long-reasoning": ["AMPLIFY"],
  // Each paragraph reads and rewrites the whole stored turn.
  "paragraphs-growth": ["GROWTH"],
};
