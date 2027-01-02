import path from "node:path";
import { simulateSpawn } from "../engine/globals";
import type { Domain } from "../engine/decisions";
import type { Scenario, World } from "../engine/run-case";
import { SimulationStopped, type Generation } from "../engine/simulation";
import { HANG_MS, SimulatedBlobs } from "../models/blob-store";
import { chatConfig, SimulatedChat, USER, type ChatOutput } from "../models/chat";
import { startSimulatedCore, type SimulatedCore } from "../models/core";
import { configFile, MODELS, takeDataDirectory, type Settings } from "../models/core-settings";
import { SimulatedModel } from "../models/language-model";
import {
  CONDUCT_RATES,
  ModelConduct,
  workflowLimitsOf,
  type Conduct,
} from "../models/model-conduct";
import { createLogs, keepLogs } from "../models/logs";
import { installPrivateDirectories } from "../models/runner/private-directories";
import { firstSafety, SAFETIES } from "../models/tools/safety";
import { SimulatedRedis } from "../models/redis";
import { redisOutages } from "../models/redis-client";
import { RedisFaults, type RedisFaultOptions } from "../models/redis-faults";
import { StoredDamage } from "../models/sqlite-damage";
import { loadWorkflowSandbox } from "../models/workflow-sandbox";
import { loadCoreProduction, loadWorkflowProduction } from "../production";
import { answerChecks, doubledAnswers, isOwed, missingReplies, unrouted } from "./core/answers";
import { cancelChecks } from "./core/cancel-checks";
import { Calendar } from "./core/calendar";
import { conductChecks, conductFor } from "./core/conduct";
import { contextChecks } from "./core/context-checks";
import { extendCore } from "./core/extensions";
import { EXTRAS, extraWork } from "./core/extra-work";
import { SimulatedGate } from "./core/gate";
import { heartbeatChecks, isHeartbeat } from "./core/heartbeat-checks";
import { leftInRedis } from "./core/losses";
import { keepChecks } from "./core/keep-checks";
import { leftovers } from "./core/leftover-checks";
import { CoreLife } from "./core/life";
import { ENDS_WITHIN_MS, lifeChecks } from "./core/life-checks";
import { logChecks } from "./core/log-checks";
import { modelChecks } from "./core/model-checks";
import { moveChecks } from "./core/moves";
import { receptionChecks } from "./core/reception";
import { replyChecks } from "./core/reply-checks";
import { requestChecks } from "./core/request-checks";
import { promptChecks } from "./core/prompt-checks";
import { SettingsEditor } from "./core/settings";
import { settlingChecks } from "./core/settling";
import { CoreState } from "./core/state";
import { missingFiles, talkChecks } from "./core/talk-checks";
import { stepChecks } from "./core/step-checks";
import { GUEST, Talk } from "./core/talk";
import { GAPS, Users } from "./core/users";
import { workflowChecks } from "./core/workflow-checks";
import { invocationRecords, planNamed, planSource, StepFailed } from "./workflow";

const MINUTE_MS = 60_000;
const RUN = "run-1";
const HEARTBEAT_PLANS = ["often", "yearly"] as const;
/**
 * A publication without a receipt waits for the next start of Core, and a Core that ends can take a message with
 * it before it stores it. So the last request may never begin.
 */
const STUCK_MS = 90_000;
const STARTS_AGAIN_MS = 30_000;
const PLACES: Domain = ["channels", "threads"];
const SIMPLEST = {
  channels: 1,
  mode: "mention",
  messages: 1,
  workflow: "none",
  shutdown: "kill",
  redis: "blips",
  chat: "steady",
  model: "steady",
  output: "default",
  extra: "none",
  editing: "patch",
  lookups: "steady",
  talk: "none",
  gate: "off",
  stops: "at the end",
  users: "patient",
  watchdog: "off",
  heartbeat: "off",
  settings: "fixed",
  clock: "steady",
  server: "steady",
  conduct: "plain",
  stored: "whole",
  safety: "trusted",
  host: "local",
};
/** A case with the tools of Core also has the safety modes of its channels. */
export function safetyFor(
  channels: number,
  pick: <T>(...values: readonly T[]) => T,
): { readonly safety: string; readonly channels: number } {
  const safety = pick(...SAFETIES);
  return { safety, channels: safety === "mixed" ? 2 : channels };
}

