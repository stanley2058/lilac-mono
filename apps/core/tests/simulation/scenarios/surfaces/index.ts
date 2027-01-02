import { Database } from "bun:sqlite";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { simulateSpawn } from "../../engine/globals";
import type { Domain } from "../../engine/decisions";
import type { Scenario, World } from "../../engine/run-case";
import { HANG_MS, SimulatedBlobs } from "../../models/blob-store";
import { chatConfig, SimulatedChat, USER } from "../../models/chat";
import { startSimulatedCore } from "../../models/core";
import { createCoreSchedules } from "../../models/core-schedules";
import { linkedAuthority } from "../../models/core-authority";
import type { CoreExtension, ExtendCore } from "../../models/core-extension";
import { configFile, MODELS, takeDataDirectory } from "../../models/core-settings";
import { IdentityProvider } from "../../models/identity-provider";
import { joinNative } from "../../models/joined-core";
import { instruction, SimulatedModel } from "../../models/language-model";
import { createLogs, keepLogs } from "../../models/logs";
import { withNativeSurface } from "../../models/native-core";
import { AuthoritativeHistory } from "../../models/native-history";
import { hasUnreadOutput } from "../../models/native-output";
import { SimulatedRedis } from "../../models/redis";
import { redisOutages } from "../../models/redis-client";
import { RedisFaults } from "../../models/redis-faults";
import { watchDatabase } from "../../models/sqlite-rows";
import { loadToolProduction } from "../../models/tools/production";
import { startCoreTools } from "../../models/tools/toolset";
import { createWorkspace } from "../../models/tools/workspace";
import { SimulatedWebServer } from "../../models/web-server";
import { loadWorkflowSandbox } from "../../models/workflow-sandbox";
import {
  DATABASES,
  GUEST,
  loadNativeProduction,
  OWNER,
  seedNativeDatabase,
  type NativeProduction,
} from "../../native-production";
import { loadCoreProduction, loadWorkflowProduction, type Production } from "../../production";
import { loadSignInProduction, type SignInProduction } from "../../sign-in-production";
import { ViewChecks } from "../client/checks";
import { Closing } from "../client/closing";
import { MessageFate } from "../client/fate";
import { PageChecks } from "../client/pages";
import { Returning } from "../client/returning";
import { Scene } from "../client/scene";
import { Sharing } from "../client/sharing";
import { Workload } from "../client/workload";
import { Calendar } from "../core/calendar";
import { extendCore } from "../core/extensions";
import { CoreLife } from "../core/life";
import { Talk } from "../core/talk";
import { Users } from "../core/users";
import { AgentAnswers } from "../native/answers";
import { nativeChecks } from "../native/checks";
import { NONE } from "../native/extras";
import { People } from "../native/people";
import { Accounts, SECOND } from "./accounts";
import { SurfacesAgent } from "./agent";
import { chatChecks } from "./chat-checks";
import { parametersOf, RATES, SERVER_FAULTS, SIMPLEST, simplerThan } from "./parameters";
import { RelayChecks } from "./relay-checks";
import { Relays } from "./relays";
import { ScheduleChecks } from "./schedule-checks";
import { ChatState, Traffic, WebState } from "./traffic";

const MINUTE_MS = 60_000;
/** A case without an end goes on with its last part after this time. */
const STUCK_MS = 5 * MINUTE_MS;
const TOOLS: Domain = [1, 2, 0];
/** Only a message gives the runner something to do. */
const MORE = { prompt: 12, steer: 8, stop: 8, rewind: 2 };

type Loaded = { readonly native: NativeProduction; readonly signIn: SignInProduction };
const loaded = new Map<string, Promise<Loaded>>();
async function load(production: Production): Promise<Loaded> {
  const [native, signIn] = await Promise.all([
    loadNativeProduction(production),
    loadSignInProduction(production.root),
  ]);
  return { native, signIn };
}
function webProduction(production: Production): Promise<Loaded> {
  const known = loaded.get(production.root) ?? load(production);
  loaded.set(production.root, known);
  return known;
}

function withParts(extension: CoreExtension, { parts, releases }: CoreExtension): CoreExtension {
  return {
    ...extension,
    parts: { ...extension.parts, ...parts },
    releases: { ...extension.releases, ...releases },
  };
}

/**
 * Discord and the native surface in one Core, as most installations have them. People write on both, and the agent of
 * one surface reaches the conversations of the other as far as the accounts of its user allow it.
 */
