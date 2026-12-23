import type { Finding, Lane, Outcome, StressCase } from "./audit";

export type Work = Pick<Outcome, "instructions" | "writtenBytes">;
type GrowthBound = {
  readonly perDoubling: number;
  /** Below these, the fixed cost of a turn hides the growth. */
  readonly instructions: number;
  readonly writtenBytes: number;
};

const PAYLOAD: GrowthBound = {
  perDoubling: 2.6,
  instructions: 5e9,
  writtenBytes: 32 * 1024 * 1024,
};
/** A small turn should not depend on history that has nothing to do with it. */
export const HISTORY: GrowthBound = {
  perDoubling: 1.3,
  instructions: 1e9,
  writtenBytes: 2 * 1024 * 1024,
};

/** Compares the work for a size with the work for half of it. */
export function growth(
  what: string,
  before: Work | undefined,
  after: Work,
  bound = PAYLOAD,
): Finding[] {
  if (!before) return [];
  if (before.instructions === null || after.instructions === null)
    console.log(`  the instructions ${what} are not compared, because perf did not count them`);
  return (["instructions", "writtenBytes"] as const).flatMap((unit): Finding[] => {
    const from = before[unit];
    const to = after[unit];
    if (!from || !to || to < bound[unit] || to / from <= bound.perDoubling) return [];
    const detail = `twice the size took ${(to / from).toFixed(1)} times the ${unit} ${what}`;
    return [{ verdict: "GROWTH", detail }];
  });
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
    findings.push(...growth("for a reply", previous, outcome));
    previous = outcome;
  }
  for (const { verdict, detail } of findings)
    if (verdict === "GROWTH") console.log(`  ${verdict}: ${detail}`);
  return findings;
}