/** How long the work takes that is under way when Core ends. The second is longer than a stop may take. */
const LAST_WORK: Domain = [0, 8_000];
/** What can go wrong with Redis itself. */
const SERVER_FAULTS: Readonly<Record<string, RedisFaultOptions>> = {
  steady: {},
  restarts: { restarts: "keeps all" },
  loses: { restarts: "recent" },
  full: { full: true },
};

/**
 * Core as one process: what users write in a chat reaches the real Discord router, request delivery, agent
 * runner, journal, output relay and workflow engine, and the answers reach the chat. The native surface, the
 * tool server and the search workers are absent.
 */
export const core: Scenario = {
  name: "core",
  share: 4,
  limits: { events: 300_000, eventsPerInstant: 10_000, virtualMs: 40 * MINUTE_MS },
  // The faults of half a case have to last longer than the lookups of a conversation that fail.
  limitsFor: ({ extra, lookups }) =>
    extra === "schedules" && lookups === "fail"
      ? { ...core.limits, events: 900_000, virtualMs: 110 * MINUTE_MS }
      : undefined,
  // Core only gives up on a tool that says nothing after ten minutes, retries included, and then one more message follows.
  recoveryMs: 12 * MINUTE_MS,
  rates: {
    crash: [0, 0.0005, 0.002],
    pause: [0, 0, 0.0005, 0.002],
    stall: [0, 0, 0.0005, 0.002],
    outage: [0, 0, 0.0005, 0.002],
    net: [0, 0, 0.002, 0.02],
    send: [0, 0.01, 0.05],
    reply: [0, 0.01, 0.05],
    late: [0, 0, 0.01],
    order: [0, 0.1],
    gateway: [0, 0, 0.01, 0.05],
    unsent: [0, 0.5],
    gap: [0.7],
    act: [0, 0.6, 0.9],
    regret: [0, 0.3, 0.8],
    stop: [0.0005, 0.002],
    hurry: [0.3, 0.7],
    settings: [0.001, 0.005],
    tune: [0, 0.6],
    safety: [0.5],
    jump: [0.0005, 0.002],
    idle: [0.5, 0.9],
    tools: [0.5],
    wants: [0.9],
    time: [0, 0.2, 0.6],
    rest: [0, 1],
    uses: [0.5, 0.9],
    job: [0.5, 0.8],
    mishap: [0, 0.2],
    tool: [0.5, 0.9],
    runner: [0, 0, 0.02, 0.1],
    work: [0, 0, 0.02, 0.1],
    quit: [0, 0.2],
    host: [0.75],
    ssh: [0, 0.1, 0.3],
    line: [0, 0.01, 0.05],
    told: [0, 0.1, 0.4],
    alias: [0, 0.7],
    cancels: [0.2, 0.8],
    question: [0.5],
    schedule: [0.6],
    hears: [0.3, 0.8],
    repeats: [0, 0.3],
    check: [0.3, 0.8],
    lookup: [0.3, 0.6],
    silence: [0.9],
    answers: [0.5, 0.9],
    presses: [0.6, 0.9],
    away: [0, 0.5],
    unposted: [0.5],
    old: [0.8],
    talk: [0.8],
    place: [0.3],
    where: [0.3],
    which: [0, 0.5, 0.8],
    among: [0.6],
    about: [0.7],
    calm: [0.8],
    count: [0.6],
    mention: [0.5],
    history: [0, 0.8],
    download: [0, 0.2, 0.6],
    gate: [0.4],
    thinks: [0.5],
    cut: [0, 0, 0, 0.002],
    sqlite: [0, 0, 0, 0.001],
    blob: [0, 0, 0, 0.1],
    cpu: [0, 0, 0, 0.05],
    rows: [0.5],
    skew: [0, 0, 0.5],
    "redis-restart": [0.0005, 0.002],
    "redis-down": [0.5],
    "redis-full": [0.0005, 0.002],
    ...CONDUCT_RATES,
    works: [0.5],
    starts: [0.8],
    plan: [0.8],
    limit: [0, 0.6],
    policy: [0.7],
    again: [0, 0.4],
    cancel: [0, 0, 0.4],
    hold: [0, 0, 0.5],
    resume: [0.5],
    answer: [0.6],
    stranger: [0, 0.6],
  },
  parameters(random) {
    const pick = <T>(...values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
    const rarely = <T>(usual: T, other: T): T => (random() < 1 / 6 ? other : usual);
    const parameters = {
      channels: pick(1, 1, 2),
      mode: pick("mention", "active", "direct"),
      messages: pick(1, 2, 3, 5),
      workflow: pick("none", "none", "agent", "pair", "nap"),
      shutdown: pick("kill", "stop"),
      redis: pick("blips", "blips", "blips", "outages"),
      chat: pick("steady", "steady", "outages"),
      model: pick("steady", "steady", "outages"),
      output: pick("default", "preview", "inline"),
      extra: pick(...EXTRAS),
      talk: pick("none", "none", "none", "lively"),
      gate: pick("off", "off", "off", "on"),
      // Each of these hides other faults, so most cases have at most one of them.
      stops: pick("at the end", "at the end", "at the end", "anytime"),
      users: pick("patient", "patient", "patient", "anytime"),
      watchdog: rarely("off", "on"),
      heartbeat: rarely("off", pick("often", "yearly")),
      settings: rarely("fixed", "edited"),
      clock: rarely("steady", pick("jumps", "days")),
    };
    // Drawn last, so that the other cases stay what they were.
    const waits = parameters.workflow === "none" && random() < 0.25;
    const chosen = waits ? { ...parameters, workflow: "reply" } : parameters;
    const equipped = {
      ...chosen,
      ...(chosen.extra === "tools" ? { editing: pick("patch", "edit", "anchors") } : {}),
      ...(chosen.extra === "schedules" ? { lookups: rarely("steady", "fail") } : {}),
    };
    const server = rarely("steady", pick("restarts", "loses", "full"));
    const conduct = conductFor(equipped, pick);
    const drawn = { ...equipped, server, conduct, stored: rarely("whole", "damaged") };
    // Its card is first drawn when it has ended already.
    const isQuick = drawn.extra === "cards" && drawn.workflow === "none" && random() < 0.5;
    const timed = isQuick ? { ...drawn, workflow: "quick" } : drawn;
    return timed.extra === "tools" ? { ...timed, ...safetyFor(timed.channels, pick) } : timed;
  },
  exhaustive: ["none", "agent"].map((plan) => ({ ...SIMPLEST, workflow: plan })),
  simpler: (parameters) =>
    Object.entries(SIMPLEST)
      .filter(([name, value]) => parameters[name] !== value)
      .map(([name, value]) => ({ ...parameters, [name]: value })),
  async create({ simulation, production, parameters, directory }): Promise<World> {
    const conduct = (parameters.conduct ?? "plain") as Conduct;
    const modules = await loadCoreProduction(production);
    const workflowModules = await loadWorkflowProduction(production);
    const { eventBus } = production;
    const plan = planNamed(parameters.workflow === "none" ? "agent" : String(parameters.workflow));
    const sandbox = await loadWorkflowSandbox(workflowModules.sandboxChild);
    const blobs = SimulatedBlobs.inMemory(simulation);
    const redis = new SimulatedRedis(simulation);
    const redisFaults = new RedisFaults(
      simulation,
      redis,
      SERVER_FAULTS[String(parameters.server ?? "steady")]!,
    );
    const isDirect = parameters.mode === "direct";
    const isLively = parameters.talk === "lively";
    const chat = new SimulatedChat(simulation, {
      channels: Number(parameters.channels),
      direct: isDirect,
      outages: parameters.chat === "outages",
      output: (parameters.output ?? "default") as ChatOutput,
      ...(isLively || parameters.extra === "runs" ? { users: [USER, GUEST] } : {}),
      threads: isLively && !isDirect && simulation.choose("place:chat", PLACES) === "threads",
    });
    const model = new SimulatedModel(
      simulation,
      parameters.model === "outages",
      new ModelConduct(simulation, conduct),
      (names) => names.forEach((name) => state.unanswered.add(name)),
    );
    const state = new CoreState(simulation, parameters, chat, model, redis, directory);
    state.blobs = blobs;
    const damage = new StoredDamage(simulation, path.join(directory, "request-delivery.db"), [
      {
        table: "request_delivery_records",
        id: "request_delivery_id",
        columns: ["envelope_json", "input_handles_json"],
      },
    ]);
    state.unreadable = damage.ids;
    const giveDataDirectoryBack = takeDataDirectory(modules, directory);
    const privateDirectories = installPrivateDirectories(directory);
    const calendar = new Calendar(state, () => unfinished().length === 0);
    const heartbeat = HEARTBEAT_PLANS.find((name) => name === parameters.heartbeat);
    const heartbeats = heartbeatChecks(state);
    const lives = lifeChecks(state);
    const first: Settings = {
      model: MODELS[0],
      instruction: "",
      routing: parameters.mode === "active" ? "active" : "mention",
      safety: firstSafety(
        String(parameters.safety ?? "trusted"),
        Number(parameters.channels),
        (key, domain) => simulation.choose(key, domain),
      ),
    };
    state.safety = first.safety ?? {};
    const configure = ({ model, routing, safety = {} }: Settings): object =>
      configFile({
        model,
        routing,
        safety: Object.fromEntries(
          Object.entries(safety).map(([channel, mode]) => [chat.server.idOf(channel), mode]),
        ),
        discord: chatConfig(chat, directory),
        heartbeat,
        hasGate: parameters.gate === "on",
        hasAnchors: parameters.editing === "anchors",
        conduct,
      });
    const editor =
      parameters.settings === "edited" || parameters.safety === "changes"
        ? new SettingsEditor(state, { production: modules, directory, first, configure })
        : undefined;
    state.settings = editor?.settings;
    const users = new Users(state, calendar, (message) => editor?.before(message));
    const extra = await extraWork(String(parameters.extra ?? "none"), state, production, users);
    const gate = new SimulatedGate(state);
    const talk = new Talk(state, users, directory);
    const total = Number(parameters.messages);
    const planned = parameters.workflow === "none" && !extra.needsRun ? 0 : 1;
    let runs = 0;
    let faultFree = false;
    /** The message during whose request Core ends is on its way. */
    let closing = false;
    const lastWorkMs = Number(simulation.choose("time:last", LAST_WORK));
    /** Whether the case goes on until nothing is left in Redis, which takes a lease longer after a crash. */
    const goesOn = simulation.choose("rest:redis", ["no", "yes"]) === "yes";
    let probing = false;
    let ended: "no" | "ending" | "yes" = "no";
    let ending: Generation | undefined;

    // The model of this scenario answers in its own words.
    const agent = (prompt: string): string => `answer to ${prompt}`;
    const noReply = (): never => {
      throw new StepFailed("nobody has replied");
    };
    const run = workflowChecks(state, {
      name: RUN,
      results: [() => undefined, noReply].map((reply) => plan.outcome({ agent, reply }, "")),
      started: () => runs > 0,
    });
    const checks = [
      ...conductChecks(state),
      receptionChecks(state),
      moveChecks(state),
      requestChecks(state),
      modelChecks(state),
      cancelChecks(state),
      stepChecks(state),
      answerChecks(state),
      keepChecks(state),
      logChecks(state),
      contextChecks(state),
      ...extra.checks,
      promptChecks(state, talk),
      talkChecks(state, talk),
      gate,
      ...(parameters.workflow === "reply" && parameters.extra !== "runs"
        ? [replyChecks(state)]
        : []),
      lives,
      heartbeats,
      calendar,
      ...(editor ? [editor] : []),
      run,
    ];
    let owedAt = "";
    let owed: readonly string[] = [];
    /** What Core owes beside its requests. Several checks ask for it after the same event, and it takes long to find. */
    const owedNow = (): readonly string[] => {
      const alive = state.live?.generation.alive;
      const at = [simulation.executed, users.sent, faultFree, alive].join();
      if (at === owedAt) return owed;
      owed = [
        ...missingReplies(state),
        ...unrouted(state),
        ...extra.unfinished(),
        ...missingFiles(state, talk),
        ...leftovers(state),
        ...doubledAnswers(state),
      ];
      owedAt = at;
      return owed;
    };
    /** What Core has not finished, apart from the last messages of the case. */
    const unfinished = (counts = (_requestId: string): boolean => true): readonly string[] => {
      const waiting = state
        .rows()
        .filter((row) => row.state !== "terminal")
        .filter((row) => counts(row.requestId))
        .map((row) => {
          const inputs = state.requests.get(row.id)?.inputs.join(" ");
          return `${inputs || "a request without messages"} is ${row.state}`;
        });
      waiting.push(...owedNow());
      if (runs > 0 && !run.ended) waiting.push(`${RUN} has not ended`);
      return waiting;
    };
    const settling = settlingChecks(state, {
      unfinished: () => unfinished((requestId) => !isHeartbeat(requestId)),
      askedAt: () => users.askedAt,
    });

    const life = new CoreLife(state, {
      production: modules,
      prepare: (generation) => simulateSpawn(generation, sandbox(generation)),
      outages: redisOutages(parameters.redis === "outages", parameters.watchdog === "on"),
      isStoppedAnytime: parameters.stops === "anytime",
      onMoment(moment) {
        if (moment === "ready") users.welcome();
        users.hurry(`${state.core!.id} ${moment}`);
      },
      start: async (generation, onCreated) => {
        if (parameters.stored === "damaged") damage.strike(generation);
        return startSimulatedCore({
          generation,
          simulation,
          production,
          core: modules,
          workflow: workflowModules,
          directory,
          blobStore: await blobs.open(generation),
          redis,
          redisOutages: parameters.redis === "outages",
          chat,
          ...(parameters.gate === "on"
            ? { gate: gate.decide, onGateObeyed: gate.obeyed, onGateSuperseded: gate.superseded }
            : {}),
          settings: state.settings ?? configure(first),
          extend: async (context) =>
            extendCore(state, life, await extra.extendCore(context), context),
          model,
          workflowSource: planSource(plan, workflowLimitsOf(conduct)),
          fatal: (error) => life.fatal(generation, error),
          logs: createLogs(simulation, state.logs),
          keepLog: keepLogs(simulation, state.logs),
          onRecover: (work) => state.noteRecoveredSafety(generation, work),
          interrupted: state.interrupted,
          onDeaf(topic, mode) {
            // The relay ends the reader of an output that it gives up.
            if (topic.startsWith("out.req.")) return;
            // The resolver of workflow waits is its only such reader, and subscribes again by itself.
            if (topic === "evt.adapter" && mode === "tail") return;
            state.ended.push({ generation, topic, at: simulation.now });
          },
          onCreated,
        });
      },
    });
    const { process } = life;
    process.startAfter(0);
    blobs.onHang = (generation) => {
      state.hung.add(generation);
      generation.after("restart", HANG_MS, () => process.restart());
    };

    const inCore = (core: SimulatedCore, name: string, act: () => Promise<unknown>): void =>
      core.generation.task(name, async () => {
        await act().then(undefined, (error: unknown) => {
          if (error instanceof SimulationStopped) throw error;
          core.generation.note(`${name} failed: ${error instanceof Error ? error.message : ""}`);
        });
      });

    /** The database can refuse the start, or Core can end inside it. Its user then tries again. */
    let attempts = 0;
    const startRun = (delay: number): void => {
      attempts += 1;
      const what = `starts ${RUN}${attempts === 1 ? "" : ` (${attempts})`}`;
      users.act(what, delay, (core) => {
        // This user invokes Core directly. Entering a busy turn would reset its clock ahead of pending arrivals.
        const wait = core.generation.blockedUntil - simulation.now;
        if (wait > 0) return startRun(wait);
        if (state.workflowRun(RUN)) {
          runs += 1;
          return;
        }
        inCore(core, `start(${RUN})`, async () => {
          const records = invocationRecords(
            workflowModules,
            plan,
            Date.now(),
            workflowLimitsOf(conduct),
          );
          const { revision } = records;
          const { origin } = records.run;
          const asker = { sessionId: chat.withIds("channel-1"), userId: chat.server.idOf(USER) };
          const run = extra.prepareRun({
            ...records.run,
            runId: RUN,
            origin: parameters.workflow === "reply" ? { ...origin, ...asker } : origin,
          });
          if (core.workflows.createInvocation({ revision, run }).isErr()) return;
          runs += 1;
          await core.bus.publish(eventBus.lilacEventTypes.EvtWorkflowRunChanged, {
            runId: RUN,
            revisionId: revision.revisionId,
            state: "queued",
            ts: Date.now(),
          });
        });
        if (runs === 0) startRun(STARTS_AGAIN_MS);
      });
    };
    talk.begin();
    users.sendChosen(1);
    if (planned > 0) startRun(Number(simulation.choose(`gap:${RUN}`, GAPS)));

    const endCore = (core: SimulatedCore): void => {
      ended = "ending";
      ending = core.generation;
      if (parameters.shutdown === "kill") {
        process.restart();
        return;
      }
      life.terminate();
    };

    return {
      processes: [process],
      services: [
        life,
        calendar,
        redisFaults,
        { disturbAround: () => extra.disturb(process) },
        ...(editor ? [editor] : []),
      ],
      get submitted() {
        return users.done && talk.done && runs >= planned;
      },
      afterFaults() {
        faultFree = true;
        extra.afterFaults();
        heartbeats.expect();
      },
      check() {
        for (const check of checks) check.check();
        settling.check();
        const { live } = state;
        if (!faultFree || !live?.generation.alive) return;
        // A stop with work that takes longer than its limit only counts when nothing else can hold it up.
        const isCalm = lastWorkMs === 0 || simulation.now > state.troubledUntil + ENDS_WITHIN_MS;
        const isAtRest = unfinished().length === 0 && extra.awaited().length === 0;
        if (!closing && isCalm && isAtRest && talk.done && !talk.resume()) {
          // Another request is under way when Core ends, whatever became of the others.
          closing = true;
          model.streams.leastWorkMs = lastWorkMs;
          users.send(total + 1, { act: "mention", tools: 1 });
        }
        if (users.lastSentAt === undefined) return;
        const begun = state.readBy(state.messages.get(total + 1)!.name).length > 0;
        const isStuck = simulation.now - users.lastSentAt > STUCK_MS;
        if (ended === "no" && (begun || isStuck)) endCore(live);
        else if (ended === "ending" && live.generation !== ending) ended = "yes";
      },
      outstanding() {
        const waiting = [
          ...unfinished(),
          ...extra.awaited(),
          ...heartbeats.missing,
          ...lives.missing,
        ];
        const arriving = state.live ? chat.gateway.onTheWayTo(state.live.generation) : [];
        waiting.push(...arriving.map((id) => `${id} is on its way`));
        if (!users.done || (faultFree && users.sent < total + 1))
          waiting.push("a message is not sent");
        const last = state.messages.get(total + 2)?.name ?? "the last message";
        if (probing && isOwed(state, last)) waiting.push("the last message has no answer");
        if (runs < planned) waiting.push(`${RUN} has not begun`);
        if (faultFree && ended !== "yes") waiting.push("core still has to end once");
        if (!state.live?.generation.alive) waiting.push("core is not ready");
        return waiting.length > 0 || !probing || !goesOn ? waiting : leftInRedis(state);
      },
      probe() {
        probing = true;
        users.send(total + 2, { act: "mention", tools: 1 });
      },
      close() {
        state.close();
        extra.close();
        privateDirectories[Symbol.dispose]();
        giveDataDirectoryBack();
      },
    };
  },
};
