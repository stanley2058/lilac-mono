import type { NativeThreadStore } from "../../../../../packages/client/src/index";
import type { NativeSession, ScenarioScript } from "../../e2e/harness";
import { StressCore, poll } from "./core";
import { verify, type Payload } from "./payload";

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
  | "LEAK"
  /** A thread that the case did not touch changed or slowed. */
  | "BLEED";

export type Finding = { readonly verdict: Verdict; readonly detail: string };

const MIB = 1024 * 1024;
export const BOUNDS = {
  stallMs: 1_000,
  memoryBytes: 512 * MIB,
  memoryPerPayloadByte: 8,
  storedPerPayloadByte: 20,
  /** What a turn stores whatever its size, so it does not count as amplification. */
  storedBytes: 256 * 1024,
  shutdownMs: 5_000,
  restartMs: 10_000,
  canaryMs: 1_000,
  followUpMs: 30_000,
} as const;

export type StressCase = {
  readonly id: string;
  readonly script: ScenarioScript;
  /** What the thread must show, once and in order. */
  readonly expected: Payload;
  /** Everything the model sent, when that is more than `expected`. */
  readonly payloadBytes?: number;
  readonly modelCalls: number;
  readonly budgetMs?: number;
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

/** A deferred slot stands for every turn in its range. */
function turnCount(store: NativeThreadStore): number {
  return store.slotIds.reduce((count, id) => {
    const slot = store.get(id);
    return count + (slot && slot.kind !== "ready" ? slot.endPosition - slot.position : 1);
  }, 0);
}

/** Loads what the first page left out, as a client does when its user scrolls back. */
async function loadTurns(session: NativeSession, thread: string): Promise<Turn[]> {
  const store = session.client.thread(thread);
  for (let requests = 0; requests < 10_000; requests++) {
    const slots = store.slotIds.map((id) => store.get(id));
    const partial = slots.find((slot) => slot?.kind !== "ready" || slot.partsCursor);
    if (!partial) break;
    if (partial.kind === "ready") await session.client.loadTurnPage(thread, partial.slotId);
    else await session.client.hydrate(thread, partial.slotId);
    if (partial.kind === "failed") break;
  }
  return store.slotIds.map((id) => {
    const slot = store.get(id);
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

const megabytes = (bytes: number) => `${(bytes / MIB).toFixed(2)} MiB`;

export class Lane {
  private session!: NativeSession;
  private canaryThread = "";
  private canaryCount = 0;
  private canaryBaselineMs = 0;
  private followUps = 0;

  private constructor(
    private readonly core: StressCore,
    readonly name: string,
  ) {}

  static async open(name: string): Promise<Lane> {
    const lane = new Lane(await StressCore.start(), name);
    try {
      lane.core.model.script("canary", (_request, model) => ({
        text: `canary ${/#(\d+)/u.exec(model.lastUserText)?.[1]} answered`,
      }));
      lane.core.model.script("follow-up", () => ({ text: "follow-up answered" }));
      lane.session = await lane.core.openSession();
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

  async run(stress: StressCase): Promise<Outcome> {
    const { core } = this;
    const findings: Finding[] = [];
    const report = (verdict: Verdict, detail: string) => findings.push({ verdict, detail });
    const payloadBytes = stress.payloadBytes ?? Buffer.byteLength(stress.expected.text);
    const tag = core.model.script(stress.id, stress.script);
    const thread = await this.session.createThread(stress.id);
    const before = {
      at: Date.now(),
      redis: await core.redisBytes(),
      sqlite: await core.sqliteBytes(),
      deadLetters: await core.deadLetters(),
      work: await core.work(),
    };

    const store = this.session.watch(thread);
    const began = performance.now();
    await this.session.send(thread, `${tag} go`).catch(async (error: Error) => {
      // Core can exit while the request is in flight, which is reported below.
      if (!(await poll(() => core.exitCode !== null, 5_000))) report("FAILED", error.message);
    });
    const budgetMs = stress.budgetMs ?? 60_000;
    const settled = await this.settles(store, 1, budgetMs);
    const wallMs = performance.now() - began;
    const state = loadedStates(store)[0];
    if (!settled && core.exitCode === null)
      report("STUCK", `the turn is ${state} after ${budgetMs} ms`);
    if (state === "failed" || state === "canceled") report("FAILED", `the turn ended ${state}`);
    if (settled) await this.compare(stress, this.session, thread, "live client", report);
    if (settled) await this.idle(report);

    const work = await core.work();
    const instructions =
      work.instructions === null || before.work.instructions === null
        ? null
        : work.instructions - before.work.instructions;
    const writtenBytes = Math.max(0, work.writtenBytes - before.work.writtenBytes);
    const samples = await core.samples(before.at);
    const memory = samples.flatMap((sample) => (sample.kind === "process" ? [sample] : []));
    const probes = samples.flatMap((sample) =>
      sample.kind === "probe" ? [sample.to - sample.from] : [],
    );
    const cpuMs = (memory.at(-1)?.cpuMs ?? 0) - (memory[0]?.cpuMs ?? 0);
    const stallMs = Math.max(0, ...probes);
    if (stallMs > BOUNDS.stallMs) report("STALL", `Core did not answer for ${stallMs} ms`);
    const baseline = memory[0]?.rss ?? 0;
    const peak = Math.max(0, ...memory.map((sample) => sample.rss));
    const allowed = baseline + BOUNDS.memoryBytes + BOUNDS.memoryPerPayloadByte * payloadBytes;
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
    const calls = core.model.forScenario(stress.id).length;
    if (calls > stress.modelCalls)
      report("REPEAT", `the model was called ${calls} times instead of ${stress.modelCalls}`);

    if (core.exitCode !== null)
      report("EXIT", `Core exited with ${core.exitCode}: ${await core.log()}`);
    if (core.exitCode === null && settled) {
      await this.followUp(thread, store, report);
      await this.readAgain(stress, thread, report);
      await this.checkCanary(report);
    }
    console.log(
      `${this.name}/${stress.id}: ${Math.round(wallMs)} ms, stall ${stallMs} ms, CPU ${Math.round(cpuMs)} ms, ` +
        `${instructions === null ? "" : `${(instructions / 1e9).toFixed(1)} G instructions, `}` +
        `wrote ${megabytes(writtenBytes)}, RSS +${megabytes(peak - baseline)}, Redis +${megabytes(stored.redis)}, SQLite +${megabytes(stored.sqlite)}`,
    );
    for (const finding of findings) console.log(`  ${finding.verdict}: ${finding.detail}`);
    // A bad case leaves a large heap or a broken process behind, which would hide the next case.
    if (findings.length > 0) await this.restart(stress, report);
    return { findings, instructions, writtenBytes };
  }

  async close(): Promise<Finding[]> {
    const findings: Finding[] = [];
    const report = (verdict: Verdict, detail: string) => findings.push({ verdict, detail });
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

  private async compare(
    stress: StressCase,
    session: NativeSession,
    thread: string,
    where: string,
    report: (verdict: Verdict, detail: string) => void,
  ): Promise<void> {
    const [turn] = await loadTurns(session, thread);
    const text = turn?.text ?? "";
    const damage = verify(stress.expected, text);
    for (const { verdict, detail } of damage) report(verdict, `${where}: ${detail}`);
    if (damage.length || text === stress.expected.text) return;
    const at = [...text].findIndex((character, index) => character !== stress.expected.text[index]);
    report("CORRUPT", `${where}: the text between records differs from character ${at}`);
  }

  private async idle(report: (verdict: Verdict, detail: string) => void): Promise<void> {
    let pending: string[] = [];
    const finished = await poll(async () => {
      if (this.core.exitCode !== null) return true;
      pending = await this.core.pendingEntries();
      return pending.length === 0 && this.core.unfinishedRequests() === 0;
    }, 30_000);
    if (!finished)
      report(
        "STUCK",
        `${this.core.unfinishedRequests()} unfinished requests, pending ${pending.join(", ") || "none"}`,
      );
  }

  private async followUp(
    thread: string,
    store: NativeThreadStore,
    report: (verdict: Verdict, detail: string) => void,
  ): Promise<void> {
    this.followUps += 1;
    await this.session.send(thread, `[scenario:follow-up] #${this.followUps}`);
    const settled = await this.settles(store, 2, BOUNDS.followUpMs);
    const answer = (await loadTurns(this.session, thread))[1]?.text;
    if (!settled || answer !== "follow-up answered")
      report("POISON", `a small follow-up got ${JSON.stringify(answer)}`);
  }

  /** A client that connects later must see what the live client saw. */
  private async readAgain(
    stress: StressCase,
    thread: string,
    report: (verdict: Verdict, detail: string) => void,
  ): Promise<void> {
    const fresh = await this.core.openSession();
    try {
      const store = fresh.watch(thread);
      if (!(await this.settles(store, 2, BOUNDS.followUpMs))) {
        report("POISON", `a new client sees turns ${JSON.stringify(loadedStates(store))}`);
        return;
      }
      await this.compare(stress, fresh, thread, "new client", report);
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

  private async canaryTurn(): Promise<{ ms: number; problem?: string }> {
    const store = this.session.watch(this.canaryThread);
    const turn = ++this.canaryCount;
    const began = performance.now();
    await this.session.send(this.canaryThread, `[scenario:canary] #${turn}`);
    const settled = await this.settles(store, turn, BOUNDS.followUpMs);
    const ms = performance.now() - began;
    const answer = (await loadTurns(this.session, this.canaryThread))[turn - 1]?.text;
    if (settled && answer === `canary ${turn} answered`) return { ms };
    return { ms, problem: `the canary got ${JSON.stringify(answer)}` };
  }

  private async checkCanary(report: (verdict: Verdict, detail: string) => void): Promise<void> {
    const { ms, problem } = await this.canaryTurn();
    const limit = Math.max(BOUNDS.canaryMs, this.canaryBaselineMs * 2);
    if (problem) report("BLEED", problem);
    if (ms > limit)
      report(
        "BLEED",
        `the canary took ${Math.round(ms)} ms, at first ${Math.round(this.canaryBaselineMs)} ms`,
      );
  }

  private async stop(report: (verdict: Verdict, detail: string) => void): Promise<void> {
    await this.session.close().catch(() => undefined);
    if (this.core.exitCode !== null) return;
    const { ms, code } = await this.core.terminate();
    if (ms > BOUNDS.shutdownMs || code !== 0)
      report("SHUTDOWN", `SIGTERM took ${Math.round(ms)} ms and exited with ${code}`);
    if (code === null) await this.core.kill();
  }

  private async restart(
    stress: StressCase,
    report: (verdict: Verdict, detail: string) => void,
  ): Promise<void> {
    await this.stop(report);
    // Core runs unfinished requests again, so this lets the case end before the next one starts.
    this.core.model.script(stress.id, () => ({ text: "ended by the harness" }));
    if (!(await this.core.launch(BOUNDS.restartMs))) {
      report("POISON", `Core did not restart: ${await this.core.log()}`);
      await this.core.kill();
      if (!(await this.core.launch(60_000))) throw new Error("Core did not start again");
    }
    this.session = await this.core.openSession();
    await this.idle(report);
  }
}
