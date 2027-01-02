import path from "node:path";
import { Panic } from "better-result";
import { DEFAULT_EXIT_TIMEOUT_MS } from "../../../../src/runtime/process-handlers";
import type { Domain } from "../../engine/decisions";
import { simulateSpawn } from "../../engine/globals";
import { SimulatedProcess } from "../../engine/process";
import type { Parameters, Scenario, World } from "../../engine/run-case";
import { SimulationStopped, type Generation } from "../../engine/simulation";
import { HANG_MS, SimulatedBlobs } from "../../models/blob-store";
import { SimulatedRedis } from "../../models/redis";
import { AgentLedger, type AcceptedWork, type Behaviour } from "../../models/workflow-agents";
import { loadWorkflowSandbox } from "../../models/workflow-sandbox";
import { SandboxFaults } from "../../models/workflow-sandbox-faults";
import { loadWorkflowProduction, loadWorkflowTool } from "../../production";
import { startWorkflowCore } from "./engine";
import { Hearing } from "./hearing";
import { drawParameters, FIRST_PLANS, SIMPLEST } from "./parameters";
import { AGENT_OPTIONS, answerTo, planNamed } from "./plans";
import { ProgramRules } from "./programs";
import { Replies } from "./replies";
import { RunRules } from "./runs";
import { TriggerRules, unfinished, type Schedule, type Zone } from "./schedule";
import { WorkflowTables, type RunRow } from "./tables";
import { Users } from "./users";

export { planNamed, planSource, StepFailed } from "./plans";
export { invocationRecords } from "./records";

const MINUTE_MS = 60_000;
/** Longer than two times of each cron trigger are apart. */
const SUSPENDED_MS = 10 * 60_000;
/** The longest that a plan or a trigger waits, unless the clock is set back meanwhile. */
const LONGEST_WAIT_MS = MINUTE_MS;
/** After this, nobody waits for a cron trigger that makes up for missed times. */
const LONGEST_DELAY_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * 60 * MINUTE_MS;
const STANDSTILLS: Domain = ["never", 1_000, 30_000];
/** An engine that has started takes over the runs of the one before it at its first tick. */
const ADOPTION_MS = 10_000;
/** The scheduler looks for due triggers twice a second. */
const FIRE_MS = 10_000;
const LAST_RUN = 8;
const PROBE = 9;
const FINALE = 10;
/** Longer than the idle timeout of a case that has one. */
const LONG_WORK_MS = 38_000;
const FORCED_EXIT_MS = DEFAULT_EXIT_TIMEOUT_MS;
/** How far ahead users set a timestamp. */
const TIMESTAMP_MS = 20_000;
const GAPS: Domain = [0, 10, 500, 20_000, 65_000];

/** Whether a commit has failed in a way that does not tell what it has stored. */
const leavesDatabaseUnknown = (error: unknown): boolean =>
  error instanceof Error &&
  (error.message.endsWith("atomicity is unknown") || leavesDatabaseUnknown(error.cause));

/**
 * Core's workflow engine, trigger scheduler, wait resolver and workflow tool with a model of the agent runner.
 * Users start, repeat, pause, cancel and edit workflows, and the agents of those can fail, stall or say too much.
 */
