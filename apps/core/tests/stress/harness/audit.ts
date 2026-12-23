import type { NativeThreadStore } from "../../../../../packages/client/src/index";
import type { NativeSession, ScenarioScript } from "../../e2e/harness";
import { StressCore, poll, type StressOptions } from "./core";
import { verify, type Payload } from "./payload";
import type { Sample } from "./sampler";

export type Verdict =
  /** A record is missing, altered, or arrived twice. */
  | "LOSS"
  | "CORRUPT"
  | "REPEAT"
  /** Valid work ended in an error. */
  | "FAILED"
  /** Accepted work did not end. */
  | "STUCK"
  | "DEADLETTER"
  | "EXIT"
  /** A small follow-up fails, the thread cannot be read again, or Core does not restart. */
  | "POISON"
  | "SHUTDOWN"
  | "STALL"
  | "GROWTH"
  | "MEMORY"
  | "AMPLIFY"
  /** A process or file outlived its use, or a credential reached the model. */
  | "LEAK"
  /** An input over a limit was refused without a word about its size. */
  | "OPAQUE"
  /** A thread that the case did not touch changed or slowed. */
  | "BLEED";

export type Finding = { readonly verdict: Verdict; readonly detail: string };
export type Report = (verdict: Verdict, detail: string) => void;

export function reportTo(findings: Finding[]): Report {
  return (verdict, detail) =>
    void findings.push({ verdict, detail: detail.replace(/\s+/gu, " ").slice(0, 600) });
}

type ProcessSample = Extract<Sample, { kind: "process" }>;

function processSamples(samples: readonly Sample[]): ProcessSample[] {
  return samples.flatMap((sample) => (sample.kind === "process" ? [sample] : []));
}

function diskMs(from: number, to: number, samples: readonly ProcessSample[]): number {
  const during = samples.filter(({ at }) => at >= from && at <= to);
  const waited = during.filter(({ onDisk }) => onDisk).length / (during.length || 1);
  return (to - from) * waited;
}

/**
 * Core waits for the disk on its main thread. How long that takes depends on what else uses the disk,
 * such as the other lanes. How much Core writes has its own limit.
 */
function withoutDisk(from: number, to: number, samples: readonly ProcessSample[]): number {
  return to - from - diskMs(from, to, samples);
}

const MIB = 1024 * 1024;
export const BOUNDS = {
  stallMs: 1_500,
  memoryBytes: 512 * MIB,
  memoryPerPayloadByte: 8,
  /** Files go through Core in pieces, so their size does not matter. Two of 500 MiB took up to 154 MiB. */
  fileMemoryBytes: 256 * MIB,
  storedPerPayloadByte: 20,
  /** What a turn stores whatever its size, so it does not count as amplification. */
  storedBytes: 256 * 1024,
  shutdownMs: 5_000,
  restartMs: 10_000,
  /** A killed Core leaves a publication claim that lives for 30 s, and the next one waits for it. */
  crashRestartMs: 45_000,
  /** `compose.yaml` gives Core this long before a failed health check counts. */
  seededStartMs: 20_000,
  canaryMs: 2_000,
  followUpMs: 30_000,
  /** An event that a stopped or disconnected reader held goes to the next one after its 60 s lease. */
  idleMs: 90_000,
} as const;

export type StressCase = {
  readonly id: string;
  readonly script: ScenarioScript;
  /** What the user says. */
  readonly prompt?: string;
  readonly attachmentIds?: string[];
  /** What the thread must show, once and in order. Left out when only the turn's end matters. */
  readonly expected?: Payload;
  /** Everything the model sent, when that is more than `expected`. */
  readonly payloadBytes?: number;
  readonly modelCalls: number;
  readonly budgetMs?: number;
  /** Uses this thread instead of a new one. */
  readonly thread?: string;
  /** Runs while the request is in flight. */
  readonly fault?: (core: StressCore, report: Report) => Promise<void>;
  /** The fault may end the turn in an error, or refuse it. It must still end. */
  readonly mayFail?: boolean;
  /** Restarts Core afterwards and reads everything again. */
  readonly restart?: boolean;
};

