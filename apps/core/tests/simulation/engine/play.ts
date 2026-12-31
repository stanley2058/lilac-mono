import type { Production } from "../production";
import { RecordedChooser, type Decisions } from "./decisions";
import { explore } from "./explore";
import { SimulatedProcess } from "./process";
import { runCase, type CaseResult, type Scenario } from "./run-case";
import type { Generation, Simulation } from "./simulation";

const DAY_MS = 24 * 60 * 60_000;

export type Play = {
  /** What a process named `core` does in each of its lives. */
  readonly life: (
    generation: Generation,
    simulation: Simulation,
    directory: string,
  ) => Promise<void>;
  /** Whether nothing is left to do. By default, once one life has reached its end. */
  readonly settled?: () => boolean;
  /** Looks at what is left when the case is over. */
  readonly close?: (directory: string) => void;
};

/** A scenario for tests of the simulator itself, with one process. */
export function scenarioOf(create: () => Play): Scenario {
  return {
    name: "test",
    limits: { events: 1_000, eventsPerInstant: 100, virtualMs: 20 * DAY_MS },
    recoveryMs: 10 * 60_000,
    rates: {},
    parameters: () => ({}),
    exhaustive: [],
    simpler: () => [],
    create({ simulation, directory }) {
      const play = create();
      let done = false;
      const core = new SimulatedProcess(simulation, "core", (generation) =>
        generation.task("life", async () => {
          await play.life(generation, simulation, directory);
          done = generation.alive;
        }),
      );
      core.startAfter(0);
      const settled = play.settled ?? (() => done);
      return Promise.resolve({
        processes: [core],
        submitted: true,
        afterFaults() {},
        check() {},
        outstanding: () => (settled() ? [] : ["core"]),
        probe() {},
        close: () => play.close?.(directory),
      });
    },
  };
}

type Input = { readonly production: Production; readonly create: () => Play };

export function play(
  { production, create }: Input,
  decisions: Decisions = {},
  kinds: readonly string[] = [],
): Promise<CaseResult> {
  const chooser = new RecordedChooser(decisions, kinds);
  const scenario = scenarioOf(create);
  return runCase({ scenario, production, parameters: {}, chooser, sharedHost: true });
}

/** Every case with one deviation, among them those of the kinds that only show on demand. */
export function playAll(
  { production, create }: Input,
  kinds: readonly string[],
): AsyncGenerator<CaseResult> {
  const scenario = scenarioOf(create);
  return explore({ scenario, production, parameters: {}, deviations: 1, kinds, sharedHost: true });
}
