import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Production } from "../production";
import type { Chooser, Decisions } from "./decisions";
import { hostNow, installVirtualGlobals } from "./globals";
import { installFollowedFiles } from "./host-files";
import type { SimulatedProcess } from "./process";
import { installFollowedDatabases } from "./sqlite";
import {
  Simulation,
  SimulationStopped,
  type DecisionPoint,
  type Limits,
  type Violation,
} from "./simulation";

export type Parameters = Readonly<Record<string, number | string>>;

export interface World {
  readonly processes: readonly SimulatedProcess[];
  /** Services that can fail for all processes at once. Asked after every event, like the processes. */
  readonly services?: readonly { disturbAround(event: string): void }[];
  /** Checked after every event. */
  check(): void;
  /** Whether the workload has nothing more to submit. */
  readonly submitted: boolean;
  /** Runs once when the faults stop. */
  afterFaults(): void;
  /** What keeps the system from being settled once faults have stopped. Empty when it is settled. */
  outstanding(): readonly string[];
  /** Submits one more unit of ordinary work to a settled system. */
  probe(): void;
  /**
   * States that production is in at the end of the case, such as those of its records. A campaign looks for cases
   * that reach new ones, so they must have no text and no number of the case.
   */
  features?(): readonly string[];
  close(): void;
}

export interface Scenario {
  readonly name: string;
  /** How many cases of a campaign it gets for each one of a scenario without a share. */
  readonly share?: number;
  readonly limits: Limits;
  /** Other limits, for the cases that need them. */
  limitsFor?(parameters: Parameters): Limits | undefined;
  /** From the end of faults until everything must be settled. */
  readonly recoveryMs: number;
  readonly rates: Readonly<Record<string, readonly number[]>>;
  parameters(random: () => number): Parameters;
  /** The settings that an exhaustive exploration covers. */
  readonly exhaustive: readonly Parameters[];
  /** Smaller parameters to try when a failure is minimized. */
  simpler(parameters: Parameters): readonly Parameters[];
  create(input: {
    readonly simulation: Simulation;
    readonly production: Production;
    readonly parameters: Parameters;
    readonly directory: string;
  }): Promise<World>;
}

export type Outcome =
  | { readonly kind: "passed" }
  | { readonly kind: "violation"; readonly violation: Violation }
  | { readonly kind: "exhausted" | "defect"; readonly detail: string };

export type CaseResult = {
  readonly outcome: Outcome;
  readonly decisions: Decisions;
  readonly points: readonly DecisionPoint[];
  readonly trace: readonly string[];
  readonly traceHash: string;
  readonly events: number;
  readonly virtualMs: number;
  readonly hostMs: number;
  readonly crashes: number;
  /** What the scenario says about the states that production reached. */
  readonly reported: readonly string[];
};

/** An error of a program that the simulated process started. Unhandled, it ends that program only. */
export class ProgramRejection extends Error {
  constructor(
    message: string,
    readonly endProgram: () => void,
  ) {
    super(message);
  }

  static override [Symbol.hasInstance](value: unknown): boolean {
    return typeof value === "object" && value !== null && "endProgram" in value;
  }
}

let casesRunning = 0;

