import type { Domain } from "../../engine/decisions";
import { SimulatedProcess, type Outages } from "../../engine/process";
import { SimulationStopped, type Generation } from "../../engine/simulation";
import {
  DEFAULT_HARD_SHUTDOWN_DEADLINE_MS,
  STOP_LEAVES_MS,
} from "../../../../src/runtime/request-pipeline";
import type { SimulatedCore } from "../../models/core";
import { createLogs } from "../../models/logs";
import type { CoreProduction } from "../../production";
import { isLostDelivery, repairPublications } from "./known-faults";
import type { CoreState } from "./state";

const RESTART_MS = 1_000;
/** How long Core stays away after somebody stops it. The first one is what `docker restart` takes. */
export const STOPS: Domain = ["no", RESTART_MS, 0, 29_400, 61_000];

/** With more of them, Core only ever starts. */
const MOST_STOPS = 4;

/** What a life of Core goes through. Only a Core that is `ready` takes a signal. */
export type Moment = "starting" | "ready" | "stopping" | "ended";

/** What a case notes of the lives of its Core. */
export type LifeState = Pick<
  CoreState,
  | "simulation"
  | "redis"
  | "logs"
  | "core"
  | "live"
  | "stopping"
  | "stopped"
  | "drained"
  | "cutOff"
  | "hung"
  | "unhealthy"
  | "troubledUntil"
>;

type Life = {
  readonly generation: Generation;
  readonly handlers: ReturnType<CoreProduction["process"]["handlers"]["createProcessHandlers"]>;
  core: SimulatedCore | undefined;
  hasExited: boolean;
  isStopped: boolean;
};

function rootOf(error: Error): Error {
  return error.cause instanceof Error ? rootOf(error.cause) : error;
}

/**
 * The process of Core as main.ts and process-handlers.ts run it: how it starts, takes a signal, reacts to a fatal
 * error, and ends. The supervisor starts it again.
 */
export class CoreLife {
  readonly process: SimulatedProcess;
  #life: Life | undefined;
  #downMs = RESTART_MS;
  #stops = 0;

  constructor(
    private readonly state: LifeState,
    private readonly input: {
      readonly production: CoreProduction;
      /** Starts one Core. It tells of itself before it starts, so that a fatal error can stop it. */
      readonly start: (
        generation: Generation,
        created: (core: SimulatedCore) => void,
      ) => Promise<SimulatedCore>;
      readonly prepare: (generation: Generation) => void;
      readonly outages: Outages;
      /** Whether somebody stops Core at any moment. */
      readonly isStoppedAnytime: boolean;
      readonly onMoment: (moment: Moment) => void;
    },
  ) {
    this.process = new SimulatedProcess(
      state.simulation,
      "core",
      (generation) => this.#boot(generation),
      input.outages,
    );
  }

  /** The scenario asks this after each event, as it asks for crashes. */
  disturbAround(event: string): void {
    const generation = this.#life?.generation;
    if (!this.input.isStoppedAnytime || !generation?.alive || this.#stops === MOST_STOPS) return;
    if (this.state.stopping.has(generation)) return;
    const downMs = this.state.simulation.choose(`stop:core@${event}`, STOPS);
    if (downMs === "no") return;
    this.#stops += 1;
    this.terminate(Number(downMs));
  }

  /** SIGTERM. main.ts listens for it only once Core has started. Until then it ends the process at once. */
  terminate(downMs = RESTART_MS): void {
    const life = this.#life;
    if (!life?.generation.alive) return;
    this.#downMs = downMs;
    if (this.state.live?.generation !== life.generation) {
      this.process.exit("SIGTERM before it has started", downMs);
      this.input.onMoment("ended");
      return;
    }
    life.generation.note("receives SIGTERM");
    life.generation.task("signal", () => life.handlers.handleSignal("SIGTERM"));
  }

  /** What production calls for an error that it cannot go on with. */
  fatal(generation: Generation, error: unknown): void {
    if (error instanceof SimulationStopped) throw error;
    const life = this.#life;
    if (!generation.alive || life?.generation !== generation) return;
    this.#requireNoPanic(generation, error);
    life.handlers.reportFatalError(error instanceof Error ? error : new Error(String(error)));
  }

  /** As main.ts: the watchdog ends Core over the handler of an uncaught exception. */
  unhealthy(generation: Generation, checks: string): void {
    if (this.#life?.generation !== generation) return;
    const { state } = this;
    state.unhealthy.push({ generation, checks, at: state.simulation.now });
    this.#life.handlers.handleUncaughtException(
      new Error("runtime watchdog detected unhealthy state"),
    );
  }

  /** Production panics when a database fails it. */
  #requireNoPanic(generation: Generation, error: unknown): void {
    const { failedStatements } = generation;
    if (!(error instanceof Error) || error.name !== "Panic") return;
    if (failedStatements.length > 0 || isLostDelivery(this.state, error)) return;
    // After an error that ends it, Core does not wait for what still runs before it closes its databases.
    const isOrderly = this.state.stopping.get(generation)?.isOrderly ?? true;
    if (!isOrderly && rootOf(error).message === "Cannot use a closed database") return;
    this.state.simulation.violation({
      invariant: "core-does-not-panic",
      operation: error.message.replace(/[\d:].*$/u, "").trim(),
      detail: `${error.message}: ${String(error.cause)}`,
    });
  }