export type Outcome = {
  readonly findings: Finding[];
  readonly instructions: number | null;
  readonly writtenBytes: number;
};

export function verdicts(findings: readonly Finding[]): Verdict[] {
  return [...new Set(findings.map((finding) => finding.verdict))].toSorted();
}

function isSettled(state: string | undefined): boolean {
  return state === "complete" || state === "failed" || state === "canceled";
}

type Turn = { readonly state: string | undefined; readonly text: string };

/** Turns that the client has loaded, without rendering them on every event as `renderStore` does. */
function loadedStates(store: NativeThreadStore): (string | undefined)[] {
  return store.slotIds.flatMap((id) => {
    const slot = store.get(id);
    return slot?.kind === "ready" ? [slot.state] : [];
  });
}

/** How many turns a slot stands for. A deferred one covers every turn in its range. */
function turnsIn(slot: ReturnType<NativeThreadStore["get"]>): number {
  return slot && slot.kind !== "ready" ? slot.endPosition - slot.position : 1;
}

function turnCount(store: NativeThreadStore): number {
  return store.slotIds.reduce((count, id) => count + turnsIn(store.get(id)), 0);
}

/**
 * Loads the turns from number `from` on that the first page left out, as a client does when its user
 * scrolls back. Loading a long thread to its start would pass the request limit of a connection.
 */
async function loadTurns(session: NativeSession, thread: string, from = 0): Promise<Turn[]> {
  const store = session.client.thread(thread);
  const wanted = () => {
    let end = 0;
    return store.slotIds.flatMap((id) => {
      const slot = store.get(id);
      end += turnsIn(slot);
      return end > from ? [slot] : [];
    });
  };
  for (let requests = 0; requests < 10_000; requests++) {
    const partial = wanted().find((slot) => slot?.kind !== "ready" || slot.partsCursor);
    if (!partial) break;
    if (partial.kind === "ready") await session.client.loadTurnPage(thread, partial.slotId);
    else await session.client.hydrate(thread, partial.slotId);
    if (partial.kind === "failed") break;
  }
  return wanted().map((slot) => {
    if (slot?.kind !== "ready") return { state: slot?.kind, text: "" };
    const parts = slot.messages.flatMap((message) =>
      message.role === "assistant" ? message.parts : [],
    );
    return {
      state: slot.state,
      text: parts.map((part) => (part.type === "text" ? part.text : "")).join(""),
    };
  });
}

/** The turn that a case added to a thread. */
type Target = {
  readonly stress: StressCase;
  readonly thread: string;
  readonly turn: number;
  /** Whether the turn has to show the whole payload. */
  compared: boolean;
};

const megabytes = (bytes: number) => `${(bytes / MIB).toFixed(2)} MiB`;

export class Lane {
  session!: NativeSession;
  /** Stays connected without opening the threads that cases use, as another device would. */
  private bystander!: NativeSession;
  /** Core cannot start again or accept a client, so no other case can run. */
  dead = false;
  /** How long Core may take to start on what this lane has stored. */
  restartMs: number = BOUNDS.restartMs;
  private canaryThread = "";
  private canaryCount = 0;
  private canaryBaselineMs = 0;
  private followUps = 0;

  private constructor(
    readonly core: StressCore,
    readonly name: string,
  ) {}

  static async open(name: string, options?: StressOptions): Promise<Lane> {
    const lane = new Lane(await StressCore.start(options), name);
    try {
      lane.core.model.script("canary", (_request, model) => ({
        text: `canary ${/#(\d+)/u.exec(model.lastUserText)?.[1]} answered`,
      }));
      lane.core.model.script("follow-up", () => ({ text: "follow-up answered" }));
      await lane.connect();
      lane.canaryThread = await lane.session.createThread("Canary");
      const warmUp = [];
      for (let turn = 0; turn < 3; turn++) warmUp.push(await lane.canaryTurn());
      if (warmUp.some((turn) => turn.problem)) throw new Error("The canary failed before any case");
      lane.canaryBaselineMs = Math.min(...warmUp.map((turn) => turn.ms));
      return lane;
    } catch (error) {
      await lane.core.close();
      throw error;
    }
  }

