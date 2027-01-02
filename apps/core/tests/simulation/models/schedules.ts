import path from "node:path";
import type { ScheduleRunReason } from "@stanley2058/lilac-workflow/schedules/schedule-domain";
import type {
  RunScheduleCheck,
  ScheduleDelivery,
  SchedulePort,
  ScheduleService,
} from "@stanley2058/lilac-workflow/schedules/schedule-service";
import type { ToolSet } from "ai";
import { tool } from "ai";
import type { Domain } from "../engine/decisions";
import type { Generation, Simulation } from "../engine/simulation";
import type { Production } from "../production";
import type { ExtendCore } from "./core-extension";
import { createCoreSchedules } from "./core-schedules";
import {
  deliveryOf,
  type Act,
  type Call,
  type ModelCall,
  type ModelExtension,
  type Prompt,
  type SimulatedModel,
  type UsualAct,
} from "./language-model";
import { SKIP_REPLY } from "./tools/plan";
import { DISCOVERY, type ScheduleRow, type ScheduleRows } from "./schedule-rows";

const SCHEDULE = "schedule";
const SECOND_MS = 1_000;
const COUNT = /Told \d+ times\./u;
const CHECK = "check ";

/** What the model does with a tool step. Without a schedule to work on, all but the first make one. */
const USES: Domain = [
  "effect",
  "create",
  "list",
  "get",
  "note",
  "rewrite",
  "stale note",
  "run_now",
  "pause",
  "resume",
  "retime",
  "no expiry",
  "delete",
];
/** What it does when a run wakes it. */
const HEARS: Domain = ["answer", SKIP_REPLY, "note", "run_now", "pause", "delete"];
const KINDS: Domain = ["at", "every", "cron"];
const AFTER_S: Domain = [10, 45, 130];
const AFTER_SLEEP_S: Domain = [...AFTER_S, 25 * 60 * 60 + 45];
const CRONS = ["* * * * *", "*/2 * * * *"] as const;
/** After the first run is certain to be due. */
const EXPIRES_S: Domain = ["never", 140, 260];
const GOALS: Domain = [1, 2, 3];
/** When the runner repeats a create whose result it did not store. A one-time run can be due by then. */
const REPEATS: Domain = ["no", "at once", 25_000];
const CHECKS: Domain = ["passes", "waits", "fails", "hangs"];
/** Core took the check for a failed one without a try, because it could not look up the rights of the conversation. */
export const NOT_TRIED = "is not tried";
const CHECK_MS: Domain = [10, 3_000, 20_000];
/** `checkTimeoutMs` in schedule-domain.ts. Core then ends the command. */
const CHECK_TIMEOUT_MS = 60_000;
/** How long a conversation takes no run. */
const LOOKUPS: Domain = ["answers", 40_000];
/**
 * The same once in a case. Core tries again with growing pauses for less than this, so that only a run that must not be
 * lost is still there.
 */
const SILENCE: Domain = ["answers", 2_100_000];

type ScheduleProduction = {
  readonly tool: typeof import("../../../src/tools/schedule");
  readonly skip: typeof import("@stanley2058/lilac-surface-discord/skip-reply");
  readonly ids: typeof import("@stanley2058/lilac-event-bus/request-delivery-id");
};
type ToolInput = Parameters<
  NonNullable<ReturnType<ScheduleProduction["tool"]["createScheduleTool"]>["execute"]>
>[0];
type Changed = ReturnType<ScheduleService["update"]>;

/** A schedule that the model wanted. */
export type SimulatedSchedule = {
  readonly name: string;
  /** The message whose request asked for it. */
  readonly message: string;
  readonly isForHeartbeat: boolean;
  /** After so many runs the model takes its goal for met, and deletes it. */
  readonly goal: number;
  id: string | undefined;
  /** What the model has last read of the note. */
  read: { readonly revision: number; readonly note: string } | undefined;
  /** An edit was refused, so the model has to read the note again. */
  isOutdated: boolean;
};

