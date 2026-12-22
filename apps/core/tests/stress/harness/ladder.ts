import type { Finding, Lane, Outcome, StressCase } from "./audit";

const MAX_GROWTH_PER_DOUBLING = 2.6;
/** Below these, the fixed cost of a turn hides the growth. */
const MIN_INSTRUCTIONS = 5e9;
const MIN_WRITTEN_BYTES = 32 * 1024 * 1024;

function growth(
  what: string,
  before: number | null,
  after: number | null,
  minimum: number,
): Finding[] {
  if (!before || !after || after < minimum) return [];
  const ratio = after / before;
  if (ratio <= MAX_GROWTH_PER_DOUBLING) return [];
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
        ...growth("instructions", previous.instructions, outcome.instructions, MIN_INSTRUCTIONS),
        ...growth("writes", previous.writtenBytes, outcome.writtenBytes, MIN_WRITTEN_BYTES),
      );
    previous = outcome;
  }
  for (const { verdict, detail } of findings)
    if (verdict === "GROWTH") console.log(`  ${verdict}: ${detail}`);
  return findings;
}
