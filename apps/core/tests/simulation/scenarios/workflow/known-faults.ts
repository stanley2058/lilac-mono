/**
 * Faults that are not fixed. They end so many cases that they would hide others, so a case excuses them.
 * Remove one here with its fix.
 */
export const KNOWN_FAULTS: ReadonlySet<string> = new Set([
  // The runner continues the agents of a run as soon as Core has started again. The engine counts only the ones
  // that it waits for, so it starts others beside them, and more agents work at once than the run allows.
  "restart-exceeds-agent-limit",
  // A message counts for the waits of running runs only. The answer to a question of a paused run is read once
  // and forgotten, also when the run resumes in time, so the wait goes on until its deadline.
  "paused-run-misses-its-reply",
]);
