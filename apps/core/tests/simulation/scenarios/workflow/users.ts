import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import type { LilacBus } from "@stanley2058/lilac-event-bus";
import type { Domain } from "../../engine/decisions";
import { SimulationStopped, type Generation, type Simulation } from "../../engine/simulation";
import type { WorkflowToolProduction } from "../../production";
import { planSource, type Plan } from "./plans";
import { CHANNEL, USER } from "./records";
import { CRONS, type Schedule } from "./schedule";
import type { RunRow, TriggerRow } from "./tables";

const DEFINITION = { scope: "personal", name: "simulated" };
/** An upload to a slow storage can expire. */
const ARTIFACT_FAILED = "Workflow artifact ";
const LOCKED = "Could not acquire the save lock";
/** Longer than the minute for which the lock of a save that a crash broke off counts, also when the clock moves. */
const LOCK_MS = 5 * 60_000;
const RETRY_MS = 5_000;
export const CANCELLATIONS: Domain = ["never", 0, 300, 3_000, 40_000];
/** Around the time of a timestamp, and later than the first fires of a cron trigger. */
const TRIGGER_CANCELLATIONS: Domain = ["never", 0, 19_900, 20_000, 20_400, 200_000];
const RESUMPTIONS: Domain = [1_000, 0, 200, 30_000, "never"];
const REPEATS: Domain = ["never", 0, 200, 5_000, 70_000];
const EDITS: Domain = [500, 0, 40_000];

type Tool = InstanceType<WorkflowToolProduction["tool"]["ProgrammaticWorkflow"]>;
/** A user, and the conversation that they ask in, by the IDs of their platform. */
export type Asker = {
  readonly platform: "discord" | "native";
  readonly sessionId: string;
  readonly userId: string;
  /** Whether the conversation is deleted, so that it can have no card for a run. */
  readonly isGone?: () => boolean;
};
const ON_DISCORD: Asker = { platform: "discord", sessionId: CHANNEL, userId: USER };
export type Core = {
  readonly generation: Generation;
  readonly bus: LilacBus;
  readonly tool: Tool;
  readonly blobStore: BlobStore;
  readonly readyAt: number;
  readonly stop: () => Promise<void>;
};
type Scheduling = {
  readonly index: number;
  readonly delay: number;
  readonly plan: (now: number) => Schedule;
  readonly repeats: boolean;
};
type Refusal = {
  readonly code?: string;
  readonly message: string;
  readonly details?: {
    readonly activeRuns?: number;
    readonly limit?: number;
    readonly runId?: string;
  };
};
/** Core refused because its storage had failed. */
class StorageFailed extends Error {}

type Answer = { readonly value: Record<string, unknown> } | { readonly refusal: Refusal };

/** People who start, cancel, pause and edit workflows through the tool of Core, and wait for a stopped Core. */
export class Users {
  core: Core | undefined;
  /** What users asked for, by the request that created the trigger. */
  readonly schedules: Map<string, Schedule>;
  readonly cancelledRuns = new Set<string>();
  readonly pausedRuns = new Set<string>();
  /** The life in which a save has begun that has no answer yet. */
  #savingIn: Generation | undefined;
  #lockedSince: number | undefined;
  /** The runs that a user has gone on with after the faults, by the moment of the pause. */
  readonly #settled = new Set<string>();
  #ending: ((core: Core) => Promise<unknown>) | undefined;
  readonly #waiting: Array<() => void> = [];
  /** What is asked for and does not exist yet. */
  readonly pending = new Set<string>();
  readonly #versions = new Map<string, Set<number>>();
  /** What each question that waits for its answer can have read. */
  readonly #readers = new Set<{ readonly versions: Set<number> }>();
  /** The last one that is saved, or 0. */
  #version = 0;
  /** The versions that can be in the file, because a save can end in the middle. */
  #current: ReadonlySet<number> = new Set();