export const workflow: Scenario = {
  name: "workflow",
  limits: { events: 200_000, eventsPerInstant: 30_000, virtualMs: 60 * MINUTE_MS },
  recoveryMs: 8 * MINUTE_MS,
  rates: {
    crash: [0, 0.0005, 0.003],
    pause: [0, 0, 0.0005, 0.002],
    stall: [0, 0, 0.0005, 0.002],
    net: [0, 0, 0.002, 0.02],
    send: [0, 0.01, 0.05],
    reply: [0, 0.01, 0.05],
    late: [0, 0, 0.01],
    order: [0, 0.1],
    unsent: [0, 0.5],
    gap: [0.5],
    cancel: [0, 0, 0.4],
    hold: [0, 0, 0.4],
    resume: [0.5],
    again: [0, 0.5],
    answer: [0.5],
    work: [0.1, 0.5],
    agent: [0, 0, 0.3],
    output: [0, 0.5],
    silence: [0, 0.2],
    stop: [0.5],
    standstill: [0.5],
    sandbox: [0, 0.2],
    cut: [0, 0, 0.004],
    sqlite: [0, 0, 0.004],
    clock: [0, 0, 0.001],
    suspend: [0, 0, 0.001],
    skew: [0, 0.5],
    cpu: [0, 0, 0.2],
    blob: [0, 0.2],
    file: [0, 0, 0.05],
  },
  parameters: drawParameters,
  exhaustive: FIRST_PLANS.map((plan) => ({ ...SIMPLEST, plan })),
  simpler: (parameters) =>
    Object.entries(SIMPLEST)
      .filter(([name, value]) => (parameters[name] ?? value) !== value)
      .map(([name, value]) => ({ ...parameters, [name]: value })),
  async create({ simulation, production, parameters: given, directory }): Promise<World> {
    const parameters: Parameters = { ...SIMPLEST, ...given };
    const modules = {
      ...(await loadWorkflowProduction(production)),
      ...(await loadWorkflowTool(production)),
    };
    const { eventBus } = production;
    const plan = planNamed(String(parameters.plan));
    const maxActiveRuns = Number(parameters.maxActive);
    const idleTimeoutMs = Number(parameters.idleSeconds) * 1_000 || 60 * MINUTE_MS;
    const redisOutages = parameters.redis === "outages";
    const sandboxes = new SandboxFaults(simulation);
    const sandbox = await loadWorkflowSandbox(modules.sandboxChild, sandboxes);
    const hasLargeResults = parameters.plan === "large";
    const blobDirectory = path.join(directory, "blobs");
    const blobs = hasLargeResults
      ? SimulatedBlobs.inFiles(simulation, blobDirectory)
      : SimulatedBlobs.inMemory(simulation);
    const dbPath = path.join(directory, "workflow.db");
    const tables = new WorkflowTables(simulation, dbPath);
    const redis = new SimulatedRedis(simulation);
    if (parameters.adapter === "silent") redis.silence("evt.adapter");
    const stopsFinale = parameters.finale === "cancel" || parameters.finale === "pause";
    let faultFree: number | undefined;
    let ending = false;
    let finaleActed = false;
    let suspendedUntil = 0;
    let stopping: Generation | undefined;
    let hanging: Generation | undefined;

    /** Since when a Core runs that no fault has touched. */
    const undisturbedSince = (): number | undefined => {
      const { core } = users;
      if (faultFree === undefined || !core?.generation.alive) return undefined;
      if (core.generation === stopping || core.generation === hanging) return undefined;
      const { pausedUntil } = core.generation;
      return Math.max(faultFree, core.readyAt, pausedUntil, simulation.disturbedUntil);
    };
    const script = (runId: string): Partial<Behaviour> | undefined =>
      runs.nameOf(runId) === `run-${FINALE}`
        ? { duration: LONG_WORK_MS, end: "answers", output: "steady" }
        : undefined;
    const ledger = new AgentLedger(simulation, {
      answer: answerTo,
      stateOf(runId) {
        tables.refresh();
        return runs.stateOf(runId);
      },
      canBeSilent: idleTimeoutMs < MINUTE_MS,
      script,
    });
    const hearing = new Hearing({ simulation, eventBus, redis, idleTimeoutMs, undisturbedSince });
    const users = new Users({
      simulation,
      directory,
      plan,
      idleTimeoutMs,
      maxActiveRuns,
      outages: redisOutages,
      blobFailures: () => blobs.failures,
      isStopping: (generation) => stopping === generation,
      nameOf: (runId) => runs.nameOf(runId),
      runs() {
        tables.refresh();
        return tables.runs();
      },
      triggers() {
        tables.refresh();
        return tables.triggers();
      },
    });
    const triggers = new TriggerRules(simulation, users.schedules, maxActiveRuns);
    const replies = new Replies({
      simulation,
      eventBus,
      redis,
      tables,
      users,
      nameOf: (runId) => runs.nameOf(runId),
      outages: redisOutages,
    });
    const notices = new Map<string, string>();
    const runs: RunRules = new RunRules({
      expiredStarts: blobs.expiredStarts,
      notices,
      simulation,
      production: modules,
      tables,
      ledger,
      hearing,
      sandboxes,
      triggers,
      plan,
      maxActiveRuns,
      versionsFor: (origin) => users.versionsFor(origin),
      cancelledByUser: users.cancelledRuns,
      possibleReplies: (runId) => replies.possible(runId),
    });
    const nameOf = (runId: string): string => runs.nameOf(runId);
    const programs = new ProgramRules({ simulation, sandboxes, tables, nameOf });
    const checkRequest = (work: AcceptedWork, policy: object): void => {
      if (parameters.plan !== "options") return;
      const { profile, model, reasoning, options } = AGENT_OPTIONS;
      const expected = { profile, model, reasoning, options, cwd: "/packages" };
      if (
        Bun.deepEquals(work.asked, { profile, model, reasoning }) &&
        Bun.deepMatch(expected, policy)
      )
        return;
      simulation.violation({
        invariant: "agent-gets-its-options",
        operation: "authorizeAgentDispatch",
        detail: `${work.name} got ${JSON.stringify({ ...policy, asked: work.asked })}`,
      });
    };

    /** The engine ends all of Core with a panic, which is right only when nobody can tell what the database holds. */
    const requireNoPanic = (panic: Panic): void => {
      if (leavesDatabaseUnknown(panic)) return;
      const cause = panic.cause instanceof Error ? panic.cause.message : panic.message;
      simulation.violation({
        invariant: "core-does-not-panic",
        operation: cause.replace(/\d+/gu, "N"),
        detail: `Core ends with a panic: ${cause}`,
      });
    };

    const process = new SimulatedProcess(simulation, "core", (generation) => {
      simulateSpawn(generation, sandbox(generation));
      generation.task("startup", () => start(generation));
    });
    blobs.onHang = (generation) => {
      hanging = generation;
      generation.after("restart", HANG_MS, () => process.restart());
    };
    const fail = (generation: Generation, error: unknown): void => {
      if (error instanceof SimulationStopped) throw error;
      if (!generation.alive) return;
      const reason = error instanceof Error ? error.message : String(error);
      if (Panic.is(error)) requireNoPanic(error);
      else programs.requireStartup(generation, reason);
      generation.after("exit", 0, () => process.exit(reason));
    };
    const start = (generation: Generation): Promise<void> =>
      boot(generation).catch((error: unknown) => fail(generation, error));
    const boot = async (generation: Generation): Promise<void> => {
      const core = await startWorkflowCore({
        generation,
        simulation,
        production,
        modules,
        directory,
        dbPath,
        blobs,
        redis,
        redisOutages,
        maxActiveRuns,
        notices,
        ledger,
        hearing,
        checkRequest,
        fail: (error) => fail(generation, error),
      });
      generation.note("ready");
      await users.coreIsReady(core);
    };

    const submit = (index: number): void =>
      users.start(index, Number(simulation.choose(`gap:run-${index}`, GAPS)), true);
    const cron = (zone: Zone, missed: unknown, overlap: unknown) => (): Schedule => ({
      kind: "cron",
      zone,
      skipMissed: missed === "skip",
      overlap: overlap === "parallel" ? "parallel" : "coalesce",
    });
    const schedule = (index: number, planned: (now: number) => Schedule): void =>
      users.schedule({
        index,
        delay: Number(simulation.choose(`gap:trigger-${index}`, GAPS)),
        plan: planned,
        // After an edit, the same request asks for a trigger of the new version.
        repeats: parameters.edit !== "yes",
      });
    const timestamp = (now: number): Schedule => ({ kind: "timestamp", at: now + TIMESTAMP_MS });
    const { missed, overlap } = parameters;
    process.startAfter(0);
    switch (parameters.start) {
      case "user":
        for (let index = 1; index <= Number(parameters.runs); index += 1) submit(index);
        break;
      case "timestamp":
        schedule(1, timestamp);
        break;
      case "cron":
        schedule(1, cron(parameters.zone as Zone, missed, overlap));
        break;
      default:
        submit(1);
        schedule(1, timestamp);
        schedule(2, cron("utc", missed, overlap));
        schedule(3, cron("kolkata", missed === "skip" ? "each" : "skip", overlap));
    }
    if (parameters.edit === "yes") users.edit();
    const hasCron = parameters.start === "cron" || parameters.start === "mixed";
    if (hasCron) {
      const at = simulation.choose("standstill:host", STANDSTILLS);
      if (at !== "never")
        users.does("stops the container", Number(at), ({ generation }) => {
          if (faultFree !== undefined) return Promise.resolve();
          generation.pause(SUSPENDED_MS);
          suspendedUntil = generation.pausedUntil;
          return Promise.resolve();
        });
    }

    /** Without faults, nothing keeps a started engine from the runs that its predecessor left. */
    const requireAdoption = (run: RunRow): void => {
      const { core } = users;
      if (faultFree === undefined || !core?.generation.alive || run.state !== "running") return;
      if (core.generation.startedAt < faultFree) return;
      if (simulation.now - core.readyAt < ADOPTION_MS) return;
      if ((run.claimedAt ?? 0) >= core.generation.wallNow() - core.generation.uptime()) return;
      simulation.violation({
        invariant: "run-continues-after-restart",
        operation: "tryClaimRun",
        detail: `${runs.nameOf(run.id)} has no engine ${simulation.now - core.readyAt} ms after Core was ready`,
      });
    };
    /** A timestamp waits for a free slot. A cron trigger has used its time either way. */
    const requireFires = (): void => {
      const since = undisturbedSince();
      if (since === undefined || simulation.now - since < FIRE_MS) return;
      for (const trigger of tables.triggers()) {
        if (trigger.state !== "active" || trigger.nextFireAt === null) continue;
        // A trigger that makes up for missed times fires once in each tick.
        const lateSince = Math.max(trigger.nextFireAt, trigger.updatedAt);
        const lateBy = simulation.wallOf("core") - lateSince;
        if (lateBy < FIRE_MS) continue;
        if (users.schedules.get(trigger.origin)?.kind === "timestamp" && isFull()) continue;
        simulation.violation({
          invariant: "trigger-fires-on-time",
          operation: "tickOnce",
          detail: `${trigger.origin} is due for ${lateBy} ms`,
        });
      }
    };
    /** To make up for days takes longer than a case. */
    const cancelLateTriggers = (): void => {
      for (const { id, origin, state, nextFireAt } of tables.triggers()) {
        if (state !== "active" || nextFireAt === null) continue;
        if (simulation.wallOf("core") - nextFireAt > LONGEST_DELAY_MS)
          users.cancelTrigger(id, origin, 0);
      }
    };
    const isFull = (): boolean => tables.runs().filter(unfinished).length >= maxActiveRuns;

    /** A deadline is a time of the clock, so a run may sleep for as long as that clock was set back. */
    const sleepsFor = ({ id }: RunRow, now: number): boolean =>
      simulation.clockChanges > 0 &&
      tables
        .read<{ readonly deadline: number }>(
          `SELECT COALESCE(due_at, deadline_at) AS deadline FROM workflow_waits WHERE run_id = '${id}' AND state = 'pending'`,
        )
        .some(({ deadline }) => deadline > now + LONGEST_WAIT_MS);

    /** Correct the simulated clock if a rollback left every slot asleep beyond the recovery budget. */
    const finishDelayedWaits = (): void => {
      if (simulation.clockChanges === 0) return;
      const now = simulation.wallOf("core");
      const active = tables.runs().filter(unfinished);
      if (active.length < maxActiveRuns || !active.every((run) => sleepsFor(run, now))) return;
      const [wait] = tables.read<{ readonly due: number }>(
        "SELECT MAX(COALESCE(due_at, deadline_at)) AS due FROM workflow_waits WHERE state = 'pending'",
      );
      if (wait) simulation.setClock("core", wait.due - now);
    };

    /** Uploads that nobody has kept go after a day. The result of a run is not one of them. */
    let isTidy = true;
    const tidyBlobs = (): void => {
      isTidy = false;
      simulation.suspend(2 * DAY_MS);
      users.does("waits for the maintenance", 0, async ({ blobStore }) => {
        await blobStore.maintain();
        isTidy = true;
        read.clear();
        for (const run of tables.runs()) readArtifact(run);
      });
    };

    const endCore = (): void => {
      ending = true;
      users.ends(Number(parameters.shutdownAfter), async (live) => {
        if (parameters.shutdown !== "stop") return process.restart();
        stopping = live.generation;
        // A connection that hangs can hold up the stop of its reader for good.
        // test-wait-justification: the simulator's own clock, which takes no real time
        const deadline = new Promise<void>((resolve) => setTimeout(resolve, FORCED_EXIT_MS));
        await Promise.race([live.stop(), deadline]).finally(() => process.restart());
      });
    };
    /** What a user does to the run whose agent works for long. */
    const actInFinale = (run: RunRow): void => {
      if (finaleActed || ledger.workingFor(run.id).length === 0) return;
      finaleActed = true;
      if (parameters.finale === "cancel") users.cancel(run.id, 300);
      if (parameters.finale === "pause") users.pause(run.id, 300);
    };
    let checked = 0;
    let checkedAt = -1;
    const seen = new Set<string>();
    const read = new Set<string>();
    const readArtifact = (run: RunRow): void => {
      if (run.artifact === null || read.has(run.id)) return;
      read.add(run.id);
      users.readResult(run.id, (value) => runs.requireValue(run.id, value));
    };

    return {
      processes: [process],
      get submitted() {
        return users.pending.size === 0;
      },
      afterFaults() {
        faultFree = simulation.now;
        finishDelayedWaits();
        cancelLateTriggers();
        // A new run is under way when Core ends, whatever became of the others.
        submit(LAST_RUN);
        if (parameters.finale !== "none") users.start(FINALE, 0);
        // Core has to kill the program of the run that a user stops now.
        if (stopsFinale) sandboxes.usual = "ignores SIGTERM";
      },
      check() {
        tables.refresh();
        // Most of the events at one moment change nothing that the rules look at.
        if (tables.commits === checked && simulation.now === checkedAt) return;
        checkedAt = simulation.now;
        if (tables.commits !== checked) {
          checked = tables.commits;
          triggers.observe(tables.triggers(), tables.runs());
          runs.observe(tables.runs());
        }
        runs.requireAgents(undisturbedSince());
        requireFires();
        const engine = users.core?.generation;
        if (engine?.alive) programs.require(engine, undisturbedSince());
        for (const run of tables.runs()) {
          if (!seen.has(run.id)) {
            seen.add(run.id);
            users.sees(run.id);
          }
          requireAdoption(run);
          readArtifact(run);
          const name = runs.nameOf(run.id);
          if (faultFree !== undefined && run.state === "paused")
            users.settle(run.id, runs.sinceOf(run.id));
          if (name === `run-${LAST_RUN}` && run.state === "running" && !ending) endCore();
          if (name === `run-${FINALE}`) actInFinale(run);
        }
        if (parameters.plan === "reply") replies.answer();
      },
      outstanding() {
        const { core } = users;
        const now = simulation.wallOf("core");
        const left = tables.runs().filter(unfinished);
        const awake = left.filter((run) => !sleepsFor(run, now));
        const waiting = awake.map((run) => `${runs.nameOf(run.id)} is ${run.state}`);
        // A paused run waits for a user, who comes back after the faults.
        if (faultFree === undefined && waiting.every((line) => line.endsWith("paused")))
          waiting.length = 0;
        for (const trigger of tables.triggers()) {
          if (trigger.state !== "active") continue;
          const next = trigger.nextFireAt ?? 0;
          const due = trigger.nextFireAt !== null && next <= now;
          const once = users.schedules.get(trigger.origin)?.kind === "timestamp";
          // It ends with the run that it has started.
          const isAhead = next > now + LONGEST_WAIT_MS || awake.length < left.length;
          if (due || (once && !isAhead))
            waiting.push(`${trigger.origin} is ${due ? "due" : "active"}`);
        }
        for (const work of ledger.accepted.values()) waiting.push(`${work.name} still runs`);
        // A run that sleeps keeps its program.
        const programs = sandboxes.living.slice(left.length - awake.length);
        if (core) for (const name of programs) waiting.push(`${name} still runs`);
        if (faultFree !== undefined && !ending) waiting.push("core still has to end once");
        if (!core?.generation.alive) waiting.push("core is not ready");
        if (simulation.now < suspendedUntil) waiting.push("the container stands still");
        if (!isTidy) waiting.push("the blob storage is not tidy");
        for (const origin of users.pending) waiting.push(`${origin} is not accepted`);
        return waiting;
      },
      probe() {
        // The triggers of a cron would have to make up for all that time.
        if (hasLargeResults && !hasCron) tidyBlobs();
        users.start(PROBE, 0);
      },
      close() {
        tables.close();
      },
    };
  },
};