  private async open(thread: string): Promise<NativeThreadStore> {
    const store = this.session.watch(thread);
    await poll(() => store.checkpoint !== undefined, 10_000);
    return store;
  }

  private async disconnect(): Promise<void> {
    for (const session of [this.session, this.bystander])
      await session.close().catch(() => undefined);
  }

  /** A restart ends every sign-in, so its clients have to start again too. */
  async reconnect(): Promise<void> {
    await this.disconnect();
    await this.connect();
  }

  private async connect(): Promise<void> {
    this.session = await this.core.openSession();
    this.bystander = await this.core.openSession();
  }

  async run(stress: StressCase): Promise<Outcome> {
    const { core } = this;
    const tag = core.model.script(stress.id, stress.script);
    const thread = stress.thread ?? (await this.session.createThread(stress.id));
    let store = await this.open(thread);
    const turn = turnCount(store);
    const target: Target = { stress, thread, turn, compared: true };
    const budgetMs = stress.budgetMs ?? 60_000;
    return this.observe({
      id: stress.id,
      payloadBytes: stress.payloadBytes ?? Buffer.byteLength(stress.expected?.text ?? ""),
      restart: stress.restart,
      action: async (report) => {
        const { launches } = core;
        const restarted = () => core.exitCode !== null || core.launches !== launches;
        let refusal: string | undefined;
        const { prompt = "go", attachmentIds = [] } = stress;
        const sent = this.session.send(thread, `${tag} ${prompt}`, { attachmentIds }).then(
          () => undefined,
          (error: Error) => {
            refusal = error.message;
          },
        );
        await stress.fault?.(core, report);
        if (core.exitCode === null && core.launches !== launches) {
          await this.reconnect();
          store = await this.open(thread);
        }
        await sent;
        // Core can exit while the request is in flight, which is reported later.
        if (refusal) await poll(restarted, 5_000);
        if (refusal && turnCount(store) === turn) {
          if (!stress.mayFail && !restarted()) report("FAILED", refusal);
          return false;
        }
        const settled = await this.settles(store, turn + 1, budgetMs);
        const state = loadedStates(store).at(-1);
        if (!settled && core.exitCode === null)
          report("STUCK", `the turn is ${state} after ${budgetMs} ms`);
        const failed = state === "failed" || state === "canceled";
        if (failed && !stress.mayFail) report("FAILED", `the turn ended ${state}`);
        target.compared = !(failed && (stress.mayFail || !stress.expected?.records));
        // Core can still apply late events to a turn that has ended.
        if (settled) await this.idle(report);
        if (settled) await this.compare(target, this.session, "live client", report);
        const calls = core.model.forScenario(stress.id).length;
        if (calls > stress.modelCalls)
          report("REPEAT", `the model was called ${calls} times instead of ${stress.modelCalls}`);
        return settled;
      },
      aftermath: async (report) => {
        await this.followUp(target, store, report);
        await this.readAgain(target, report);
      },
      reread: (report) => this.readAgain(target, report),
    });
  }