/** One call of the tool, with what Core had stored before and after it. */
export type ScheduleUse = {
  readonly toolCallId: string;
  readonly input: ToolInput;
  readonly name: string;
  readonly generation: Generation;
  readonly at: number;
  /** The same by the clock of Core. */
  readonly startedOn: number;
  readonly isHeartbeatEnabled: boolean;
  readonly before: ScheduleRow | undefined;
  after: ScheduleRow | undefined;
  result: Record<string, unknown> | undefined;
  /** The name of the error that the tool gave. */
  refused: string | undefined;
  /** All that Core has stored when the call ends. */
  stored: readonly ScheduleRow[];
  isDone: boolean;
  endedAt: number | undefined;
};

/** One time that Core hands a run to a surface. */
export type RunAttempt = {
  readonly wakeId: string;
  readonly name: string;
  readonly scheduleId: string;
  readonly platform: string;
  readonly reason: ScheduleRunReason;
  readonly dueAt: number;
  readonly expiresAt: number | null;
  readonly hasCheck: boolean;
  readonly text: string;
  /** What is stored when Core begins with it. */
  readonly row: ScheduleRow | undefined;
  readonly generation: Generation;
  readonly at: number;
  /** The same by the clock of Core. */
  readonly startedOn: number;
  /** The ID of the request that the router knows to be at work in the conversation. */
  readonly joins: string | undefined;
  endedAt: number | undefined;
  outcome: ScheduleDelivery | "failed" | undefined;
};

export type CheckRun = {
  readonly name: string;
  readonly generation: Generation;
  readonly verdict: string;
  readonly output: string;
  readonly at: number;
  endedAt: number | undefined;
  isStopped: boolean;
};

export async function loadSchedules({ root }: Production): Promise<ScheduleProduction> {
  const core = path.join(root, "apps/core");
  return {
    tool: await import(path.join(core, "src/tools/schedule.ts")),
    skip: await import(Bun.resolveSync("@stanley2058/lilac-surface-discord/skip-reply", core)),
    ids: await import(Bun.resolveSync("@stanley2058/lilac-event-bus/request-delivery-id", core)),
  };
}

function noteOf(name: string, told: number): string {
  return `Tell the user about ${name}. Told ${told} times.`;
}

function channelOf(message: string): string {
  return message.split("/")[0]!;
}

/** What the surface of a case knows about its conversations. */
type SchedulePlace = {
  areTogether(message: string, other: string): boolean;
  /** The request at work in this session, where the router of Discord does not know it. */
  workIn?(session: string): string | undefined;
};

const DISCORD: SchedulePlace = {
  areTogether: (message, other) => channelOf(message) === channelOf(other),
};

/** The errors that production gives as a result. What ends the case or the life is another matter. */
function refusalIn(error: unknown): string | undefined {
  // A panic is no answer of the tool, such as one after a commit that failed.
  if (!(error instanceof Error) || !("_tag" in error) || error._tag === "Panic") return undefined;
  return String(error._tag);
}

/** Schedules: the tool and the service of production, and a model that makes them and is woken by them. */
export class SimulatedSchedules implements ModelExtension {
  /** By name. */
  readonly schedules = new Map<string, SimulatedSchedule>();
  readonly uses: ScheduleUse[] = [];
  readonly attempts: RunAttempt[] = [];
  readonly checks: CheckRun[] = [];
  /** By the ID of the wake, the prompts that have its text. */
  readonly readers = new Map<string, ModelCall[]>();
  /** Until when Discord does not tell where a conversation is. */
  #lookupsFailUntil = 0;
  #areLookupsSteady = false;
  #told = 0;
  readonly #tools = new WeakMap<Generation, () => ToolSet>();

  constructor(
    private readonly simulation: Simulation,
    private readonly model: SimulatedModel,
    private readonly production: ScheduleProduction,
    private readonly Result: Production["Result"],
    private readonly rows: ScheduleRows,
    private readonly hasHeartbeat: boolean,
    private readonly isLongSilent: boolean,
    private readonly place = DISCORD,
  ) {
    model.extension = this;
  }

