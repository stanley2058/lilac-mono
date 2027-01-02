import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import type { Domain } from "../../engine/decisions";
import type { Generation } from "../../engine/simulation";
import type { SimulatedCore } from "../../models/core";
import type { Plan } from "../workflow/plans";
import { unfinished as isActive, type Schedule } from "../workflow/schedule";
import { WorkflowTables } from "../workflow/tables";
import { Users as WorkflowUsers, type Asker, type Core } from "../workflow/users";
import { workflowLimitsOf } from "../../models/model-conduct";
import type { CoreState, WorkState } from "./state";
import { GAPS } from "./users";

const MINUTE_MS = 60_000;
/**
 * Longer than a case. The runs of the tool wait a little longer than the one without it, because the artifact of its
 * source does not exist, and two equal sources have the same artifact.
 */
const IDLE_TIMEOUT_MS = 60 * MINUTE_MS;
/** How far ahead users set a timestamp. */
const TIMESTAMP_MS = 20_000;
/** Longer than two times of a cron trigger are apart, so that it fires without faults too. */
const LAST_TIMES_MS = 100_000;
/** After so many times, a cron trigger shows nothing new. */
const ENOUGH_TIMES = 4;
/** Apart from the run that a case can have without the tool. */
export const FIRST_RUN = 11;

/** What starts the runs of a case. */
const STARTS: Domain = ["users", "timestamp", "cron", "all"];
const POLICIES: Domain = ["skip coalesce", "each coalesce", "skip parallel", "each parallel"];
/** What a user of the surface does. */
export type RunPeople = {
  readonly asker: Asker;
  /** Acts on a Core that is ready. */
  act(what: string, delay: number, act: (core: SimulatedCore) => void): void;
  /** A run has begun to wait for a reply. This is the `index`th one of the case. */
  hear(index: number): void;
};

/** People who start workflows, let a clock start them, stop them and go on with them. */
export class RunUsers {
  readonly people: WorkflowUsers;
  readonly #cores = new Map<Generation, Core>();
  readonly #seen = new Set<string>();
  readonly #asked = new Set<string>();
  /** The cron triggers that somebody has ended. */
  readonly #ended = new Set<string>();
  /** When users want no more runs. */
  #isLate = false;

  constructor(
    private readonly state: WorkState & Pick<CoreState, "directory" | "stopping">,
    private readonly users: RunPeople,
    private readonly tables: WorkflowTables,
    input: {
      readonly plan: Plan;
      readonly maxActiveRuns: number;
      readonly nameOf: (runId: string) => string;
      readonly schedules: Map<string, Schedule>;
    },
  ) {
    const { simulation, directory, parameters } = state;
    this.people = new WorkflowUsers({
      ...input,
      simulation,
      directory,
      idleTimeoutMs:
        (workflowLimitsOf(state.model.conduct.kind).idleTimeoutMs ?? IDLE_TIMEOUT_MS) + 1_000,
      outages: parameters.redis === "outages" || parameters.server === "full",
      blobFailures: () => 0,
      isStopping: (generation) => state.stopping.has(generation),
      asker: users.asker,
      runs() {
        tables.refresh();
        return tables.runs();
      },
      triggers() {
        tables.refresh();
        return tables.triggers();
      },
    });
  }

  /** What users ask for in this case. */
  begin(): void {
    const { simulation, parameters } = this.state;
    const starts = String(simulation.choose("starts:runs", STARTS));
    const isTimed = starts === "timestamp" || starts === "all";
    // To make up for days would take longer than a case.
    const isPeriodic = (starts === "cron" || starts === "all") && parameters.clock === "steady";
    const gapOf = (name: string): number => Number(simulation.choose(`gap:${name}`, GAPS));
    this.people.start(FIRST_RUN, gapOf(`run-${FIRST_RUN}`), true);
    if (!isPeriodic) this.people.start(FIRST_RUN + 1, gapOf(`run-${FIRST_RUN + 1}`));
    if (isTimed) {
      const plan = (now: number): Schedule => ({ kind: "timestamp", at: now + TIMESTAMP_MS });
      this.people.schedule({ index: 1, delay: gapOf("trigger-1"), plan, repeats: true });
    }
    if (!isPeriodic) return;
    const [missed, overlap] = String(simulation.choose("policy:trigger-2", POLICIES)).split(" ");
    const plan = (): Schedule => ({
      kind: "cron",
      zone: "minutely",
      skipMissed: missed === "skip",
      overlap: overlap === "parallel" ? "parallel" : "coalesce",
    });
    this.people.schedule({ index: 2, delay: gapOf("trigger-2"), plan, repeats: true });
  }

  /** A life of Core has its tool, and users reach that once it has started. */
  meet(generation: Generation, tool: Core["tool"], blobStore: BlobStore): void {
    const { simulation } = this.state;
    const greet = ({ generation: living, bus, stop }: SimulatedCore): void => {
      // This life has ended before it was ready, and the next one has a tool of its own.
      if (living !== generation || this.#cores.has(living)) return;
      const core: Core = { generation, bus, tool, blobStore, readyAt: simulation.now, stop };
      this.#cores.set(generation, core);
      generation.task("users save their workflow", () => this.people.coreIsReady(core));
    };
    this.users.act(`looks for the workflows of ${generation.id}`, 0, greet);
  }

  /** `isOver` is whether faults and changes of mind have ended. */
  look(isOver: boolean, sinceOf: (runId: string) => number): void {
    for (const { id, state, origin } of this.tables.runs()) {
      if (!isFromTool(origin)) continue;
      if (!this.#seen.has(id)) this.people.sees(id);
      this.#seen.add(id);
      if (isOver && state === "paused") this.people.settle(id, sinceOf(id));
    }
    const waits = this.tables.read<{ readonly run: string }>(
      `SELECT run_id AS run FROM workflow_waits WHERE match_kind = 'reply' AND state = 'pending'`,
    );
    for (const { run } of waits) if (!this.#asked.has(run)) this.#hear(run);
    this.#endPeriods();
  }

  /** A cron trigger fires for ever, so somebody has to end it. */
  finish(): void {
    this.users.act("wants no more runs", LAST_TIMES_MS, () => {
      this.#isLate = true;
    });
  }

  #endPeriods(): void {
    for (const { id, origin, state } of this.tables.triggers()) {
      if (state !== "active" || this.#ended.has(id)) continue;
      if (this.people.schedules.get(origin)?.kind !== "cron") continue;
      const times = this.tables.runs().filter((run) => run.origin === origin).length;
      if (!this.#isLate && times < ENOUGH_TIMES) continue;
      this.#ended.add(id);
      this.people.cancelTrigger(id, origin, 0);
    }
  }

  unfinished(isOver: boolean): readonly string[] {
    const waiting = [...this.people.pending].map((origin) => `${origin} is not accepted`);
    for (const { origin, state } of this.tables.triggers()) {
      const isEndless = this.people.schedules.get(origin)?.kind === "cron";
      // A timestamp stays active until its run has ended, and that is for the checks of the run.
      const isAtWork = this.tables.runs().some((run) => run.origin === origin && isActive(run));
      if (!isEndless && isAtWork) continue;
      if (state === "active" && (isOver || !isEndless)) waiting.push(`${origin} is active`);
    }
    return waiting;
  }

  #hear(run: string): void {
    this.#asked.add(run);
    this.users.hear(this.#asked.size);
  }
}

/** Whether users or their triggers have started the run with the tool. */
export function isFromTool(origin: string): boolean {
  return origin.startsWith("start-") || origin.startsWith("trigger-");
}