  constructor(
    private readonly input: {
      readonly simulation: Simulation;
      readonly directory: string;
      readonly plan: Plan;
      readonly idleTimeoutMs: number;
      readonly nameOf: (runId: string) => string;
      readonly runs: () => readonly RunRow[];
      readonly triggers: () => readonly TriggerRow[];
      readonly maxActiveRuns: number;
      /** Whether Redis can be away for so long that the client gives up. */
      readonly outages: boolean;
      /** How many operations of the blob storage have failed. */
      readonly blobFailures: () => number;
      readonly isStopping: (generation: Generation) => boolean;
      /** Who asks, and where, by the IDs of the platform. */
      readonly asker?: Asker;
      readonly schedules?: Map<string, Schedule>;
    },
  ) {
    this.schedules = input.schedules ?? new Map();
  }

  /** The definition is there before anybody uses it. */
  async coreIsReady(core: Core): Promise<void> {
    while (this.#version === 0 && !this.input.isStopping(core.generation))
      await this.#save(core, 1).catch((error) => this.#pauses(core, error));
    if (this.input.isStopping(core.generation)) return;
    this.core = core;
    for (const act of this.#waiting.splice(0)) act();
  }

  /** Waits before another attempt, when only the storage has failed. */
  async #pauses({ generation }: Core, error: unknown): Promise<void> {
    if (error instanceof SimulationStopped) throw error;
    if (this.input.isStopping(generation)) return;
    if (!(error instanceof StorageFailed)) throw error;
    await new Promise<void>((resolve) => {
      generation.after("user asks again", RETRY_MS, resolve);
    });
  }

  versionsFor(origin: string): ReadonlySet<number> {
    return this.#versions.get(origin) ?? new Set();
  }

  /**
   * Runs `act` in a Core that is ready and does not stand still. Users ask again when it ends in the middle and
   * when its storage fails.
   */
  does(name: string, delay: number, act: (core: Core) => Promise<unknown>): void {
    const { simulation } = this.input;
    const attempt = (): void => {
      const { core } = this;
      if (!core?.generation.alive || this.input.isStopping(core.generation)) {
        this.#waiting.push(attempt);
        return;
      }
      const { generation } = core;
      if (generation.blockedUntil > simulation.now) return again(generation.blockedUntil);
      let done = act === this.#ending;
      generation.onEnd(() => {
        // The generation unwinds in reverse order. Retry interrupted calls before later requests made during shutdown.
        if (!done) this.#waiting.unshift(attempt);
      });
      generation.task(name, async () => {
        const settled = await act(core).then(
          () => "",
          (error: unknown) => {
            if (error instanceof SimulationStopped) throw error;
            // Keep the onEnd retry when shutdown closed a store underneath the tool.
            if (this.input.isStopping(generation)) return undefined;
            if (error instanceof StorageFailed) again(simulation.now + RETRY_MS);
            return error instanceof Error ? error.message : String(error);
          },
        );
        if (settled === undefined) return;
        done = true;
        if (settled) generation.note(`${name} failed: ${settled}`);
      });
    };
    const again = (at: number): void => {
      simulation.schedule({
        id: simulation.uniqueId(`user ${name}`),
        at,
        owner: undefined,
        run: attempt,
      });
    };
    again(simulation.now + delay);
  }

  /** Ends Core, once. */
  ends(delay: number, end: (core: Core) => Promise<unknown>): void {
    this.#ending = end;
    this.does("ends core", delay, end);
  }

  #failuresOf({ generation }: Core): number {
    return generation.failedStatements.length + this.input.blobFailures();
  }

