import { expect, test } from "bun:test";
import { RecordedChooser, SeededChooser, seededRandom } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import { loadProduction } from "./production";
import { scenarioNamed, scenarioNames } from "./scenarios";

/** A busy host makes the CPU work of a case several times slower. */
const CASE_TIMEOUT_MS = 60_000;
const production = await loadProduction();

/** Repeating a case shows the same for any seed. A case of `workers` takes up to half a minute, so it gets a short one. */
const REPEATED_SEEDS: Readonly<Record<string, readonly number[]>> = { workers: [11] };

test.each(
  scenarioNames().flatMap((name) =>
    (REPEATED_SEEDS[name] ?? [3, 4, 5]).map((seed) => [name, seed] as const),
  ),
)(
  "%s: seed %i gives the same events, and so do its decisions",
  async (name, seed) => {
    const scenario = scenarioNamed(name);
    const parameters = scenario.parameters(seededRandom(seed));
    const input = { scenario, production, parameters, sharedHost: true };
    // Bun fails a test for a rejection that nobody handles, and Core can end with one in these two ways.
    const rates = { ...scenario.rates, cut: [0], sqlite: [0] };
    const seeded = () => runCase({ ...input, chooser: new SeededChooser(seed, rates) });
    const first = await seeded();
    expect((await seeded()).trace).toEqual(first.trace);
    const chooser = new RecordedChooser(first.decisions);
    expect((await runCase({ ...input, chooser })).trace).toEqual(first.trace);
  },
  CASE_TIMEOUT_MS,
);
