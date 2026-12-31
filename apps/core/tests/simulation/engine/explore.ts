import type { Production } from "../production";
import { RecordedChooser, type Decisions } from "./decisions";
import { runCase, type CaseResult, type Parameters, type Scenario } from "./run-case";

/**
 * Runs every case that differs from the neutral one in at most `deviations` decisions. A deviation can
 * make new decisions possible, and those count as well.
 */
export async function* explore(input: {
  readonly scenario: Scenario;
  readonly production: Production;
  readonly parameters: Parameters;
  readonly deviations: number;
  /** See `Chooser.includes`. */
  readonly kinds?: readonly string[];
  readonly sharedHost?: boolean;
  /** Which cases this worker runs, by the position of their first deviation. */
  readonly share?: { readonly index: number; readonly of: number };
}): AsyncGenerator<CaseResult> {
  const { scenario, production, parameters, deviations, kinds, share, sharedHost } = input;
  async function* extend(decisions: Decisions, used: number): AsyncGenerator<CaseResult> {
    const chooser = new RecordedChooser(decisions, kinds);
    const result = await runCase({ scenario, production, parameters, chooser, sharedHost });
    if (used > 0 || !share || share.index === 0) yield result;
    if (used === deviations) return;
    const lastChosen = result.points.findLastIndex((point) => point.key in decisions);
    let position = 0;
    for (const { key, domain } of result.points.slice(lastChosen + 1)) {
      for (const value of domain.slice(1)) {
        position += 1;
        if (used === 0 && share && position % share.of !== share.index) continue;
        yield* extend({ ...decisions, [key]: value }, used + 1);
      }
    }
  }
  yield* extend({}, 0);
}