  /** Measures `action`, then checks that Core and what it stores survived. */
  async observe(observed: {
    readonly id: string;
    readonly payloadBytes: number;
    /** How far RSS may grow, instead of what the payload allows. */
    readonly memoryBytes?: number;
    readonly restart?: boolean;
    /** Returns whether the work ended, so that what it left can be checked. */
    readonly action: (report: Report) => Promise<boolean>;
    readonly aftermath?: (report: Report) => Promise<void>;
    readonly reread?: (report: Report) => Promise<void>;
  }): Promise<Outcome> {
    const { core } = this;
    const { id, payloadBytes } = observed;
    const findings: Finding[] = [];
    const report = reportTo(findings);
    const before = {
      at: Date.now(),
      launches: core.launches,
      redis: await core.redisBytes(),
      sqlite: await core.sqliteBytes(),
      deadLetters: await core.deadLetters(),
      rejectedReplies: (await core.rejectedReplies()).length,
      work: await core.work(),
    };

    const began = performance.now();
    const settled = await observed.action(report);
    const wallMs = performance.now() - began;
    const stuck = findings.some(({ verdict }) => verdict === "STUCK");
    if (settled && !stuck && core.exitCode === null) await this.idle(report);
    const work = await core.work();
    // The counters start again with each process.
    const start =
      core.launches === before.launches ? before.work : { instructions: 0, writtenBytes: 0 };
    const instructions =
      work.instructions === null || start.instructions === null
        ? null
        : work.instructions - start.instructions;
    const writtenBytes = Math.max(0, work.writtenBytes - start.writtenBytes);
    const samples = await core.samples(before.at);
    const memory = processSamples(samples);
    const gaps = samples.flatMap((sample) =>
      sample.kind === "probe" ? [withoutDisk(sample.from, sample.to, memory)] : [],
    );
    const cpuMs = (memory.at(-1)?.cpuMs ?? 0) - (memory[0]?.cpuMs ?? 0);
    const stallMs = Math.max(0, ...gaps);
    if (stallMs > BOUNDS.stallMs)
      report("STALL", `Core did not answer for ${Math.round(stallMs)} ms`);
    const baseline = memory[0]?.rss ?? 0;
    const peak = Math.max(0, ...memory.map((sample) => sample.rss));
    const { memoryBytes = BOUNDS.memoryBytes + BOUNDS.memoryPerPayloadByte * payloadBytes } =
      observed;
    const allowed = baseline + memoryBytes;
    if (peak > allowed)
      report("MEMORY", `RSS went from ${megabytes(baseline)} to ${megabytes(peak)}`);

    const stored = {
      redis: (await core.redisBytes()) - before.redis,
      sqlite: core.exitCode === null ? (await core.sqliteBytes()) - before.sqlite : 0,
    };
    const storedLimit = BOUNDS.storedBytes + BOUNDS.storedPerPayloadByte * payloadBytes;
    for (const [where, bytes] of Object.entries(stored))
      if (bytes > storedLimit)
        report("AMPLIFY", `${megabytes(payloadBytes)} became ${megabytes(bytes)} in ${where}`);
    const deadLetters = (await core.deadLetters()) - before.deadLetters;
    if (deadLetters > 0) report("DEADLETTER", `${deadLetters} new dead letters`);

    if (core.exitCode === null) await this.checkBystander(report);
    if (core.exitCode === null && settled) await observed.aftermath?.(report);
    if (core.exitCode === null) await this.checkCanary(report);
    const rejected = (await core.rejectedReplies()).slice(before.rejectedReplies);
    if (rejected.length) report("FAILED", `${rejected.length} times: ${rejected[0]}`);
    if (core.exitCode !== null)
      report("EXIT", `Core exited with ${core.exitCode}: ${await core.log()}`);
    console.log(
      `${this.name}/${id}: ${Math.round(wallMs)} ms, stall ${Math.round(stallMs)} ms, CPU ${Math.round(cpuMs)} ms, ` +
        `${instructions === null ? "" : `${(instructions / 1e9).toFixed(1)} G instructions, `}` +
        `wrote ${megabytes(writtenBytes)}, RSS +${megabytes(peak - baseline)}, Redis +${megabytes(stored.redis)}, SQLite +${megabytes(stored.sqlite)}`,
    );
    for (const finding of findings) console.log(`  ${finding.verdict}: ${finding.detail}`);
    // A bad case leaves a large heap or a broken process behind, which would hide the next case.
    if (findings.length === 0 && !observed.restart) return { findings, instructions, writtenBytes };
    const known = findings.length;
    await this.restart(id, report);
    if (!this.dead && observed.restart && settled) await observed.reread?.(report);
    for (const finding of findings.slice(known))
      console.log(`  ${finding.verdict} after the restart: ${finding.detail}`);
    return { findings, instructions, writtenBytes };
  }

