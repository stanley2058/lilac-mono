import { Database } from "bun:sqlite";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Scenario, World } from "../../engine/run-case";
import { HANG_MS, SimulatedBlobs } from "../../models/blob-store";
import { configFile, MODELS, takeDataDirectory } from "../../models/core-settings";
import { instruction, SimulatedModel, type Wish } from "../../models/language-model";
import { ModelConduct, type Conduct } from "../../models/model-conduct";
import { createLogs } from "../../models/logs";
import { withNativeSurface } from "../../models/native-core";
import { AuthoritativeHistory } from "../../models/native-history";
import { startNativePipeline } from "../../models/native-pipeline";
import { SimulatedRedis } from "../../models/redis";
import { redisOutages } from "../../models/redis-client";
import { RedisFaults } from "../../models/redis-faults";
import { SimulatedWebServer } from "../../models/web-server";
import {
  DATABASES,
  loadNativeProduction,
  seedNativeDatabase,
  type NativeProduction,
} from "../../native-production";
import { loadCoreProduction, loadWorkflowProduction, type Production } from "../../production";
import { ViewChecks } from "../client/checks";
import { Closing } from "../client/closing";
import { Deletions } from "../client/deletions";
import { MessageFate } from "../client/fate";
import { PageChecks } from "../client/pages";
import { Returning } from "../client/returning";
import { Scene } from "../client/scene";
import { Workload } from "../client/workload";
import { isFailedTextReset, isLostDelivery } from "../core/known-faults";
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
import { NativeState } from "./state";

const MINUTE_MS = 60_000;
/** A case without an end goes on with its last part after this time. */
const STUCK_MS = 5 * MINUTE_MS;
const loaded = new Map<string, Promise<NativeProduction>>();
function nativeProduction(production: Production): Promise<NativeProduction> {
  const native = loaded.get(production.root) ?? loadNativeProduction(production);
  loaded.set(production.root, native);
  return native;
}

/** Only a message gives the runner something to do. */
const MORE = { prompt: 12, steer: 8, stop: 12, rewind: 4 };

/**
 * The browser of `client` in front of the Core of `core`: users of the native surface, whose messages reach the real
 * request delivery, bus, journal and agent runner, and whose answers come from a simulated model.
 */
export const native: Scenario = {
  name: "native",
  share: 4,
  limits: { events: 300_000, eventsPerInstant: 10_000, virtualMs: 60 * MINUTE_MS },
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
    const seed = await seedNativeDatabase(production, surface, [Number(parameters.turns), 2]);
    for (const [name, content] of seed.files) await writeFile(path.join(directory, name), content);
    const reader = new Database(path.join(directory, DATABASES.native), { readonly: true });
    const history = new AuthoritativeHistory(reader, [...seed.threads]);
    history.observe();
    const web = new SimulatedWebServer(simulation);
    const redis = new SimulatedRedis(simulation);
    const redisFaults = new RedisFaults(
      simulation,
      redis,
      SERVER_FAULTS[String(parameters.server)]!,
    );
    const blobs = SimulatedBlobs.inMemory(simulation);
    const model = new SimulatedModel(simulation, false, new ModelConduct(simulation, conduct));
    const state = new NativeState(simulation, model, redis, history, directory);
    const extra = await extraOf(
      String(parameters.extra),
      state,
      production,
      {
        scene: () => scene,
        rewind: (session, target) => workload.rewind(session, target),
      },
      () => life.process.restart(),
    );
    const answers = new AgentAnswers(state, model);
    const giveDataDirectoryBack = takeDataDirectory(core, directory);
    const config = withNativeSurface(
      core.config.parseCoreConfigV2ToUniversal(
        configFile({
          model: MODELS[0],
          routing: "mention",
          discord: {},
          heartbeat: undefined,
          hasGate: false,
          hasAnchors: false,
          conduct,
        }),
      ),
    );
    const life = new CoreLife(state, {
      production: core,
      prepare() {},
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
          onDeaf(topic, mode) {
            if (topic === "cmd.request" && mode === "work") state.deaf.add(generation);
          },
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
    const people = new People(scene, simulation, { threadId: seed.threads[0]!, caches: true });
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
    const wishesOf = (name: string): readonly Wish[] =>
      simulation.choose(`wish:${name}`, WISHES) === "none" ? [] : ["at length"];
    const pages = new PageChecks(scene, people.profile, true);
    const workload: Workload = new Workload(scene, people.all, {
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
    const fate = new MessageFate(
      simulation,
      history,
      scene.record,
      answers,
      (deliveryId) => !state.requests.has(deliveryId),
      undefined,
    );
    const views = new ViewChecks(scene);
    const deletions = new Deletions(scene);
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
      deletions,
      address: (name, threadId) => people.address(name, threadId),
    });
    const checks = nativeChecks(state, answers, {
      extra,
      hasOutages: parameters.redis === "outages",
      restart: () => process.restart(),
    });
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
          deletions.observe();
        }
        checks.check();
        views.check();
        pages.check();
        returning.check();
        closing.advance();
        if (workload.done) doneAt ??= simulation.now;
      },
      outstanding() {
        const waiting = [...checks.unfinished(), ...closing.outstanding()];
        const isStuck = doneAt !== undefined && simulation.now - doneAt > STUCK_MS;
        return isStuck && !closing.active ? [] : waiting;
      },
      probe: () => closing.probe(),
      takeRejection(error) {
        if (!isFailedTextReset(error) && !isLostDelivery(state, error)) return false;
        const generation = state.core;
        if (generation?.alive)
          generation.task("rejection", async () => life.fatal(generation, error));
        return true;
      },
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