export const surfaces: Scenario = {
  name: "surfaces",
  share: 2,
  limits: { events: 400_000, eventsPerInstant: 10_000, virtualMs: 60 * MINUTE_MS },
  recoveryMs: 15 * MINUTE_MS,
  rates: RATES,
  parameters: parametersOf,
  exhaustive: [SIMPLEST],
  simpler: simplerThan,
  async create({ simulation, production, parameters, directory }): Promise<World> {
    const { native, signIn } = await webProduction(production);
    const core = await loadCoreProduction(production);
    const workflow = await loadWorkflowProduction(production);
    const tools = await loadToolProduction(production);
    const hasGuest = Number(parameters.people) > 1;
    const seed = await seedNativeDatabase(production, native, [Number(parameters.turns), 2], {
      hasGuest,
    });
    for (const [name, content] of seed.files) await writeFile(path.join(directory, name), content);
    const databaseFile = path.join(directory, DATABASES.native);
    const reader = new Database(databaseFile, { readonly: true });
    const history = new AuthoritativeHistory(reader, [...seed.threads]);
    history.observe();
    watchDatabase(simulation, reader);
    const web = new SimulatedWebServer(simulation);
    const redis = new SimulatedRedis(simulation);
    const redisFaults = new RedisFaults(
      simulation,
      redis,
      SERVER_FAULTS[String(parameters.server)]!,
    );
    const blobs = SimulatedBlobs.inMemory(simulation);
    const chat = new SimulatedChat(simulation, {
      channels: Number(parameters.channels),
      direct: parameters.mode === "direct",
      outages: parameters.chat === "outages",
      output: "default",
      users: [USER, GUEST, SECOND],
    });
    const provider = new IdentityProvider(
      simulation,
      (process) => web.isUnplugged(process),
      parameters.provider === "steady",
    );
    const accounts = new Accounts(simulation, chat, provider, {
      links: String(parameters.links),
      hasGuest,
    });
    accounts.begin();
    const model = new SimulatedModel(simulation, false, undefined, (names) =>
      names.forEach((name) => chatState.unanswered.add(name)),
    );
    const traffic = new Traffic(simulation, directory);
    const chatState = new ChatState(
      traffic,
      simulation,
      parameters,
      chat,
      traffic.modelFor("discord", model),
      redis,
      directory,
    );
    const webState = new WebState(
      traffic,
      chatState,
      simulation,
      parameters,
      traffic.modelFor("native", model),
      redis,
      history,
      directory,
    );
    chatState.blobs = blobs;
    webState.blobs = blobs;
    const relays = new Relays(chatState);
    const agent = new SurfacesAgent(chatState, webState, relays);
    model.extension = agent;
    const answers = new AgentAnswers(webState, model);
    const workspace = createWorkspace(directory);
    const sandbox = await loadWorkflowSandbox(workflow.sandboxChild);
    const giveDataDirectoryBack = takeDataDirectory(core, directory);
    const calendar = new Calendar(chatState, () => true);
    const users = new Users(chatState, calendar);

    const extend: ExtendCore = async (context) => {
      withNativeSurface(context.config);
      // Core reads its file when it starts. Plugins read it later, and would otherwise find that of an earlier case.
      await context.production.config.getCoreConfig({ forceReload: true });
      const equipped = await startCoreTools(context, {
        production: tools,
        workspace,
        editing: "patch",
        runs: agent.steps.runs,
        listen() {},
        hasSchedules: true,
      });
      const joined: CoreExtension = await joinNative(context, equipped, {
        production,
        native,
        web,
        config: context.config,
        authority: linkedAuthority(production, signIn, provider, OWNER),
      });
      const planned = withParts(joined, createCoreSchedules(context));
      return extendCore(chatState, life, planned, context);
    };
    const life = new CoreLife(chatState, {
      production: core,
      prepare: (generation) => simulateSpawn(generation, sandbox(generation)),
      outages: redisOutages(parameters.redis === "outages", false),
      isStoppedAnytime: parameters.stops === "anytime",
      onMoment(moment) {
        if (moment === "ready") users.welcome();
      },
      start: async (generation, onCreated) =>
        startSimulatedCore({
          generation,
          simulation,
          production,
          core,
          workflow,
          directory,
          blobStore: await blobs.open(generation),
          redis,
          redisOutages: parameters.redis === "outages",
          chat,
          settings: configFile({
            model: MODELS[0],
            routing: parameters.mode === "active" ? "active" : "mention",
            discord: chatConfig(chat, directory),
            heartbeat:
              parameters.heartbeat === "often" || parameters.heartbeat === "yearly"
                ? parameters.heartbeat
                : undefined,
            hasGate: false,
            hasAnchors: false,
          }),
          extend,
          model,
          workflowSource: "",
          fatal: (error) => life.fatal(generation, error),
          logs: createLogs(simulation, chatState.logs),
          keepLog: keepLogs(simulation, chatState.logs),
          onRecover: (work) => chatState.noteRecoveredSafety(generation, work),
          interrupted: chatState.interrupted,
          onDeaf(topic, mode) {
            if (topic.startsWith("out.req.") || (topic === "evt.adapter" && mode === "tail"))
              return;
            chatState.ended.push({ generation, topic, at: simulation.now });
          },
          onCreated,
        }),
    });
    const { process } = life;
    blobs.onHang = (generation) => {
      chatState.hung.add(generation);
      generation.after("restart", HANG_MS, () => process.restart());
    };
    process.startAfter(0);

    const scene: Scene = new Scene(simulation, native, history, answers, web, undefined);
    if (hasGuest) scene.sharing = new Sharing(scene, GUEST, databaseFile);
    const { sharing } = scene;
    const people = new People(scene, simulation, {
      threadId: seed.threads[0]!,
      caches: true,
      hasGuest,
    });
    simulation.schedule({
      id: "the users come",
      at: 50,
      owner: undefined,
      run() {
        for (const person of people.all) person.startAfter(0);
      },
    });
    const texts = new Map<string, string>();
    const textOf = (name: string): string => {
      const text =
        texts.get(name) ?? instruction(name, Number(simulation.choose(`tools:${name}`, TOOLS)));
      texts.set(name, text);
      return text;
    };
    const pages = new PageChecks(scene, people.profile, true);
    const workload = new Workload(scene, people.all, {
      actions: Number(parameters.actions),
      absence: false,
      drafts: pages.drafts,
      isCutOff: (generation) => people.profile.isCutOff(generation),
      reloads: undefined,
      textOf,
      more: MORE,
    });
    simulation.schedule({
      id: "the pages are open",
      at: 1_000,
      owner: undefined,
      run: () => workload.start(),
    });
    users.sendChosen(1);
    const fate = new MessageFate(simulation, history, scene.record, answers, sharing, (requestId) =>
      hasUnreadOutput(redis, requestId),
    );
    const views = new ViewChecks(scene);
    const returning = new Returning(
      scene,
      () => web.isServing && process.generation!.pausedUntil <= simulation.now,
    );
    const closing = new Closing(scene, {
      core: process,
      people: people.all,
      cold: people.cold,
      workload,
      ledger: answers,
      isAnswer: (answer, text) => answer.includes(text),
      fate,
      pages,
      address: (name, threadId) => people.address(name, threadId),
    });
    const onWeb = nativeChecks(webState, answers, {
      extra: NONE,
      hasOutages: parameters.redis === "outages",
      isWatched: true,
    });
    const across = new RelayChecks(chatState, webState, agent, relays, accounts, scene);
    const plans = new ScheduleChecks(chatState, agent, accounts);
    const inChat = chatChecks(chatState, users, calendar, new Talk(chatState, users, directory));
    let doneAt: number | undefined;
    const total = Number(parameters.messages);

    return {
      processes: [process, ...people.all, people.cold],
      services: [life, redisFaults, calendar],
      get submitted() {
        return workload.done && users.done;
      },
      afterFaults() {
        provider.recover();
        onWeb.afterFaults();
        inChat.afterFaults();
        closing.begin();
      },
      check() {
        const isChanged = history.observe();
        webState.observe();
        if (isChanged) {
          sharing?.observe();
          fate.check();
          across.lookAtHistory();
        }
        fate.checkWaiting();
        across.check();
        plans.check();
        inChat.check();
        onWeb.check();
        views.check();
        pages.check();
        returning.check();
        sharing?.check();
        closing.advance();
        if (workload.done && users.done) doneAt ??= simulation.now;
      },
      outstanding() {
        const waiting = [...onWeb.unfinished(), ...inChat.unfinished(), ...closing.outstanding()];
        const isStuck = doneAt !== undefined && simulation.now - doneAt > STUCK_MS;
        return isStuck && !closing.active ? [] : waiting;
      },
      probe() {
        closing.probe();
        users.send(total + 1, { act: "mention", tools: 0 });
      },
      close() {
        plans.close();
        people.close();
        sharing?.close();
        webState.close();
        chatState.close();
        traffic.close();
        reader.close();
        giveDataDirectoryBack();
      },
    };
  },
};
