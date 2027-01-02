import { simulateSpawn } from "../../engine/globals";
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Scenario, World } from "../../engine/run-case";
import { HANG_MS, SimulatedBlobs } from "../../models/blob-store";
import { configFile, MODELS, takeDataDirectory } from "../../models/core-settings";
import { fileText } from "../../models/discord/cdn";
import { fileFor, instruction, SimulatedModel, type Wish } from "../../models/language-model";
import { ModelConduct, type Conduct } from "../../models/model-conduct";
import { createLogs } from "../../models/logs";
import { withNativeSurface } from "../../models/native-core";
import { AuthoritativeHistory } from "../../models/native-history";
import { startNativePipeline } from "../../models/native-pipeline";
import { hasUnreadOutput } from "../../models/native-output";
import { SimulatedRedis } from "../../models/redis";
import { redisOutages } from "../../models/redis-client";
import { RedisFaults } from "../../models/redis-faults";
import { watchDatabase } from "../../models/sqlite-rows";
import { SimulatedWebServer } from "../../models/web-server";
import {
  DATABASES,
  GUEST,
  loadNativeProduction,
  seedNativeDatabase,
  type NativeProduction,
} from "../../native-production";
import { loadCoreProduction, loadWorkflowProduction, type Production } from "../../production";
import { loadWorkflowSandbox } from "../../models/workflow-sandbox";
import { ViewChecks } from "../client/checks";
import { Closing } from "../client/closing";
import { MessageFate } from "../client/fate";
import { PageChecks } from "../client/pages";
import { Returning } from "../client/returning";
import { Scene } from "../client/scene";
import { Workload } from "../client/workload";
import { CoreLife } from "../core/life";
import { AgentAnswers } from "./answers";
import { nativeChecks } from "./checks";
import { extraOf } from "./extras";
import { HostClock } from "./host-clock";
import {
  parametersOf,
  RATES,
  SERVER_FAULTS,
  SIMPLEST,
  simplerThan,
  STEPS,
  TOOLS,
  WISHES,
} from "./parameters";
import { People } from "./people";
import { startersFor } from "./safety";
import { NativeState } from "./state";

const MINUTE_MS = 60_000;
/** A case without an end goes on with its last part after this time. */
const STUCK_MS = 5 * MINUTE_MS;
/** Longer than Core tries to hand over a run that it may drop. */
const SILENT_MS = 40 * MINUTE_MS;
const loaded = new Map<string, Promise<NativeProduction>>();
function nativeProduction(production: Production): Promise<NativeProduction> {
  const native = loaded.get(production.root) ?? loadNativeProduction(production);
  loaded.set(production.root, native);
  return native;
}

/** Only a message gives the runner something to do. */
const MORE = { prompt: 12, steer: 8, stop: 12, rewind: 4 };
/** What conversations must not share shows only when agents work in more than one. */
const BETWEEN_CONVERSATIONS = { open: 8 };

/**
 * The browser of `client` in front of the Core of `core`: users of the native surface, whose messages reach the real
 * request delivery, bus, journal and agent runner, and whose answers come from a simulated model.
 */
