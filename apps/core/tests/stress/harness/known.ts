import { expect } from "bun:test";
import { verdicts, type Finding, type Verdict } from "./audit";

/**
 * Failures the harness is expected to find. A case fails when its verdicts differ from its entry
 * here, so a new failure and a fixed one both show. Remove the entry with the fix.
 */
const KNOWN: Readonly<Record<string, readonly Verdict[]>> = {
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
  // linkProjectedMessages goes through every stored turn, at each start and once a minute. For each
  // message, it searches the whole thread.
  "old-threads-maintenance": ["STALL"],
  "old-turns": ["GROWTH"],
  "old-turns-maintenance": ["STALL"],
  // Each load of the thread list goes through every thread of the user.
  "old-threads": ["GROWTH"],
  // The preview of a direct message can be empty text, which the reply schema rejects.
  "blank-dm-answer": ["BLEED", "EXIT", "POISON", "STUCK"],
  // The store accepts a name of 1,024 characters, the event schema 512. The event stays in Redis.
  "attachment-name-513": ["DEADLETTER", "POISON", "STUCK"],
  // The model is not told which command had started, so it cannot know that it may have had an effect.
  "crash-tool-call": ["LOSS"],
  // An event whose reader is gone waits for its 60 s lease. The next reader takes newer events first, so
  // this one lands at the end of the text.
  "lost-redis-reply": ["CORRUPT"],
  "crash-output": ["CORRUPT"],
  "stop-output": ["CORRUPT"],
  // The timer that enforces the shutdown deadline runs on the blocked event loop.
  "stop-while-busy": ["MEMORY", "SHUTDOWN", "STALL"],
  // A write that fails for lack of space ends the process.
  "full-disk": ["EXIT"],
  // The retry rules search the message of a permanent error for numbers and words.
  "large-provider-error": ["REPEAT"],
  // In a text without a space, the redaction of one credential takes everything that follows it.
  "bash-long-line": ["LOSS"],
  // Output and errors share one filter, so an escape that output leaves open hides the errors.
  "bash-open-escape": ["LOSS"],
  // The search for authorization headers starts again at each blank line and runs through the rest.
  "mcp-blank-lines": ["STALL"],
  // A new artifact removes older ones of the session, also those that the same step returned.
  "many-large-results": ["LOSS"],
  // The default search leaves out files of about 10 MB and more, and says that nothing was left out.
  "search-large-file": ["LOSS"],
  // The index follows files through a watcher, about 100 ms behind.
  "search-after-write": ["LOSS"],
  // The log keeps the first 50 MiB, so the report shows the end of those.
  "large-job": ["LOSS"],
  // Pages are cut at a byte, which can be in the middle of a character.
  "job-pages": ["CORRUPT", "LOSS"],
  // The hash of the decoded text never equals the hash of these bytes.
  "edit-invalid-text": ["FAILED"],
  // Linux takes at most 128 KiB for one argument.
  "large-command": ["OPAQUE"],
  // A read has no way to be cancelled.
  "read-pipe": ["POISON", "SHUTDOWN", "STUCK"],
  // The error of a summary request that is too large is lost, so Core does not try again with less text.
  "wide-step-cjk": ["FAILED", "LOSS", "POISON"],
  // The statistics of a finished run write each byte of an image as JSON, once for each step.
  "image-steps": ["STALL"],
  // OpenAI-compatible providers get the image as base64 text, which no context window holds.
  "tool-image": ["FAILED", "POISON"],
  // A number in the message of a permanent error looks like a status code of a temporary one.
  "refused-image-in-bytes": ["FAILED", "REPEAT"],
  // A compaction does not count as activity, and each new attempt starts it from the beginning.
  "slow-compaction": ["FAILED", "LOSS", "POISON"],
  // Core counts its instructions and tools as about four times what they are. In a small context, it
  // therefore compacts too early, and puts a summary in the place of a prompt that would have fit.
  "small-context-turns": ["AMPLIFY"],
  "small-context-prompt": ["LOSS"],
  "smaller-context": ["FAILED"],
};

/** Known failures that a case only meets in some runs, because of random timing or a value near a bound. */
const POSSIBLE: Readonly<Record<string, readonly Verdict[]>> = {
  // The cause of `crash-output`, when the crash comes while an event is applied. If Core then starts the
  // reply again, the late event puts a paragraph of the first try back.
  "random-crash": ["CORRUPT", "REPEAT"],
  // Each step decodes, hashes, copies, and stores the whole history again. With 1,000 turns, that takes
  // about 0.6 s at a time, and more on a busy machine.
  "turn-in-long-thread": ["STALL"],
  // The next cycle can come while the canary runs.
  "old-threads-maintenance": ["BLEED"],
  "old-turns-maintenance": ["BLEED"],
};

export function check(id: string, findings: readonly Finding[]): void {
  const known = [...(KNOWN[id] ?? [])];
  const found = verdicts(findings).filter((verdict) => !POSSIBLE[id]?.includes(verdict));
  if (found.join() !== known.join())
    for (const { verdict, detail } of findings) console.log(`  ${id} ${verdict}: ${detail}`);
  expect({ id, verdicts: found }).toEqual({ id, verdicts: known });
}