  async close(): Promise<Finding[]> {
    const findings: Finding[] = [];
    const report = reportTo(findings);
    try {
      await this.stop(report);
      const processes = await this.core.leftoverProcesses();
      if (processes.length) report("LEAK", `processes outlived Core: ${processes.join("; ")}`);
      const files = await this.core.leftoverTemporaryFiles();
      if (files.length) report("LEAK", `/tmp still holds ${files.join(", ")}`);
      if (this.core.model.unhandled.length)
        throw new Error(`The model had no script for: ${this.core.model.unhandled.join("\n")}`);
      return findings;
    } finally {
      await this.core.close();
    }
  }

  private async settles(
    store: NativeThreadStore,
    turns: number,
    timeoutMs: number,
  ): Promise<boolean> {
    const done = () => {
      return turnCount(store) >= turns && loadedStates(store).every(isSettled);
    };
    await poll(() => done() || this.core.exitCode !== null, timeoutMs);
    return done();
  }

  /** Sends a message and waits for its turn to end. */
  async ask(thread: string, text: string, timeoutMs: number): Promise<void> {
    const store = await this.open(thread);
    const turns = turnCount(store) + 1;
    await this.session.send(thread, text);
    if (await this.settles(store, turns, timeoutMs)) return;
    throw new Error(`The turn did not end in ${timeoutMs} ms: ${await this.core.log()}`);
  }

  /** All text that a thread shows as the answer of one turn. */
  async answer(
    thread: string,
    turn: number,
    session: NativeSession = this.session,
  ): Promise<string | undefined> {
    return (await loadTurns(session, thread, turn))[0]?.text;
  }

  private async compare(
    { stress: { expected }, thread, turn, compared }: Target,
    session: NativeSession,
    where: string,
    report: Report,
  ): Promise<void> {
    if (!compared || !expected) return;
    const text = (await this.answer(thread, turn, session)) ?? "";
    const damage = verify(expected, text);
    for (const { verdict, detail } of damage) report(verdict, `${where}: ${detail}`);
    if (damage.length || text === expected.text) return;
    const at = [...text].findIndex((character, index) => character !== expected.text[index]);
    report("CORRUPT", `${where}: the text between records differs from character ${at}`);
  }

  private async idle(report: Report): Promise<void> {
    const left = await this.core.unhandled(BOUNDS.idleMs);
    if (left) report("STUCK", left);
  }

  private async followUp(
    { thread, turn }: Target,
    store: NativeThreadStore,
    report: Report,
  ): Promise<void> {
    this.followUps += 1;
    await this.session.send(thread, `[scenario:follow-up] #${this.followUps}`);
    const settled = await this.settles(store, turn + 2, BOUNDS.followUpMs);
    const answer = await this.answer(thread, turn + 1);
    if (!settled || answer !== "follow-up answered")
      report("POISON", `a small follow-up got ${JSON.stringify(answer)}`);
  }

  /** A client that connects later must see what the live client saw. */
  private async readAgain(target: Target, report: Report): Promise<void> {
    const { thread, turn } = target;
    const fresh = await this.core.openSession().catch((error: Error) => {
      report("POISON", `a new client cannot connect: ${error.message}`);
    });
    if (!fresh) return;
    try {
      const store = fresh.watch(thread);
      if (!(await this.settles(store, turn + 2, BOUNDS.followUpMs))) {
        report(
          "POISON",
          `a new client sees turns ${JSON.stringify(loadedStates(store).slice(-4))}`,
        );
        return;
      }
      await this.compare(target, fresh, "new client", report);
      for (const read of [
        () => fresh.rpc.threads.get({ threadId: thread }),
        () => fresh.rpc.bootstrap.get({ threadId: thread }),
      ])
        await read().catch((error: Error) => {
          report("POISON", `a stored thread cannot be read: ${error.message}`);
        });
      const canary = fresh.watch(this.canaryThread);
      await this.settles(canary, this.canaryCount, BOUNDS.followUpMs);
      const texts = (await loadTurns(fresh, this.canaryThread)).map((turn) => turn.text);
      const wrong = texts.findIndex((text, index) => text !== `canary ${index + 1} answered`);
      if (wrong !== -1 || texts.length !== this.canaryCount)
        report(
          "BLEED",
          `the canary has ${texts.length} of ${this.canaryCount} turns, first wrong ${wrong}`,
        );
    } finally {
      await fresh.close();
    }
  }