export const native: Scenario = {
  name: "native",
  share: 4,
  limits: { events: 300_000, eventsPerInstant: 10_000, virtualMs: 60 * MINUTE_MS },
  limitsFor: ({ lookups }) =>
    lookups === "fail"
      ? { ...native.limits, events: 900_000, virtualMs: 120 * MINUTE_MS }
      : undefined,
  recoveryMs: 15 * MINUTE_MS,
  rates: RATES,
  parameters: parametersOf,
  exhaustive: [{ ...SIMPLEST, actions: 1 }],
  simpler: simplerThan,
  async create({ simulation, production, parameters, directory }): Promise<World> {
    const surface = await nativeProduction(production);
    const core = await loadCoreProduction(production);
    const workflow = await loadWorkflowProduction(production);
    const conduct = parameters.conduct as Conduct;
    // Only the tools of Core follow the safety mode.
    const safety = parameters.extra === "tools" ? (parameters.safety ?? "trusted") : "trusted";
    const hasGuest = safety !== "trusted";
    const turns = [Number(parameters.turns), 2];
    const seed = await seedNativeDatabase(production, surface, turns, {
      hasGuest: hasGuest || parameters.extra === "secrets",
      ...(hasGuest ? { starters: startersFor(String(safety)) } : {}),
    });
    for (const [name, content] of seed.files) await writeFile(path.join(directory, name), content);
    const reader = new Database(path.join(directory, DATABASES.native), { readonly: true });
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
    const model = new SimulatedModel(simulation, false, new ModelConduct(simulation, conduct));
    const state = new NativeState(simulation, parameters, model, redis, history, directory);
    state.blobs = blobs;
    const extra = await extraOf(
      String(parameters.extra),
      state,
      production,
      {
        scene: () => scene,
        rewind: (session, target) => workload.rewind(session, target),
        actions: () => workload.actions,
      },
      () => life.process.restart(),
    );
    const answers = new AgentAnswers(state, model);
    const sandbox = await loadWorkflowSandbox(workflow.sandboxChild);
    const giveDataDirectoryBack = takeDataDirectory(core, directory);
    const config = withNativeSurface(
      core.config.parseCoreConfigV2ToUniversal(
        configFile({
          model: MODELS[0],
          routing: "mention",
          discord: {},
          heartbeat: undefined,
          hasGate: false,
          hasAnchors: parameters.editing === "anchors",
          conduct,
        }),
      ),
    );
    const life = new CoreLife(state, {
      production: core,
      prepare: (generation) => simulateSpawn(generation, sandbox(generation)),
      outages: redisOutages(parameters.redis === "outages", false),
      isStoppedAnytime: parameters.stops === "anytime",
      onMoment() {},
      start: async (generation, onCreated) =>
        startNativePipeline({
          generation,
          production,
          core,
          workflow,
          native: surface,
          directory,
          blobStore: await blobs.open(generation),
          redis,
          redisOutages: parameters.redis === "outages",
          web,
          config,
          model,
          fatal: (error) => life.fatal(generation, error),
          logs: createLogs(simulation, state.logs),
          onInterrupted: (cursor) => state.interrupted.add(cursor),
          onCreated,
          extend: extra.extendCore,
        }),
    });
    const { process } = life;
    blobs.onHang = (generation) => {
      state.hung.add(generation);
      generation.after("restart", HANG_MS, () => process.restart());
    };
    process.startAfter(0);

    const scene: Scene = new Scene(simulation, surface, history, answers, web, undefined);
    // The guest has access to the conversations that the case begins with, and to those that it begins itself.
    scene.isHidden = (user, id) =>
      user === GUEST && !seed.threads.includes(id) && history.thread(id).starterId !== GUEST;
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
      const text = texts.get(name) ?? instruction(name, toolsOf(name), wishesOf(name));
      texts.set(name, text);
      return text;
    };
    const toolsOf = (name: string): number =>
      Number(
        parameters.extra === "none"
          ? simulation.choose(`tools:${name}`, TOOLS)
          : simulation.choose(`steps:${name}`, STEPS),
      );
    const wishesOf = (name: string): readonly Wish[] => {
      const wish = simulation.choose(`wish:${name}`, WISHES);
      if (wish === "none") return [];
      if (wish === "with a file")
        writeFileSync(path.join(directory, fileFor(name)), fileText(fileFor(name)));
      return [wish as Wish];
    };
    const pages = new PageChecks(scene, people.profile, true);
    const workload: Workload = new Workload(scene, people.all, {
      actions: Number(parameters.actions),
      absence: false,
      drafts: pages.drafts,
      isCutOff: (generation) => people.profile.isCutOff(generation),
      reloads: undefined,
      textOf,
      more: hasGuest ? { ...MORE, ...BETWEEN_CONVERSATIONS } : MORE,
    });
    simulation.schedule({
      id: "the pages are open",
      at: 1_000,
      owner: undefined,
      run: () => workload.start(),
    });
    const fate = new MessageFate(
      simulation,
      history,
      scene.record,
      answers,
      undefined,
      (requestId) => hasUnreadOutput(redis, requestId),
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
    const checks = nativeChecks(state, answers, {
      extra,
      hasOutages: parameters.redis === "outages",
    });
    const stuckMs = parameters.lookups === "fail" ? SILENT_MS : STUCK_MS;
    let doneAt: number | undefined;

    return {
      processes: [process, ...people.all, people.cold],
      services: [life, redisFaults, new HostClock(simulation, parameters.clock === "jumps")],
      get submitted() {
        return workload.done;
      },
      afterFaults() {
        checks.afterFaults();
        closing.begin();
      },
      check() {
        const isChanged = history.observe();
        state.observe();
        if (isChanged) {
          fate.check();
        }
        fate.checkWaiting();
        checks.check();
        views.check();
        pages.check();
        returning.check();
        closing.advance();
        if (workload.done) doneAt ??= simulation.now;
      },
      outstanding() {
        const waiting = [...checks.unfinished(), ...closing.outstanding()];
        const isStuck = doneAt !== undefined && simulation.now - doneAt > stuckMs;
        return isStuck && !closing.active ? [] : waiting;
      },
      probe: () => closing.probe(),
      close() {
        people.close();
        extra.close();
        state.close();
        reader.close();
        giveDataDirectoryBack();
      },
    };
  },
};
