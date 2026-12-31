/**
 * Faults that are not fixed. They end so many cases that they would hide others, so a case excuses them.
 * Remove one here with its fix.
 */
export const KNOWN_FAULTS: ReadonlySet<string> = new Set([
  // A pause stops the agents of the run. The run cannot resume once one of them has confirmed that, and only a
  // cancel ends it.
  "pause-refuses-resume",
  // The runner continues the agents of a run as soon as Core has started again. The engine counts only the ones
  // that it waits for, so it starts others beside them, and more agents work at once than the run allows.
  "restart-exceeds-agent-limit",
  // A message counts for the waits of running runs only. The answer to a question of a paused run is read once
  // and forgotten, also when the run resumes in time, so the wait goes on until its deadline.
  "paused-run-misses-its-reply",
  // When the program of a run cannot start, the engine keeps the run and goes on refreshing its claim. The run
  // stays "running" without a program until Core restarts, which the case then does. At the start of Core, the same
  // error ends all of Core.
  "unstarted-run-stays",
  // After a restart, the agents of a run that are too many wait for a place. A pause frees one, and the next agent
  // then finds its live dispatch in a paused run. The engine takes that for corrupt data and ends all of Core.
  "pause-ends-core",
  // A life that ends while it lays out its blob directory for the first time leaves a directory without a marker.
  // Core refuses that one at every later start, until somebody deletes it.
  "unfinished-blob-directory-stays",
  // A life that ends while it saves a definition leaves the lock file of that save. Every later save of the same
  // definition is refused, until somebody deletes that file.
  "save-lock-stays",
  // One failed request to the blob storage for the source of a run or for the answer of a step ends the run as
  // failed, and so does an upload that expires. The engine asks again only when it stores the result of a run.
  "failed-blob-request-ends-run",
  // When the result of a run cannot be stored, the engine goes on with the run once its claim is a minute old by the
  // clock. When somebody sets the clock back meanwhile, the claim lies ahead of it. So the run stands still for as long
  // as the clock was set back, or until Core starts again.
  "clock-set-back-holds-a-claim",
]);
