import { expect } from "bun:test";
import { verdicts, type Finding, type Verdict } from "./audit";

/**
 * Failures the harness is expected to find. A case fails when its verdicts differ from its entry
 * here, so a new failure and a fixed one both show. Remove the entry with the fix.
 */
const KNOWN: Readonly<Record<string, readonly Verdict[]>> = {
  // Each paragraph reads and rewrites the whole stored turn.
  "paragraphs-growth": ["GROWTH"],
  // The reply has no blank line, so Core holds all 16 MiB until the end and handles them as one event.
  "stop-while-busy": ["MEMORY"],
  // A write that fails for lack of space ends the process.
  "full-disk": ["EXIT"],
  // In a text without a space, the redaction of one credential takes everything that follows it.
  "bash-long-line": ["LOSS"],
  // Output and errors share one filter, so an escape that output leaves open hides the errors.
  "bash-open-escape": ["LOSS"],
  // The search for authorization headers starts again at each blank line and runs through the rest.
  "mcp-blank-lines": ["STALL"],
  // A new artifact removes older ones of the session, also those that the same step returned.
  "many-large-results": ["LOSS"],
  // The log keeps the first 50 MiB, so the report shows the end of those.
  "large-job": ["LOSS"],
  // Pages are cut at a byte, which can be in the middle of a character.
  "job-pages": ["CORRUPT", "LOSS"],
  // A text edit refuses a file that is not valid UTF-8, because it would change the other bytes too.
  "edit-invalid-text": ["FAILED"],
  // Linux takes at most 128 KiB for one argument.
  "large-command": ["OPAQUE"],
  // OpenAI-compatible providers get the image as base64 text, which no context window holds.
  "tool-image": ["FAILED", "POISON"],
  // A compaction does not count as activity, and each new attempt starts it from the beginning.
  "slow-compaction": ["FAILED", "LOSS", "POISON"],
  // The child process of a run does not wait for a write to end before it starts the next one.
  "large-prompts": ["FAILED"],
  // Each of the 505 agents takes about 2 MiB while it waits for the model.
  "full-pool-mentions": ["MEMORY"],
  // The output that a command had written so far stays in /tmp.
  "crash-artifact-close": ["LEAK"],
  // The page puts each row of a table in the document.
  "browser-table": ["STALL"],
  // The Markdown parser takes quadratic time for this.
  "browser-emphasis": ["STALL"],
};

/** Known failures that a case only meets in some runs, because of random timing or a value near a bound. */
const POSSIBLE: Readonly<Record<string, readonly Verdict[]>> = {
  // Each step decodes, hashes, copies, and stores the whole history again. With 1,000 turns, that takes
  // about 0.6 s at a time, and more on a busy machine.
  "turn-in-long-thread": ["STALL"],
  // 192 agents start at once and share one thread with everything else. A busy machine needs seconds for it.
  "wide-workflows": ["BLEED"],
  "many-threads": ["STALL"],
  // Turns block Core, as in `turn-in-long-thread`.
  "index-while-active": ["SHUTDOWN", "STALL"],
  // Reading 1,000 MiB back from memory gives other work few turns.
  "s3-large": ["STALL"],
};

export function check(id: string, findings: readonly Finding[]): void {
  const known = [...(KNOWN[id] ?? [])];
  const found = verdicts(findings).filter((verdict) => !POSSIBLE[id]?.includes(verdict));
  if (found.join() !== known.join())
    for (const { verdict, detail } of findings) console.log(`  ${id} ${verdict}: ${detail}`);
  expect({ id, verdicts: found }).toEqual({ id, verdicts: known });
}