  #boot(generation: Generation): void {
    const { state, input } = this;
    this.#downMs = RESTART_MS;
    let exitCode: number | undefined;
    const life: Life = {
      generation,
      core: undefined,
      hasExited: false,
      isStopped: false,
      handlers: input.production.process.handlers.createProcessHandlers({
        logger: createLogs(state.simulation, state.logs)(generation),
        stop: (fatalError, hardDeadlineAtMs) => this.#stop(life, fatalError, hardDeadlineAtMs),
        getExitCode: () => exitCode,
        setExitCode: (code) => {
          exitCode = code;
        },
        exit: (code) => this.#exit(life, `with ${code}`) as never,
      }),
    };
    this.#life = life;
    state.core = generation;
    input.prepare(generation);
    generation.task("startup", () => this.#start(life));
    input.onMoment("starting");
  }

  async #start(life: Life): Promise<void> {
    const { generation } = life;
    try {
      const core = await this.input.start(generation, (created) => {
        life.core = created;
      });
      if (this.state.stopping.has(generation)) return;
      this.state.live = core;
      generation.note("ready");
    } catch (error) {
      if (error instanceof SimulationStopped) throw error;
      this.#requireNoPanic(generation, error);
      repairPublications(this.state, error);
      this.#exit(life, error instanceof Error ? error.message : String(error));
      return;
    }
    this.input.onMoment("ready");
  }

  async #stop(life: Life, fatalError?: Error, hardDeadlineAtMs?: number): Promise<void> {
    const { state } = this;
    const { generation, core } = life;
    const startedAt = state.simulation.now;
    state.stopping.set(generation, { at: startedAt, isOrderly: !fatalError });
    generation.isGivingUp = fatalError !== undefined;
    this.input.onMoment("stopping");
    await core?.stop(fatalError, hardDeadlineAtMs);
    life.isStopped = true;
    if (fatalError) return;
    state.stopped.add(generation);
    // A stop that runs out of time can cut off the last write of an answer, as a crash can.
    const drainMs = DEFAULT_HARD_SHUTDOWN_DEADLINE_MS - STOP_LEAVES_MS.drain;
    if (state.simulation.now - startedAt < drainMs) state.drained.add(generation);
  }

  #exit(life: Life, reason: string): void {
    const { generation } = life;
    if (life.hasExited || !generation.alive) return;
    life.hasExited = true;
    generation.isExiting = true;
    const isForced = this.state.stopping.has(generation) && !life.isStopped;
    // The exit itself disturbs the simulation.
    if (isForced) this.state.cutOff.set(generation, this.state.troubledUntil);
    // The code that ends the process runs on to the end of its turn.
    generation.after("exit", 0, () => {
      this.process.exit(isForced ? `${reason}, before it has stopped` : reason, this.#downMs);
      this.input.onMoment("ended");
    });
  }
}
