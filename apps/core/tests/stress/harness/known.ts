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
  // One reader applies the text of all threads, about 11 ms for each paragraph.
  "many-threads": ["BLEED"],
  // The child process of a run does not wait for a write to end before it starts the next one.
  "large-prompts": ["FAILED"],
  // Each agent holds two of the 256 connections that wait for events.
  "wide-workflows": ["FAILED"],
  // Each agent reads the lifecycle events of all requests since the deployment began, twice.
  "agents-after-history": ["GROWTH"],
  // The index of a native thread is written anew after each turn. A Discord message that comes meanwhile
  // finds the database locked, does not wait, and is dropped.
  "index-while-active": ["LOSS"],
  // A run of Chinese characters is one word to the full-text index.
  "chinese-search": ["LOSS"],
  // A search that fails stops the search workers for good.
  "bad-search": ["POISON"],
  // The reply without text throws where nothing catches it. The thread counts as not tried.
  "empty-summary": ["EXIT", "POISON"],
  // The first search copies all messages into its own index in one step.
  "first-discovery": ["STALL"],
  // The cleanup treats an upload that was cut off as one that still runs.
  "crash-download": ["LEAK"],
  // The cleanup of a cut off upload needs a directory that only a complete one creates, and fails again
  // every minute.
  "crash-artifact": ["LEAK"],
  // The output that a command had written so far stays in /tmp.
  "crash-artifact-close": ["LEAK"],
  // The S3 writer takes everything at once and holds what the connection has not sent.
  "s3-large-upload": ["MEMORY"],
  // The same. When that lasts for three memory checks, Core ends itself.
  "s3-slow-upload": ["EXIT", "MEMORY"],
  // The page renders the whole answer again for each piece of it.
  "browser-stream": ["STALL"],
  // The page puts each row of a table in the document.
  "browser-table": ["STALL"],
  // The Markdown parser takes quadratic time for this.
  "browser-emphasis": ["STALL"],
  // The page asks Core about each link by itself, and Core allows 120 calls at once.
  "browser-links": ["FAILED"],
  // A page that has only a part of the turn cannot add a message to it, and loads the thread again.
  "browser-open-long-turn": ["AMPLIFY"],
  // One failed write makes the page delete its database, with all drafts.
  "browser-no-space": ["LOSS"],
};

/** Known failures that a case only meets in some runs, because of random timing or a value near a bound. */
const POSSIBLE: Readonly<Record<string, readonly Verdict[]>> = {
  // The cause of `crash-output`, when the crash comes while an event is applied. If Core then starts the
  // reply again, the late event puts a paragraph of the first try back.
  "random-crash": ["CORRUPT", "REPEAT"],
  // Each step decodes, hashes, copies, and stores the whole history again. With 1,000 turns, that takes
  // about 0.6 s at a time, and more on a busy machine.
  "turn-in-long-thread": ["STALL"],
  // Each new message makes Core read the delivery of every one that waits. It takes over 100 to notice.
  steers: ["STALL"],
  "wide-workflows": ["BLEED"],
  // The cause of `agents-after-history`, where each agent adds to what the others read. Small runs hide it.
  "many-agents": ["BLEED", "GROWTH"],
  // While the agents read, three health checks of Redis in a row can take over 1 s. Core then ends itself.
  "agents-after-history": ["EXIT", "POISON", "SHUTDOWN", "STUCK"],
  "many-threads": ["STALL"],
  // Turns and maintenance block Core, as in `turn-in-long-thread` and `old-turns-maintenance`.
  "index-while-active": ["SHUTDOWN", "STALL"],
  // A change in any thread between two calls of the page makes it load everything again. Now and then the
  // page gets through on its first try.
  "browser-open-busy": ["AMPLIFY"],
  // Core already refuses connections while it ends itself.
  "s3-slow-upload": ["BLEED"],
  // Reading 1,000 MiB back from memory gives other work few turns.
  "s3-large": ["STALL"],
  // The next cycle can come while the canary runs, or while Core stops.
  "old-threads-maintenance": ["BLEED", "SHUTDOWN"],
  "old-turns-maintenance": ["BLEED", "SHUTDOWN"],
};

export function check(id: string, findings: readonly Finding[]): void {
  const known = [...(KNOWN[id] ?? [])];
  const found = verdicts(findings).filter((verdict) => !POSSIBLE[id]?.includes(verdict));
  if (found.join() !== known.join())
    for (const { verdict, detail } of findings) console.log(`  ${id} ${verdict}: ${detail}`);
  expect({ id, verdicts: found }).toEqual({ id, verdicts: known });
}