  async #call(core: Core, id: string, input: object, origin: string): Promise<Answer> {
    const failures = this.#failuresOf(core);
    const requireStorage = (message: string): void => {
      if (this.#failuresOf(core) > failures || message.startsWith(ARTIFACT_FAILED))
        throw new StorageFailed(message);
    };
    const { platform, sessionId, userId } = this.input.asker ?? ON_DISCORD;
    const called = core.tool.call(id, input as Record<string, unknown>, {
      context: {
        requestId: origin,
        toolCallId: `call-${origin}`,
        sessionId,
        requestInitiatorSessionId: sessionId,
        requestClient: platform,
        requestInitiator: { platform, userId },
        // A project of the same name in every case, because its path is part of what runs are named by.
        cwd: "/",
      },
    });
    const result = await called.catch((error: Error) => {
      requireStorage(error.message);
      throw error;
    });
    const answer = result.match<Answer>({
      ok: (value) => ({ value: value as Record<string, unknown> }),
      err: (refusal) => ({ refusal: refusal as Refusal }),
    });
    if ("refusal" in answer) requireStorage(answer.refusal.message);
    return answer;
  }

  /** An edit names the source that it replaces. */
  async #save(core: Core, version: number): Promise<void> {
    const { plan, idleTimeoutMs } = this.input;
    const known = await this.#call(core, "workflow.definition.get", DEFINITION, "save");
    const replaced = "value" in known ? { expectedSha256: known.value.sourceSha256 } : {};
    const source = planSource(plan, { version, idleTimeoutMs });
    const input = { ...DEFINITION, source, ...replaced };
    this.#current = new Set([...this.#current, version]);
    for (const { versions } of this.#readers) versions.add(version);
    // The first refusal for the lock can be taken for another failure of the same moment.
    if (this.#savingIn && this.#savingIn !== core.generation)
      this.#lockedSince = this.input.simulation.now;
    this.#savingIn = core.generation;
    const saved = await this.#call(core, "workflow.definition.save", input, "save").finally(() => {
      if (core.generation.alive) this.#savingIn = undefined;
    });
    if ("refusal" in saved) {
      this.#waitsForLock(saved.refusal);
      return this.input.simulation.violation({
        invariant: "definition-can-be-saved",
        operation: "workflow.definition.save",
        detail: `version ${version} is refused: ${saved.refusal.message.replace(/, open .*$/u, "")}`,
      });
    }
    this.#version = version;
    this.#lockedSince = undefined;
    this.#current = new Set([version]);
    core.generation.note(`the definition has version ${version}`);
  }

  /** The user saves again while the lock of a save that a crash broke off can still count. */
  #waitsForLock({ message }: Refusal): void {
    if (!message.startsWith(LOCKED)) return;
    const { simulation } = this.input;
    if (simulation.now - (this.#lockedSince ?? -Infinity) > LOCK_MS) return;
    throw new StorageFailed(LOCKED);
  }

  /** Asks with `ask` while noting which versions of the definition it can have read. */
  async #reading<T>(core: Core, origin: string, ask: () => Promise<T>): Promise<T> {
    const versions = this.#versions.get(origin) ?? new Set<number>();
    this.#versions.set(origin, versions);
    for (const version of this.#current) versions.add(version);
    const reader = { versions };
    this.#readers.add(reader);
    return ask().finally(() => this.#readers.delete(reader));
  }

  edit(): void {
    const delay = Number(this.input.simulation.choose("gap:edit", EDITS));
    this.does("edits the definition", delay, (core) => this.#save(core, 2));
  }

  start(index: number, delay: number, repeats = false): void {
    const origin = `start-${index}`;
    this.pending.add(origin);
    const ask = (core: Core): Promise<void> => this.#start(core, index, origin);
    this.does(`starts run-${index}`, delay, ask);
    if (!repeats) return;
    const again = this.input.simulation.choose(`again:run-${index}`, REPEATS);
    if (again !== "never") this.does(`starts run-${index} again`, delay + Number(again), ask);
  }

  async #start(core: Core, index: number, origin: string): Promise<void> {
    const { simulation } = this.input;
    const before = this.input.runs();
    const input = { ...DEFINITION, args: {} };
    const answer = await this.#reading(core, origin, () =>
      this.#call(core, "workflow.run.trigger", input, origin),
    );
    if ("value" in answer) {
      this.pending.delete(origin);
      const known = this.input.runs().filter((run) => run.origin === origin);
      if (known.some(({ id }) => id === answer.value.runId)) return;
      return simulation.violation({
        invariant: "start-makes-one-run",
        operation: "workflow.run.trigger",
        detail: `run-${index} was started as a run that does not exist`,
      });
    }
    core.generation.note(`run-${index} is refused: ${answer.refusal.message}`);
    if (this.#names(answer.refusal, origin)) {
      this.pending.delete(origin);
      return;
    }
    // Only a start that read another version than the first one can ask for something new.
    if (before.some((run) => run.origin === origin) && this.versionsFor(origin).size === 1)
      return simulation.violation({
        invariant: "start-makes-one-run",
        operation: "workflow.run.trigger",
        detail: `run-${index} exists, but its start is refused: ${answer.refusal.message}`,
      });
    if (this.input.runs().some((run) => run.origin === origin)) this.pending.delete(origin);
    else if (answer.refusal.code === "workflow_capacity_exceeded") {
      this.#requireFull(index, answer.refusal, before);
      this.start(index, RETRY_MS);
    } else this.start(index, RETRY_MS);
  }

  /** The run is there, but the lost reply of Redis, or a deletion, kept Core from telling others about it. */
  #names({ code, details }: Refusal, origin: string): boolean {
    const canBeUntold = this.input.outages || this.input.asker?.isGone?.();
    if (!canBeUntold || code !== "workflow_run_created_projection_failed") return false;
    return this.input.runs().some((run) => run.origin === origin && run.id === details?.runId);
  }

  #requireFull(index: number, { details }: Refusal, before: readonly RunRow[]): void {
    const { simulation, maxActiveRuns, runs } = this.input;
    const active = Math.max(countActive(before), countActive(runs()));
    if (details?.limit === maxActiveRuns && active >= maxActiveRuns) return;
    simulation.violation({
      invariant: "run-slots",
      operation: "createInvocation",
      detail: `run-${index} got no slot, although ${active} of ${maxActiveRuns} runs are active`,
    });
  }

  schedule({ index, delay, plan, repeats }: Scheduling): void {
    const { simulation } = this.input;
    const origin = `trigger-${index}`;
    this.pending.add(origin);
    const ask = (core: Core) => this.#schedule(core, origin, plan);
    this.does(`creates ${origin}`, delay, async (core) => {
      const triggerId = await ask(core);
      this.pending.delete(origin);
      if (triggerId === undefined) return;
      const cancel = simulation.choose(
        simulation.uniqueId(`cancel:${origin}`),
        TRIGGER_CANCELLATIONS,
      );
      if (cancel !== "never") this.cancelTrigger(triggerId, origin, Number(cancel));
    });
    const again = repeats ? simulation.choose(`again:${origin}`, REPEATS) : "never";
    if (again !== "never") this.does(`creates ${origin} again`, delay + Number(again), ask);
  }

  cancelTrigger(triggerId: string, origin: string, delay: number): void {
    this.does(`cancels ${origin}`, delay, (core) =>
      this.#note(core, "workflow.trigger.cancel", { triggerId }, origin),
    );
  }

  async #schedule(
    core: Core,
    origin: string,
    plan: Scheduling["plan"],
  ): Promise<string | undefined> {
    const known = this.input.triggers().find((trigger) => trigger.origin === origin);
    // After an edit, the same request asks for another trigger, so a user looks before they repeat it. That holds too
    // when the edit came while Core read the definition for the first one.
    if (known && this.#current.union(this.versionsFor(origin)).size > 1) return known.id;
    const schedule = this.schedules.get(origin) ?? plan(Date.now());
    this.schedules.set(origin, schedule);
    const input = { ...DEFINITION, args: {}, schedule: inputOf(schedule) };
    const answer = await this.#reading(core, origin, () =>
      this.#call(core, "workflow.trigger.create", input, origin),
    );
    if ("refusal" in answer) {
      // Core can end or lose its storage before it has stored the trigger. When its time has passed by the next
      // attempt, the user has to hear that it will not fire.
      const isTooLate = schedule.kind === "timestamp" && schedule.at <= Date.now();
      const isStored = this.input.triggers().some((trigger) => trigger.origin === origin);
      if (isTooLate && !isStored) {
        core.generation.note(`${origin} is refused: ${answer.refusal.message}`);
        return undefined;
      }
      return this.input.simulation.violation({
        invariant: "one-trigger-per-request",
        operation: "workflow.trigger.create",
        detail: `${origin} is refused: ${answer.refusal.message}`,
      });
    }
    return (answer.value.trigger as { triggerId: string }).triggerId;
  }

  /** What users do with a run once they see it. */
  sees(runId: string): void {
    const { simulation, nameOf } = this.input;
    const name = nameOf(runId);
    const cancel = simulation.choose(`cancel:${name}`, CANCELLATIONS);
    if (cancel !== "never") this.cancel(runId, Number(cancel));
    const hold = simulation.choose(`hold:${name}`, CANCELLATIONS);
    if (hold === "never") return;
    this.pause(runId, Number(hold));
    const resume = simulation.choose(`resume:${name}`, RESUMPTIONS);
    if (resume === "never") return;
    this.does(`resumes ${name}`, Number(hold) + Number(resume), (core) =>
      this.#note(core, "workflow.run.resume", { runId }, name),
    );
  }

  cancel(runId: string, delay: number): void {
    const name = this.input.nameOf(runId);
    this.does(`cancels ${name}`, delay, (core) => {
      this.cancelledRuns.add(runId);
      return this.#note(core, "workflow.run.cancel", { runId }, name);
    });
  }

  pause(runId: string, delay: number): void {
    const name = this.input.nameOf(runId);
    this.does(`pauses ${name}`, delay, (core) => {
      this.pausedRuns.add(runId);
      return this.#note(core, "workflow.run.pause", { runId }, name);
    });
  }

  /** Nobody leaves a paused run behind. One that cannot go on is cancelled. */
  settle(runId: string, since: number): void {
    const key = `${runId} ${since}`;
    if (this.#settled.has(key)) return;
    this.#settled.add(key);
    const name = this.input.nameOf(runId);
    this.does(`goes on with ${name}`, 1_000, async (core) => {
      const resumed = await this.#call(core, "workflow.run.resume", { runId }, name);
      if ("value" in resumed) return;
      core.generation.note(`${name} cannot resume: ${resumed.refusal.message}`);
      this.cancelledRuns.add(runId);
      await this.#note(core, "workflow.run.cancel", { runId }, name);
    });
  }

  /** Reads a result that the store keeps as a blob. */
  readResult(runId: string, check: (value: unknown) => void): void {
    const name = this.input.nameOf(runId);
    this.does(`reads the result of ${name}`, 0, async (core) => {
      const read = await this.#call(
        core,
        "workflow.run.get",
        { runId, includeResultArtifact: true },
        name,
      );
      check("value" in read ? read.value.resultArtifact : read.refusal.message);
    });
  }

  async #note(core: Core, id: string, input: object, name: string): Promise<void> {
    const answer = await this.#call(core, id, input, name);
    const told = "value" in answer ? `changed ${answer.value.changed}` : answer.refusal.message;
    core.generation.note(`${id}(${name}): ${told}`);
  }
}

function countActive(runs: readonly RunRow[]): number {
  return runs.filter(({ state }) => !["succeeded", "failed", "cancelled"].includes(state)).length;
}

function inputOf(schedule: Schedule): object {
  if (schedule.kind === "timestamp") return schedule;
  const { expression, timezone } = CRONS[schedule.zone];
  const { skipMissed, overlap } = schedule;
  return { kind: "cron", expression, ...(timezone ? { timezone } : {}), skipMissed, overlap };
}
