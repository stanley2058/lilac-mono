import type { Finding, Lane, Outcome, StressCase } from "./audit";

const MAX_GROWTH_PER_DOUBLING = 2.6;
/** A small turn should not depend on history that has nothing to do with it. */
export const MAX_HISTORY_GROWTH_PER_DOUBLING = 1.3;
/** Below these, the fixed cost of a turn hides the growth. */
const MIN_INSTRUCTIONS = 5e9;
const MIN_WRITTEN_BYTES = 32 * 1024 * 1024;

export function growth(
  what: string,
  before: number | null | undefined,
  after: number | null,
  minimum = MIN_INSTRUCTIONS,
  limit = MAX_GROWTH_PER_DOUBLING,
): Finding[] {
  if (!before || !after || after < minimum) return [];
  const ratio = after / before;
  if (ratio <= limit) return [];
  return [
    { verdict: "GROWTH", detail: `twice the size took ${ratio.toFixed(1)} times the ${what}` },
  ];
}

/** Runs one case at doubling sizes. Linear work costs 2 times as much per step, quadratic 4 times. */
export async function ladder(
  lane: Lane,
  sizes: readonly number[],
  caseOf: (bytes: number) => StressCase,
  budgetMs: number,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const began = performance.now();
  let previous: Outcome | undefined;
  for (const bytes of sizes) {
    if (performance.now() - began > budgetMs) break;
    const outcome = await lane.run(caseOf(bytes));
    findings.push(...outcome.findings);
    if (outcome.findings.some(({ verdict }) => verdict === "STUCK" || verdict === "EXIT")) break;
    if (previous)
      findings.push(
        ...growth("instructions", previous.instructions, outcome.instructions),
        ...growth("writes", previous.writtenBytes, outcome.writtenBytes, MIN_WRITTEN_BYTES),
      );
    previous = outcome;
  }
  for (const { verdict, detail } of findings)
    if (verdict === "GROWTH") console.log(`  ${verdict}: ${detail}`);
  return findings;
}