  private async checkBystander(report: Report): Promise<void> {
    // After a network fault the client connects again by itself.
    const connected = await poll(() => this.bystander.client.rpc !== undefined, 10_000);
    const problem = connected
      ? await this.bystander.rpc.bootstrap.get({}).then(
          () => undefined,
          (error: Error) => error.message,
        )
      : "it stays offline";
    if (problem) report("BLEED", `a client on another thread cannot load: ${problem}`);
    // Core stops after it answered.
    if (problem) await poll(() => this.core.exitCode !== null, 5_000);
  }

  private async canaryTurn(): Promise<{ ms: number; problem?: string }> {
    const store = this.session.watch(this.canaryThread);
    const turn = ++this.canaryCount;
    const began = performance.now();
    await this.session.send(this.canaryThread, `[scenario:canary] #${turn}`);
    const settled = await this.settles(store, turn, BOUNDS.followUpMs);
    const ms = performance.now() - began;
    const answer = await this.answer(this.canaryThread, turn - 1);
    if (settled && answer === `canary ${turn} answered`) return { ms };
    return { ms, problem: `the canary got ${JSON.stringify(answer)}` };
  }

  async checkCanary(report: Report): Promise<void> {
    const from = Date.now();
    const { ms: totalMs, problem } = await this.canaryTurn();
    const ms = withoutDisk(from, from + totalMs, processSamples(await this.core.samples(from)));
    const limit = Math.max(BOUNDS.canaryMs, this.canaryBaselineMs * 2);
    if (problem) report("BLEED", problem);
    if (ms > limit)
      report(
        "BLEED",
        `the canary took ${Math.round(ms)} ms, at first ${Math.round(this.canaryBaselineMs)} ms`,
      );
  }

  async stop(report: Report): Promise<void> {
    await this.disconnect();
    // An event that is cut off here would keep the next case waiting for its lease.
    await this.core.unhandled(5_000);
    if (this.core.exitCode !== null) return;
    const from = Date.now();
    const { ms, code } = await this.core.terminate();
    const onDisk = diskMs(from, from + ms, processSamples(await this.core.samples(from)));
    if (ms > BOUNDS.shutdownMs || code !== 0)
      report(
        "SHUTDOWN",
        `SIGTERM took ${Math.round(ms)} ms and exited with ${code}, ${Math.round(onDisk)} ms on the disk: ${await this.core.log()}`,
      );
    if (code === null) await this.core.kill();
  }

  private async restart(id: string, report: Report): Promise<void> {
    await this.stop(report);
    // Core runs unfinished requests again, so this lets the case end before the next one starts.
    this.core.model.script(id, () => ({ text: "ended by the harness" }));
    await this.start(report);
    if (!this.dead) await this.idle(report);
  }

  /** Starts Core on what it stored so far. */
  async start(report: Report): Promise<void> {
    if (!(await this.core.launch(this.restartMs))) {
      report("POISON", `Core was not ready after ${this.restartMs} ms: ${await this.core.log()}`);
      await this.core.kill();
      this.dead = !(await this.core.launch(60_000));
      if (this.dead) {
        report("POISON", "Core did not start again");
        return;
      }
    }
    await this.connect().catch((error: Error) => {
      report("POISON", `no client can connect: ${error.message}`);
      this.dead = true;
    });
  }
}

/** Gives a case its own Core, for one that needs other settings or leaves Core broken. */
export async function withLane(
  name: string,
  options: StressOptions,
  use: (lane: Lane, findings: Finding[]) => Promise<void>,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const lane = await Lane.open(name, options);
  try {
    await use(lane, findings);
  } finally {
    findings.push(...(await lane.close()));
  }
  return findings;
}