export async function runCase(input: {
  readonly scenario: Scenario;
  readonly production: Production;
  readonly parameters: Parameters;
  readonly chooser: Chooser;
  /** Set when other work shares this process, so that a call from outside the case is not a defect. */
  readonly sharedHost?: boolean;
}): Promise<CaseResult> {
  if (casesRunning > 0) throw new Error("A process runs one simulated case at a time");
  casesRunning += 1;
  const startedAt = hostNow();
  const { scenario, production, parameters } = input;
  const temporary = await mkdtemp(path.join(tmpdir(), "lilac-simulation-"));
  // Core shortens the middle of a long path, and then what is left of it has to be the same in each run.
  const directory = path.join(temporary, "directory");
  await mkdir(directory);
  const limits = scenario.limitsFor?.(parameters) ?? scenario.limits;
  const simulation = new Simulation(input.chooser, limits);
  const world = await scenario.create({ simulation, production, parameters, directory });
  let outcome: Outcome = { kind: "passed" };
  let reported: readonly string[] = [];
  const globals = installVirtualGlobals((source) => {
    if (!input.sharedHost)
      simulation.report(`${source} was called outside every simulated instance`);
  });
  const files = installFollowedFiles(directory);
  const databases = installFollowedDatabases();
  let isOver = false;
  const onUnhandled = (reason: unknown): void => {
    // What is left of a life can still run into the end of the case.
    if (isOver) return;
    if (reason instanceof ProgramRejection) return reason.endProgram();
    if (world.processes.some(({ generation }) => generation?.isExiting)) return;
    // The host does not say whose promise it was.
    const failed = [...generations(world)].find((life) => life.failedStatements.length > 0);
    if (failed) failed.uncaught("what nobody catches", reason);
    else simulation.rejected("what nobody catches", reason);
  };
  process.on("unhandledRejection", onUnhandled);
  process.on("uncaughtException", onUnhandled);
  try {
    await drive(simulation, world, scenario, limits);
  } catch (error) {
    if (!(error instanceof SimulationStopped)) throw error;
    outcome = error.outcome;
  } finally {
    isOver = true;
    globals[Symbol.dispose]();
    files[Symbol.dispose]();
    reported = world.features?.() ?? [];
    for (const simulated of world.processes) simulated.reclaim();
    databases[Symbol.dispose]();
    world.close();
    await rm(temporary, { recursive: true, force: true });
    process.off("unhandledRejection", onUnhandled);
    process.off("uncaughtException", onUnhandled);
    casesRunning -= 1;
  }
  return {
    outcome,
    decisions: simulation.taken,
    points: simulation.points,
    trace: simulation.trace,
    traceHash: Bun.hash(simulation.trace.join("\n")).toString(16),
    events: simulation.executed,
    virtualMs: simulation.now,
    hostMs: hostNow() - startedAt,
    crashes: world.processes.reduce((total, process) => total + process.crashes, 0),
    reported,
  };
}

async function drive(
  simulation: Simulation,
  world: World,
  scenario: Scenario,
  limits: Limits,
): Promise<void> {
  let checkedAt: number | undefined;
  let waiting: { readonly moment: number; readonly for: readonly string[] } | undefined;
  /** At the same moment, a check and the question what is outstanding would find the same again. */
  const check = (): void => {
    // A check can change something itself, and then it is due again.
    const { moment } = simulation;
    if (checkedAt === moment) return;
    checkedAt = moment;
    world.check();
    // The world often learns what has happened only from its checks.
    waiting = undefined;
  };
  const outstanding = (): readonly string[] =>
    simulation.observe(() => {
      const { moment } = simulation;
      if (waiting?.moment !== moment) waiting = { moment, for: world.outstanding() };
      return waiting.for;
    });
  const advance = async (): Promise<boolean> => {
    const event = await simulation.step(generations(world));
    if (event === undefined) return false;
    simulation.observe(check);
    for (const process of world.processes) {
      process.crashAround(event);
      process.disturbAround(event);
    }
    for (const service of world.services ?? []) service.disturbAround(event);
    return true;
  };
  while (!world.submitted || outstanding().length > 0) {
    if (!(await advance())) break;
    if (simulation.now > limits.virtualMs / 2) break;
    if (simulation.executed > limits.events / 2) break;
  }
  const settled = async (): Promise<void> => {
    // The world expects more from now on, and no line says so.
    simulation.changed();
    await recover(simulation, world, scenario, outstanding, advance);
  };
  simulation.stopFaults();
  world.afterFaults();
  await settled();
  world.probe();
  await settled();
}

async function recover(
  simulation: Simulation,
  world: World,
  scenario: Scenario,
  outstanding: () => readonly string[],
  advance: () => Promise<boolean>,
): Promise<void> {
  // A pause or a downtime that was chosen just before the faults stopped still runs its full length.
  const recovering = Math.max(
    simulation.now,
    ...world.processes.map(({ blockedUntil }) => blockedUntil),
  );
  const deadline = recovering + scenario.recoveryMs;
  for (;;) {
    const left = outstanding();
    if (left.length === 0) return;
    if (simulation.now <= deadline && (await advance())) continue;
    simulation.violation({
      invariant: "recovery",
      operation: left[0]!.replace(/\d+/gu, "N"),
      detail: `Not settled ${scenario.recoveryMs} ms after the faults stopped: ${left.join("; ")}`,
    });
  }
}

function* generations(world: World) {
  for (const process of world.processes) if (process.generation) yield process.generation;
}