  /** Discord tells where a conversation is from now on. */
  calm(): void {
    this.#areLookupsSteady = true;
    this.#lookupsFailUntil = Math.min(this.#lookupsFailUntil, this.simulation.now);
  }

  readonly extendCore: ExtendCore = (context) => {
    const { generation, pipeline, directory, config } = context;
    const extension = createCoreSchedules(context, {
      runCheck: this.#checkRunner(generation),
      wrap: (port) => this.#watch(context, port),
    });
    const isHeartbeatEnabled = config.surface.heartbeat.enabled === true;
    const forPages = this.#forPages(generation, pipeline.schedules!, isHeartbeatEnabled);
    this.#tools.set(generation, () => {
      const own = this.production.tool.createScheduleTool({
        service: pipeline.schedules!,
        cwd: directory,
        isHeartbeatEnabled,
        isHeartbeatRun: false,
        heartbeatOwner: { id: undefined, linkedDiscordIds: async () => this.Result.ok([]) },
      });
      const { execute } = own;
      return {
        [SCHEDULE]: tool({
          description: "Runs the model again later",
          inputSchema: own.inputSchema,
          execute: async (input, options) => {
            const { toolCallId, context: request } = options;
            this.#record(generation, toolCallId, request);
            const run = async (): Promise<ScheduleUse> => {
              const use = this.#begin(generation, toolCallId, input, isHeartbeatEnabled);
              try {
                use.result = (await execute!(input, options)) as Record<string, unknown>;
              } catch (error) {
                // A crash can come between two statements of the tool.
                if (!generation.alive) throw error;
                use.refused = refusalIn(error);
                if (use.refused === undefined) throw error;
              }
              this.#end(use);
              return use;
            };
            const use = await run();
            if (input.action === "create") await this.#repeat(generation, input.title!, run);
            const done = `${toolCallId} is done`;
            return use.result ? { done, ...use.result } : { done, failed: use.refused };
          },
        }),
        [SKIP_REPLY]: this.production.skip.skipReplyTool,
      };
    });
    return { ...extension, schedules: forPages };
  };

  tools(generation: Generation): ToolSet {
    const make = this.#tools.get(generation);
    return make ? make() : generation.unsupported("a runner without its schedules");
  }

  /** The runner asks for the same call again. */
  async #repeat(generation: Generation, name: string, run: () => Promise<unknown>): Promise<void> {
    const repeats = this.simulation.choose(
      `repeats:${this.simulation.uniqueId(`create(${name})`)}`,
      REPEATS,
    );
    if (repeats === "no") return;
    if (repeats !== "at once")
      await new Promise<void>((resolve) =>
        generation.wait(`${generation.id}/repeats(${name})`, Number(repeats), resolve),
      );
    await run();
  }

  #record(generation: Generation, toolCallId: string, context: unknown): void {
    this.model.tools.push({
      step: toolCallId.slice(0, toolCallId.lastIndexOf("/")),
      toolCallId,
      deliveryId: deliveryOf(context),
      generation,
      startedAt: this.simulation.now,
    });
  }

  /** The service as the pages of users get it. What they change is a use like those of the model. */
  #forPages(generation: Generation, service: ScheduleService, isHeartbeatEnabled: boolean) {
    const follow = <T extends Changed>(input: ToolInput, change: () => T): T => {
      const toolCallId = `page-${this.uses.length + 1}`;
      const use = this.#begin(generation, toolCallId, input, isHeartbeatEnabled);
      const changed = change();
      if (changed.isErr()) use.refused = changed.error._tag;
      this.#settle(use, input.id);
      return changed;
    };
    const { update, requestRun, delete: remove } = service;
    const changes = {
      update: (...[owner, id, change]: Parameters<typeof update>) =>
        follow({ action: "update", id, enabled: change.enabled }, () =>
          service.update(owner, id, change),
        ),
      requestRun: (...[owner, id]: Parameters<typeof requestRun>) =>
        follow({ action: "run_now", id }, () => service.requestRun(owner, id)),
      delete: (...[owner, id]: Parameters<typeof remove>) =>
        follow({ action: "delete", id }, () => service.delete(owner, id)),
    };
    return new Proxy(service, {
      get(target, name) {
        const own: unknown = Reflect.get(changes, name) ?? Reflect.get(target, name, target);
        return typeof own === "function" ? own.bind(target) : own;
      },
    });
  }

  #begin(
    generation: Generation,
    toolCallId: string,
    input: ToolInput,
    isHeartbeatEnabled: boolean,
  ): ScheduleUse {
    const named = [...this.schedules.values()].find(
      ({ id }) => id !== undefined && id === input.id,
    );
    const use: ScheduleUse = {
      toolCallId,
      input,
      name: input.title ?? named?.name ?? "",
      generation,
      at: this.simulation.now,
      startedOn: this.#clockOf(generation),
      isHeartbeatEnabled,
      before: input.id === undefined ? undefined : this.rows.find(input.id),
      after: undefined,
      result: undefined,
      refused: undefined,
      stored: [],
      isDone: false,
      endedAt: undefined,
    };
    this.uses.push(use);
    return use;
  }

  #end(use: ScheduleUse): void {
    const { input, name, refused, result } = use;
    const schedule = this.schedules.get(name);
    const made = (result?.schedule as { readonly id?: string } | undefined)?.id;
    if (schedule && input.action === "create") schedule.id ??= made;
    this.#settle(use, input.id ?? made);
    if (!schedule) return;
    if (refused === "ScheduleConflict") schedule.isOutdated = true;
    if (!result || !use.after || input.action === "list" || input.action === "run_now") return;
    const { revision, note } = use.after;
    schedule.read = { revision, note };
    schedule.isOutdated = false;
  }

  #settle(use: ScheduleUse, id: string | undefined): void {
    const { input, name, generation, refused } = use;
    use.after = id === undefined ? undefined : this.rows.find(id);
    use.stored = this.rows.all();
    use.isDone = true;
    use.endedAt = this.simulation.now;
    generation.note(`${input.action} ${name}${refused ? `: ${refused}` : ""}`);
  }

  /** Runs the command of a check. It fails or hangs as a page that cannot be read does. */
  #checkRunner(generation: Generation): RunScheduleCheck {
    const { simulation } = this;
    return ({ command }, signal) => {
      const name = command.slice(CHECK.length);
      const id = `${name}.${this.checks.filter((check) => check.name === name && check.verdict !== NOT_TRIED).length + 1}`;
      const verdict = String(simulation.choose(`check:${id}`, CHECKS));
      const ms =
        verdict === "hangs"
          ? CHECK_TIMEOUT_MS
          : Number(simulation.choose(`check:ms(${id})`, CHECK_MS));
      const run: CheckRun = {
        name,
        generation,
        verdict,
        output: `${id} ${verdict}`,
        at: simulation.now,
        endedAt: undefined,
        isStopped: false,
      };
      this.checks.push(run);
      const exitCode = { passes: 0, waits: 1, fails: 2, hangs: null }[verdict] ?? null;
      return new Promise((resolve) => {
        const end = (isStopped: boolean): void => {
          if (run.endedAt !== undefined) return;
          run.endedAt = simulation.now;
          run.isStopped = isStopped;
          generation.note(`check ${id} ${isStopped ? "is stopped" : verdict}`);
          resolve(
            isStopped
              ? { exitCode: null, output: "It was stopped." }
              : { exitCode, output: run.output },
          );
        };
        const ending = generation.wait(`${generation.id}/check(${id})`, ms, () => end(false));
        signal.addEventListener("abort", () => {
          ending.cancel();
          end(true);
        });
      });
    };
  }

  /** Sees each run that Core hands to a surface. */
  #watch({ generation, pipeline }: Parameters<ExtendCore>[0], port: SchedulePort): SchedulePort {
    return {
      ...port,
      allowsCheck: (schedule) => {
        const failures = generation.failedStatements.length;
        const isAllowed = port.allowsCheck(schedule);
        if (isAllowed === false && generation.failedStatements.length > failures)
          this.checks.push({
            name: schedule.title,
            generation,
            verdict: NOT_TRIED,
            output: "",
            at: this.simulation.now,
            endedAt: this.simulation.now,
            isStopped: false,
          });
        return isAllowed;
      },
      deliver: async (run) => {
        if (run.schedule.scheduleId === DISCOVERY) return port.deliver(run);
        const { sessionId } = run.schedule;
        const joins =
          this.place.workIn?.(sessionId) ?? pipeline.router?.activeRequest(sessionId)?.requestId;
        const attempt = this.#attempt(generation, run, joins);
        const delivered = this.#isAway(attempt) ? this.#refusal(attempt) : await port.deliver(run);
        attempt.endedAt = this.simulation.now;
        attempt.outcome = delivered.isOk() ? delivered.value : "failed";
        const why = delivered.isErr() ? `: ${delivered.error.message}` : "";
        generation.note(`run of ${attempt.name} is ${attempt.outcome}${why}`);
        return delivered;
      },
    };
  }

  /** A conversation of the web client takes nothing while the configuration does not know its model. */
  #refusal({ platform }: RunAttempt): Awaited<ReturnType<SchedulePort["deliver"]>> {
    if (platform === "native") return this.Result.ok("unavailable");
    return this.Result.err(new Error("Discord does not tell where the conversation is"));
  }

  #attempt(
    generation: Generation,
    { schedule, wakeId, text }: Parameters<SchedulePort["deliver"]>[0],
    joins: string | undefined,
  ): RunAttempt {
    const { simulation } = this;
    const { reason, dueAt } = schedule.pendingRun!;
    const attempt: RunAttempt = {
      wakeId,
      name: schedule.title,
      scheduleId: schedule.scheduleId,
      platform: schedule.platform,
      reason,
      dueAt,
      expiresAt: schedule.expiresAt,
      hasCheck: schedule.check !== null,
      text,
      row: this.rows.find(schedule.scheduleId),
      generation,
      at: simulation.now,
      startedOn: this.#clockOf(generation),
      joins,
      endedAt: undefined,
      outcome: undefined,
    };
    this.attempts.push(attempt);
    generation.note(`hands over a run of ${schedule.title}: ${reason}`);
    return attempt;
  }

  #clockOf({ time }: Generation): number {
    return this.simulation.wallOf("core") + time - this.simulation.now;
  }

  /** A missed one-time run can be decided and settled between two observations of its row. */
  wakeIdOf(scheduleId: string, reason: ScheduleRunReason, dueAt: number): string {
    return this.production.ids.deriveRequestDeliveryId(
      "schedule-run",
      scheduleId,
      reason,
      String(dueAt),
    );
  }

  /** The requests that can carry a run: its own, and those that take its place when they come too late for theirs. */
  idsOf(wakeId: string, requests: ReadonlyMap<string, unknown>): readonly string[] {
    const ids = [wakeId];
    for (let id = wakeId; requests.has(id);) {
      id = this.production.ids.deriveRequestDeliveryId("discord-missed-input", id);
      ids.push(id);
    }
    return ids;
  }

  /** Whether Discord does not say where the conversation is, or Core does not know its model. */
  #isAway({ wakeId, name, platform }: RunAttempt): boolean {
    const { simulation } = this;
    if (platform === "heartbeat" || this.#areLookupsSteady) return false;
    if (simulation.now < this.#lookupsFailUntil) return true;
    const earlier = this.attempts.slice(0, -1).filter((attempt) => attempt.name === name);
    if (earlier.some((attempt) => attempt.wakeId === wakeId)) return false;
    const number = new Set(earlier.map((attempt) => attempt.wakeId)).size + 1;
    if (this.isLongSilent && this.#lookupsFailUntil > 0) return false;
    const ms = this.isLongSilent
      ? simulation.choose(`silence:${name}.${number}`, SILENCE)
      : simulation.choose(`lookup:${name}.${number}`, LOOKUPS);
    if (ms === "answers") return false;
    this.#lookupsFailUntil = simulation.now + Number(ms);
    return true;
  }

  act(call: ModelCall, prompt: Prompt, usual: UsualAct): Act {
    const answeredAt = prompt.findLastIndex(({ role }) => role === "assistant");
    const writtenAt = prompt.findLastIndex(({ role }) => role === "user");
    const fresh = this.#read(call, prompt.slice(answeredAt + 1));
    const last = fresh.at(-1);
    this.#read(call, prompt.slice(0, answeredAt + 1));
    if (fresh.length > 0) call.generation.note(`tells the model of ${namesOf(fresh)}`);
    if (!("answer" in usual)) return this.#use(call, usual);
    const isAsked = call.inputs.some((name) => !call.answered.has(name));
    const act = last && this.#hear(last, isAsked);
    if (act) return act;
    if (isAsked) return last ? { answer: `${usual.answer} after ${namesOf(fresh)}` } : usual;
    const woken = last ?? this.#read(call, prompt.slice(writtenAt, writtenAt + 1)).at(-1);
    if (woken) return { answer: `heard of ${woken.name}` };
    // The timing of a schedule can have the asterisks of Markdown, which Discord would show in another way.
    return usual.answer.startsWith("answer to Scheduled run of ")
      ? { answer: "heard of a schedule before" }
      : usual;
  }

  /** The runs that these messages tell of, each once. */
  #read(call: ModelCall, prompt: Prompt): readonly RunAttempt[] {
    const written = prompt.flatMap(({ role, content }) =>
      role === "user" ? content.flatMap((part) => (part.type === "text" ? [part.text] : [])) : [],
    );
    const found = new Map(
      this.attempts
        .filter(({ text }) => written.some((candidate) => candidate.includes(text)))
        .map((attempt) => [attempt.wakeId, attempt]),
    );
    for (const { wakeId } of found.values()) {
      const readers = this.readers.get(wakeId) ?? [];
      this.readers.set(wakeId, readers);
      if (!readers.includes(call)) readers.push(call);
    }
    return [...found.values()];
  }

  /** What the model does for a run, or nothing if its answer says enough. */
  #hear(run: RunAttempt, isAsked: boolean): Act | undefined {
    const number = this.model.calls.length;
    const schedule = this.schedules.get(run.name);
    const row = this.rows.find(run.scheduleId);
    const toolCallId = `${run.name}/run-${number}/1`;
    // It is gone, or Core has ended it, and then there is nothing to keep up.
    if (!schedule || !row) return undefined;
    const revision = Number(/^Note, revision (\d+):$/mu.exec(run.text)?.[1]);
    const note = /<schedule_note>\n(.*)\n<\/schedule_note>/su.exec(run.text)?.[1] ?? "";
    // A call that runs again after its schedule was deleted makes another one.
    schedule.id = run.scheduleId;
    schedule.read = { revision, note };
    schedule.isOutdated = false;
    const heard = this.attempts.filter(
      ({ name, wakeId }) => name === run.name && this.readers.has(wakeId),
    );
    const isGoalMet =
      this.simulation.faultsStopped ||
      new Set(heard.map(({ wakeId }) => wakeId)).size >= schedule.goal;
    if (isGoalMet && row.state === "active") return this.#callFor("delete", schedule, toolCallId);
    const wanted = String(this.simulation.choose(`hears:run/${number}`, HEARS));
    if (wanted === "answer" || (wanted === SKIP_REPLY && isAsked)) return undefined;
    if (wanted !== SKIP_REPLY) return this.#callFor(wanted, schedule, toolCallId);
    return {
      toolCallId: `skip/${number}`,
      toolName: SKIP_REPLY,
      input: { reason: `knows ${run.name}` },
    };
  }

  /** What the model does for a step in place of the tool that has an effect. */
  #use(call: ModelCall, usual: Call): Act {
    if (usual.toolName !== "effect") return usual;
    const { toolCallId } = usual;
    const wanted = String(this.simulation.choose(`uses:${toolCallId}`, USES));
    if (wanted === "effect") return usual;
    const message = toolCallId.slice(0, toolCallId.indexOf("/tool-"));
    const known = [...this.schedules.values()].findLast(
      ({ id, message: other }) =>
        id !== undefined && this.place.areTogether(other, message) && this.rows.find(id),
    );
    if (!known || wanted === "create") return this.#create(message, toolCallId);
    return this.#callFor(wanted, known, toolCallId);
  }

  #create(message: string, toolCallId: string): Call {
    const name = `schedule-${this.schedules.size + 1}`;
    const choose = (what: string, domain: Domain) =>
      this.simulation.choose(`schedule:${what}(${name})`, domain);
    const where: Domain = ["here", "heartbeat"];
    // The tool refuses it while the heartbeat is off, which is worth only a few cases.
    const isForHeartbeat =
      (this.hasHeartbeat
        ? choose("where", where)
        : this.simulation.choose(`mishap:where(${name})`, where)) === "heartbeat";
    const goal = Number(choose("goal", GOALS));
    this.schedules.set(name, {
      name,
      message,
      isForHeartbeat,
      goal,
      id: undefined,
      read: undefined,
      isOutdated: false,
    });
    const kind = choose("kind", KINDS);
    const at = Number(choose("after", this.simulation.includes("sleep") ? AFTER_SLEEP_S : AFTER_S));
    const expires = choose("expires", EXPIRES_S);
    const hasCheck = choose("check", ["none", "has one"]) === "has one";
    const timing = {
      at: { at: this.#inSeconds(at) },
      every: { everyMinutes: 1 },
      cron: { cron: CRONS[at === 10 ? 0 : 1], timezone: "Asia/Taipei" },
    }[String(kind)];
    return {
      toolCallId,
      toolName: SCHEDULE,
      input: {
        action: "create",
        title: name,
        note: noteOf(name, 0),
        ...timing,
        ...(isForHeartbeat ? { target: "heartbeat" } : {}),
        ...(hasCheck ? { check: `${CHECK}${name}` } : {}),
        ...(expires === "never" ? {} : { expiresAt: this.#inSeconds(Number(expires)) }),
      },
    };
  }

  #inSeconds(seconds: number): string {
    return new Date(this.simulation.wallOf("core") + seconds * SECOND_MS).toISOString();
  }

  #callFor(wanted: string, schedule: SimulatedSchedule, toolCallId: string): Call {
    return { toolCallId, toolName: SCHEDULE, input: this.#inputFor(wanted, schedule) };
  }

  #inputFor(wanted: string, { id, read, isOutdated }: SimulatedSchedule): object {
    const update = { action: "update", id };
    const isEdit = wanted === "note" || wanted === "rewrite" || wanted === "stale note";
    if (isEdit && (isOutdated || !read)) return { action: "get", id };
    if (isEdit) this.#told += 1;
    const newText = `Told ${this.#told} times.`;
    switch (wanted) {
      case "note":
        return {
          ...update,
          revision: read!.revision,
          edits: [{ oldText: COUNT.exec(read!.note)![0], newText }],
        };
      case "rewrite":
        return { ...update, revision: read!.revision, note: read!.note.replace(COUNT, newText) };
      case "stale note":
        // The one before is what somebody has read who was slower than another writer.
        return {
          ...update,
          revision: read!.revision === 1 ? 2 : read!.revision - 1,
          note: read!.note.replace(COUNT, newText),
        };
      case "pause":
        return { ...update, enabled: false };
      case "resume":
        return { ...update, enabled: true };
      case "retime":
        return { ...update, everyMinutes: 1 };
      case "no expiry":
        return { ...update, expiresAt: null };
      case "list":
        return { action: "list" };
      default:
        return { action: wanted, id };
    }
  }
}

function namesOf(runs: readonly RunAttempt[]): string {
  return runs.map(({ name }) => name).join(" ");
}
