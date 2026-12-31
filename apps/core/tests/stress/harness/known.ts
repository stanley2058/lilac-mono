import { expect } from "bun:test";
import { verdicts, type Finding, type Verdict } from "./audit";

/**
 * Failures the harness is expected to find. A case fails when its verdicts differ from its entry
 * here, so a new failure and a fixed one both show. Remove the entry with the fix.
 */
const KNOWN: Readonly<Record<string, readonly Verdict[]>> = {
  // Each paragraph reads and rewrites the whole stored turn.
  "paragraphs-growth": ["GROWTH"],
  // A write that fails for lack of space ends the process.
  "full-disk": ["EXIT"],
  // Core publishes a prepared request again only when it starts, so the user gets no answer until then.
  "lost-claim-reply": ["LOSS"],
  // A text edit refuses a file that is not valid UTF-8, because it would change the other bytes too.
  "edit-invalid-text": ["FAILED"],
  // Each of about 375 agents takes about 2 MiB while it waits for the model.
  "full-pool-mentions": ["MEMORY"],
};

/** What a possible failure looks like, with the number that its limit applies to. */
const MEASURED: Partial<Record<Verdict, RegExp>> = {
  STALL: /^Core did not answer for (\d+) ms$/u,
  SHUTDOWN: /^SIGTERM took (\d+) ms and exited with 0[,:]/u,
  MEMORY: /^RSS went from .+ to ([\d.]+) MiB$/u,
  BLEED: /^the canary took (\d+) ms/u,
};

/** What it looks like in one case only. */
const MEASURED_IN: Readonly<Record<string, Partial<Record<Verdict, RegExp>>>> = {
  // The reply meets a closed bus. Core reports that as its only fatal error, with its last message, and
  // ends with 1.
  "stop-while-busy": {
    SHUTDOWN:
      /^SIGTERM took (\d+) ms and exited with (?:0:|1: \S+ \[ERROR\] \[core-main\] Fatal process error during shutdown; exiting immediately \{ trigger: 'fatalReporter', error: 'Native output publication failed', causes: \[\] \}$)/u,
  },
};

/**
 * Known failures that a case only meets in some runs, because of random timing or a value near a bound,
 * and how far they may go, in ms or MiB: twice the bound, or about 1.5 times the most that was seen.
 */
const POSSIBLE: Readonly<Record<string, Partial<Record<Verdict, number>>>> = {
  // The reply has no blank line, so Core holds all 16 MiB until the end and handles them as one event.
  // On a busy machine, that takes longer than Core waits for it, and the next start continues with the
  // stored reply.
  "stop-while-busy": { MEMORY: 2_000, SHUTDOWN: 10_000 },
  // Each step decodes, hashes, and stores the whole history again. With 1,000 turns, that takes about
  // 0.5 s at a time, and more on a busy machine.
  "turn-in-long-thread": { STALL: 3_000 },
  // 192 agents start at once and share one thread with everything else. A busy machine needs seconds for it.
  "wide-workflows": { BLEED: 15_000 },
  // The canary waits behind 30 answers that start together: 0.7 s alone, and up to 2.8 s beside other lanes.
  "many-threads": { BLEED: 4_000, STALL: 3_000 },
  // About 375 agents start, wait, and end together, on one thread with everything else.
  "full-pool-mentions": { STALL: 3_000 },
  // Turns block Core, as in `turn-in-long-thread`.
  "index-while-active": { SHUTDOWN: 10_000, STALL: 3_000 },
  // The document of a page takes about 1,000 times its size until the parser is done. On a busy machine,
  // the parser can meet its deadline before that.
  "large-web-page": { MEMORY: 2_000 },
  // Reading 1,000 MiB back from memory gives other work few turns.
  "s3-large": { STALL: 3_000 },
};

function isPossible(id: string, { verdict, detail }: Finding): boolean {
  const limit = POSSIBLE[id]?.[verdict];
  const form = MEASURED_IN[id]?.[verdict] ?? MEASURED[verdict];
  const measured = form?.exec(detail)?.[1];
  return limit !== undefined && measured !== undefined && Number(measured) <= limit;
}

export function check(id: string, findings: readonly Finding[]): void {
  const known = [...(KNOWN[id] ?? [])];
  const found = verdicts(findings.filter((finding) => !isPossible(id, finding)));
  if (found.join() !== known.join())
    for (const { verdict, detail } of findings) console.log(`  ${id} ${verdict}: ${detail}`);
  expect({ id, verdicts: found }).toEqual({ id, verdicts: known });
}
