import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SeededChooser } from "../engine/decisions";
import { installVirtualGlobals } from "../engine/globals";
import { SimulatedProcess } from "../engine/process";
import { Simulation } from "../engine/simulation";
import { loadGuestShell } from "../models/runner/guest-shell";
import { installRunner, type RunnerModule } from "../models/runner/install";
import { CommandHost } from "../models/runner/process";
import { playRunner, type PlayedRunner } from "./runner-play";

type ComparedRunner = {
  readonly seed: number;
  readonly trace: readonly string[];
  /** The first line in which the two differ. */
  readonly difference: string | undefined;
};
type Play = (runner: PlayedRunner) => Promise<readonly string[]>;

const LIMITS = { events: 100_000, eventsPerInstant: 5_000, virtualMs: 60 * 60_000 };

/** Plays with the model of the runner. The client is the real one in both. */
async function playOnModel(
  directory: string,
  module: RunnerModule,
  execution: string,
  play: Play,
): Promise<readonly string[]> {
  const guestShell = await loadGuestShell(execution);
  const simulation = new Simulation(new SeededChooser(1, {}), LIMITS);
  let played: readonly string[] | undefined;
  const core = new SimulatedProcess(simulation, "core", (generation) =>
    generation.task("plays", async () => {
      const runner = new module.LocalRunner() as PlayedRunner;
      played = await play(runner);
      await runner.close();
    }),
  );
  using _globals = installVirtualGlobals(() => {});
  using _runner = installRunner({
    host: new CommandHost(simulation, directory),
    directory,
    module,
    guestShell,
  });
  try {
    core.startAfter(0);
    while (!played) {
      const event = await simulation.step(core.generation ? [core.generation] : []);
      if (event === undefined)
        throw new Error(`The play stands still:\n${simulation.trace.at(-1)}`);
    }
    return played;
  } finally {
    core.reclaim();
  }
}

function firstDifference(model: readonly string[], real: readonly string[]): string | undefined {
  const at = Array.from({ length: Math.max(model.length, real.length) }).findIndex(
    (_, index) => model[index] !== real[index],
  );
  return at < 0 ? undefined : `line ${at} differs.\n  model:  ${model[at]}\n  runner: ${real[at]}`;
}

/** Plays each seed on the model and then on the real runner, in the same directory. */
export async function compareRunners(input: {
  readonly root: string;
  readonly seeds: readonly number[];
  readonly steps: number;
}): Promise<readonly ComparedRunner[]> {
  const execution = path.join(input.root, "packages/execution");
  const module = (await import(
    Bun.resolveSync("@stanley2058/lilac-remote-runner", execution)
  )) as RunnerModule;
  const scratch = await mkdtemp(path.join(tmpdir(), "lilac-runner-parity-"));
  const directory = path.join(scratch, "files");
  const compared: ComparedRunner[] = [];
  try {
    for (const seed of input.seeds) {
      const play: Play = (runner) => playRunner(seed, input.steps, directory, runner);
      await mkdir(directory);
      const model = await playOnModel(directory, module, execution, play);
      await rm(directory, { recursive: true });
      await mkdir(directory);
      const runner = new module.LocalRunner() as PlayedRunner;
      const real = await play(runner);
      await runner.close();
      await rm(directory, { recursive: true });
      compared.push({ seed, trace: real, difference: firstDifference(model, real) });
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return compared;
}
