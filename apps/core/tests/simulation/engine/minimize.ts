import type { Production } from "../production";
import { RecordedChooser, type Decisions, type DecisionValue } from "./decisions";
import { hostNow } from "./globals";
import { RANDOM_VARIANT } from "./generation";
import { runCase, type CaseResult, type Parameters, type Scenario } from "./run-case";

export type Reduction = {
  readonly parameters: Parameters;
  readonly result: CaseResult;
  readonly runs: number;
  /** False when the time budget ended before nothing smaller failed. */
  readonly complete: boolean;
};

/** What makes two failures the same while one is reduced. */
export function failureKey(result: CaseResult): string | undefined {
  const { outcome } = result;
  if (outcome.kind === "passed") return undefined;
  if (outcome.kind !== "violation") return outcome.kind;
  return `${outcome.violation.invariant}/${outcome.violation.operation}`;
}

/**
 * Removes decisions, then moves the rest toward neutral, for as long as the same check still fails. A
 * removed decision takes its neutral value, so a smaller case is always a valid one.
 */
export async function minimize(input: {
  readonly scenario: Scenario;
  readonly production: Production;
  readonly parameters: Parameters;
  readonly decisions: Decisions;
  readonly budgetMs: number;
  /** Ends the reduction at the same point on every machine, which the time budget does not. */
  readonly maxRuns?: number;
}): Promise<Reduction> {
  const { scenario, production, budgetMs, maxRuns = Number.POSITIVE_INFINITY } = input;
  const deadline = hostNow() + budgetMs;
  let runs = 0;
  const run = (parameters: Parameters, decisions: Decisions): Promise<CaseResult> => {
    runs += 1;
    return runCase({ scenario, production, parameters, chooser: new RecordedChooser(decisions) });
  };
  let parameters = input.parameters;
  let result = await run(parameters, input.decisions);
  const wanted = failureKey(result);
  if (wanted === undefined) throw new Error("The case passes, so there is nothing to minimize");

  const inTime = (): boolean => runs < maxRuns && hostNow() < deadline;
  const accept = async (next: Parameters, decisions: Decisions): Promise<boolean> => {
    const candidate = await run(next, decisions);
    if (failureKey(candidate) !== wanted) return false;
    parameters = next;
    result = candidate;
    return true;
  };
  const simplifyParameters = async (): Promise<boolean> => {
    for (const next of scenario.simpler(parameters)) {
      if (await accept(next, result.decisions)) return true;
    }
    return false;
  };
  const removeDecisions = async (): Promise<boolean> => {
    let removed = false;
    let size = Math.ceil(Object.keys(result.decisions).length / 2);
    while (size >= 1 && inTime()) {
      let start = 0;
      while (start < Object.keys(result.decisions).length && inTime()) {
        const entries = Object.entries(result.decisions);
        const kept = [...entries.slice(0, start), ...entries.slice(start + size)];
        if (await accept(parameters, Object.fromEntries(kept))) removed = true;
        else start += size;
      }
      size = size === 1 ? 0 : Math.ceil(size / 2);
    }
    return removed;
  };
  const shrinkValues = async (): Promise<boolean> => {
    let shrunk = false;
    for (const key of Object.keys(result.decisions)) {
      // One variant of the randomness is as simple as another.
      if (key === RANDOM_VARIANT) continue;
      const domain: readonly DecisionValue[] =
        result.points.find((point) => point.key === key)?.domain ?? [];
      const smaller = domain.slice(1, Math.max(1, domain.indexOf(result.decisions[key]!)));
      for (const value of smaller) {
        if (!inTime() || !(key in result.decisions)) break;
        if (!(await accept(parameters, { ...result.decisions, [key]: value }))) continue;
        shrunk = true;
        break;
      }
    }
    return shrunk;
  };

  let progress = true;
  while (progress && inTime()) {
    const simpler = await simplifyParameters();
    const removed = await removeDecisions();
    const shrunk = await shrinkValues();
    progress = simpler || removed || shrunk;
  }
  return { parameters, result, runs, complete: !progress };
}
