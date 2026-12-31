/**
 * Faults of the native surface and of the page that are not fixed. They end so many cases that they would hide
 * others, so a case excuses them. Remove one here with its fix.
 */
export const KNOWN_FAULTS: ReadonlySet<string> = new Set([
  // Output that a crashed Core left on its way to Redis can arrive after that of its successors. Core compares it
  // with the two newest starts of the output only. When neither has output yet, it takes the old one, and no
  // later start removes it from the answer.
  "old-output-stays-in-the-answer",
]);
