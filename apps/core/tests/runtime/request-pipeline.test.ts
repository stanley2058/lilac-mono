import { createMemoryBlobStore } from "@stanley2058/lilac-blob-storage";
import { createCoreRequestDelivery } from "@stanley2058/lilac-request-delivery";
import { SurfaceRuntimeRegistry } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import {
  createDiscordRelayPolicy,
  createDiscordSurfaceRuntimeDescriptor,
} from "@stanley2058/lilac-surface-discord/discord-runtime-descriptor";
import { SqliteTranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import { parseCoreConfigV2ToUniversal } from "@stanley2058/lilac-utils";
import { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import { Result } from "better-result";
import { afterEach, describe, expect, it, jest, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SurfaceAdapterStub } from "../../../../packages/surface-contracts/tests/helpers/surface-adapter-stub";
import {
  createCoreRuntimeCleanupSupervisor,
  type CoreRuntimeCleanupSupervisor,
} from "../../src/runtime/core-runtime-cleanup";
import { startRequestDeliveryMaintenance } from "../../src/runtime/request-delivery-maintenance";
import {
  createRequestPipeline,
  STOP_LEAVES_MS,
  type RequestPipeline,
} from "../../src/runtime/request-pipeline";
import {
  startRequestPipeline,
  type RequestPipelineParts,
} from "../../src/runtime/request-pipeline-start";
import { stopRequestPipeline } from "../../src/runtime/request-pipeline-stop";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

/** A part of the pipeline that only records which of its methods run. */
function part<T>(calls: string[], name: string, members: object = {}): T {
  return new Proxy(members, {
    get(target, key) {
      if (key in target) return Reflect.get(target, key);
      if (typeof key === "symbol" || key === "then") return undefined;
      return async () => {
        calls.push(`${name}.${key}`);
        return Result.ok(undefined);
      };
    },
  }) as T;
}

/** Records the given methods of a real object, and runs them. */
function recorded<T extends object>(
  calls: string[],
  name: string,
  target: T,
  keys: readonly string[],
): T {
  return new Proxy(target, {
    get(_target, key) {
      const member = Reflect.get(target, key, target);
      if (typeof member !== "function") return member;
      return (...args: readonly unknown[]) => {
        if (keys.includes(String(key))) calls.push(`${name}.${String(key)}`);
        return Reflect.apply(member, target, args);
      };
    },
  });
}

function discordSurface(calls: string[]): SurfaceRuntimeRegistry {
  class Adapter extends SurfaceAdapterStub {
    override async connect(): Promise<void> {
      calls.push("adapter.connect");
    }
  }
  return SurfaceRuntimeRegistry.create([
    createDiscordSurfaceRuntimeDescriptor({
      adapter: new Adapter(),
      getConfig: async () => parseCoreConfigV2ToUniversal({}),
      projectDisplayMessages: () => [],
      adapterIngress: {
        async start() {
          calls.push("adapterIngress.start");
          return { platform: "discord", stop: async () => undefined };
        },
      },
      createRelay: (guarded) => ({
        ...createDiscordRelayPolicy(guarded),
        lifecycle: {
          platform: "discord",
          async start() {
            calls.push("relay.start");
            return {
              platform: "discord",
              beginDrain: async () => undefined,
              stop: async () => undefined,
            };
          },
        },
      }),
    }),
  ]).unwrap();
}

/** Every part of the pipeline. What it does with its stores is real. */
async function everyPart(calls: string[], pipeline: RequestPipeline) {
  const directory = await mkdtemp(path.join(tmpdir(), "lilac-request-pipeline-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const blobStore = (await createMemoryBlobStore()).unwrap();
  const delivery = createCoreRequestDelivery({
    dbPath: path.join(directory, "request-delivery.db"),
    blobStore,
  });
  cleanups.push(() => delivery.store.close());
  const transcripts = new SqliteTranscriptStore(path.join(directory, "transcripts.db"));
  cleanups.push(() => transcripts.close());
  const workflows = new DurableWorkflowStore(path.join(directory, "workflow.db"));
  cleanups.push(() => workflows.close());
  let isStopping = false;
  const routerDone = Promise.withResolvers<Result<void, never>>();
  const step = (name: string) => async () => void calls.push(name);
  pipeline.jobs = part(calls, "jobs");

  const parts: RequestPipelineParts = {
    requestDelivery: {
      store: delivery.store,
      coordinator: recorded(calls, "requestDelivery", delivery.coordinator, [
        "maintain",
        "recoverPreparedPublications",
      ]),
    },
    publisher: part(calls, "publisher"),
    deadLetters: part(calls, "deadLetters"),
    blobStore,
    transcriptStore: recorded(calls, "transcripts", transcripts, ["applyRetention"]),
    workflowStore: workflows,
    journal: () => {
      calls.push("journal is read");
      return null;
    },
    maintenance: {
      stores: {
        blobStore: () => blobStore,
        transcriptStore: () => transcripts,
        workflowStore: () => workflows,
      },
    },
    logger: quiet,
    requestDeliveryLogger: quiet,
    subscriptionId: (name) => name,
    isStopping: () => isStopping,
    markUnhealthy: () => {},
    reportFatalError: (error) => {
      throw error;
    },
    prepareTools: async () => {
      calls.push("tools are prepared");
      return Result.ok(undefined);
    },
    createResources: () => part(calls, "resources"),
    createNative: async () =>
      part(calls, "native", {
        execution: part(calls, "native.execution"),
        startIngress: () => {
          calls.push("native.startIngress");
          return Result.ok(undefined);
        },
      }),
    composeSurfaces: () => {
      calls.push("surfaces are composed");
      return Result.ok(discordSurface(calls));
    },
    watchConfig: step("config is watched"),
    startSearch: async () => {
      calls.push("search is started");
      pipeline.summarizationRunner = part(calls, "summarizationRunner");
    },
    createRequestMessageCache: () => {
      calls.push("messageCache is created");
      return part(calls, "messageCache");
    },
    startWorkflowActions: async () => {
      calls.push("workflowActions are started");
      return part(calls, "workflowActions");
    },
    createWaits: () => part(calls, "waits"),
    createQuestions: () => Result.ok(part(calls, "questions")),
    createWorkflowProgress: () => part(calls, "workflowProgress"),
    createTriggers: () => part(calls, "triggers"),
    createLiveParents: () => part(calls, "liveParents"),
    createSubagentDispatcher: () => {
      calls.push("subagentDispatcher is created");
      return part(calls, "subagentDispatcher");
    },
    startRouter: async () => {
      calls.push("router is started");
      return part(calls, "router", {
        done: routerDone.promise,
        stop: async () => {
          isStopping = true;
          routerDone.resolve(Result.ok(undefined));
        },
      });
    },
    toolServer: { create: () => part(calls, "toolServer"), port: 0 },
    startAgentRunner: async () => {
      calls.push("agentRunner is started");
      return part(calls, "agentRunner");
    },
    createEngine: () => part(calls, "engine"),
    startHeartbeat: async () => {
      calls.push("heartbeat is started");
      return Result.ok(
        part(calls, "heartbeat", {
          stopOutcome: async () => ({ kind: "result", result: Result.ok(undefined) }),
        }),
      );
    },
    startThreadWorker: () => {
      calls.push("threadWorker is started");
      return part(calls, "threadWorker");
    },
  };
  return parts;
}

function recordingCleanup(labels: string[]): CoreRuntimeCleanupSupervisor {
  return {
    failures: [],
    panics: [],
    record: (label, cause) => {
      throw new Error(label, { cause });
    },
    allowUntil: () => undefined,
    async run(label, cleanup) {
      labels.push(label);
      await cleanup?.();
    },
    async runOutcome(label, cleanup) {
      labels.push(label);
      await cleanup?.();
    },
    finish: () => undefined,
  };
}

const STOP_DEADLINE_MS = 5_000;

function stop(
  pipeline: RequestPipeline,
  labels: string[],
  wasFullyStarted: boolean,
  endPublicationRetries = (): void => undefined,
) {
  return stopRequestPipeline({
    pipeline,
    pass: "full",
    wasFullyStarted,
    hardDeadlineAtMs: Date.now() + STOP_DEADLINE_MS,
    cleanup: recordingCleanup(labels),
    endPublicationRetries,
    releases: { "bus.close": async () => undefined },
    reportFatalError: (error) => {
      throw error;
    },
  });
}

const GRACEFUL = [
  "graceful.ingress.router.stop",
  "graceful.ingress.router.done",
  "graceful.ingress.workflowWaitResolver.stop",
  "graceful.ingress.workflowTriggerScheduler.stop",
  "graceful.ingress.workflowActions.stop",
  "graceful.ingress.workflowEngine.stop",
  "graceful.toolServer.stop",
  "graceful.workflowLiveParentBridge.stop",
  "graceful.requestDeliveryMaintenance.stop",
  "graceful.requestPublicationRetry.stop",
  "graceful.heartbeat.stop",
  "graceful.conversationThreadSummarizationWorker.stop",
  "graceful.conversationThreadWorker.stop",
  "graceful.agentRunner.beginDrain",
  "graceful.surface.discord.relay.beginDrain",
];
const EXECUTION = [
  "agentRunner.stop",
  "jobService.close",
  "native.output.stop",
  "questionService.stop",
  "workflowLiveParentBridge.stop",
  "conversationThreadSummarizationWorker.stop",
  "conversationThreadWorker.stop",
  "heartbeat.stop",
  "workflowTriggerScheduler.stop",
  "workflowWaitResolver.stop",
  "workflowEngine.stop",
  "workflowProgressProjector.stop",
  "discordSearchIndexer.stop",
];
const RELEASES = [
  "requestDeliveryMaintenance.stop",
  "requestPublicationRetry.stop",
  "redisHealthPing.close",
  "bus.close",
  "resourceService.close",
  "temporaryFiles.remove",
  "mcpOAuthCallback.stop",
  "mcpRegistry.shutdown",
  "requestMessageCache.stop",
  "agentRunJournal.close",
  "jobStore.close",
  "scheduleStore.close",
  "questionStore.close",
  "requestDeliveryStore.close",
  "durableWorkflowStore.close",
  "discoveryService.close",
  "transcriptStore.close",
  "discordSearchStore.close",
  "discordSurfaceStore.close",
  "conversationThreadStore.close",
  "nativeInstallation.close",
  "coreConfigWatcher.stop",
  "telemetry.flush",
];

describe("request pipeline", () => {
  it("starts every part in one order, and drains before it stops", async () => {
    const calls: string[] = [];
    const pipeline = createRequestPipeline();
    const parts = await everyPart(calls, pipeline);

    expect((await startRequestPipeline(pipeline, parts)).isOk()).toBe(true);
    expect(calls).toEqual([
      "requestDelivery.recoverPreparedPublications",
      "transcripts.applyRetention",
      "tools are prepared",
      "native.startOutput",
      "surfaces are composed",
      "resources.maintain",
      "config is watched",
      "search is started",
      "adapterIngress.start",
      "messageCache is created",
      "workflowActions are started",
      "waits.start",
      "questions.start",
      "adapter.connect",
      "questions.finishStartupRecovery",
      "workflowProgress.start",
      "triggers.start",
      "liveParents.start",
      "subagentDispatcher is created",
      "router is started",
      "toolServer.init",
      "toolServer.start",
      "relay.start",
      "journal is read",
      "agentRunner is started",
      "deadLetters.attach",
      "native.recoverOperator",
      "native.execution.recoverMutations",
      "jobs.startWakes",
      "liveParents.enableOrphanHandling",
      "engine.start",
      "heartbeat is started",
      "threadWorker is started",
      "native.execution.kick",
      "requestDelivery.maintain",
      "agentRunner.activate",
      "native.startIngress",
    ]);

    const labels: string[] = [];
    await stop(pipeline, labels, true);
    expect(labels).toEqual([
      "scheduleService.stop",
      "native.ingress.stop",
      ...GRACEFUL,
      ...EXECUTION,
      "surface.discord.relay.stop",
      "toolServer.stop",
      "conversationThreadMaterializer.stop",
      "router.stop",
      "router.done",
      "workflowActions.stop",
      "surface.discord.adapter.disconnect",
      "surface.discord.adapter-ingress.stop",
      ...RELEASES,
    ]);
    expect(pipeline.fullCleanupPending).toBe(false);
  });

  it("ends the retries of publications in time for a run that waits for one", async () => {
    const pipeline = createRequestPipeline();
    const parts = await everyPart([], pipeline);
    expect((await startRequestPipeline(pipeline, parts)).isOk()).toBe(true);
    const ended = Promise.withResolvers<void>();
    pipeline.agentRunner!.beginDrain = () => ended.promise;
    const labels: string[] = [];
    jest.useFakeTimers();
    try {
      const stopping = stop(pipeline, labels, true, () => ended.resolve());
      while (labels.at(-1) !== "graceful.agentRunner.beginDrain") await Promise.resolve();
      jest.advanceTimersByTime(STOP_DEADLINE_MS - STOP_LEAVES_MS.producers - 1);
      await stopping;
    } finally {
      jest.useRealTimers();
    }
    expect(labels).toContain("bus.close");
  });

  it("starts although a request of the previous process cannot be published", async () => {
    const calls: string[] = [];
    const pipeline = createRequestPipeline();
    const parts = await everyPart(calls, pipeline);
    const { coordinator } = parts.requestDelivery;
    const summary = { published: 0, alreadyPublished: 0, ambiguous: 1, terminalized: 0 };
    spyOn(coordinator, "recoverPreparedPublications").mockResolvedValue(
      Result.ok({ ...summary, failures: [new Error("one bad record")] }),
    );
    expect((await startRequestPipeline(pipeline, parts)).isOk()).toBe(true);
    expect(calls).toContain("agentRunner.activate");
    expect(pipeline.publicationRetry).not.toBeNull();
    await stop(pipeline, [], true);
  });

  it("stops what has started when a part fails, without a drain", async () => {
    const calls: string[] = [];
    const pipeline = createRequestPipeline();
    const parts = await everyPart(calls, pipeline);
    const failure = new Error("no router");
    const started = startRequestPipeline(pipeline, {
      ...parts,
      startRouter: () => Promise.reject(failure),
    });
    await expect(started).rejects.toBe(failure);

    const labels: string[] = [];
    const ended = Promise.withResolvers<void>();
    await stop(pipeline, labels, false, ended.resolve);
    await ended.promise;
    expect(labels).toEqual([
      "scheduleService.stop",
      "native.ingress.stop",
      "graceful.ingress.router.stop",
      "graceful.ingress.router.done",
      ...EXECUTION,
      "toolServer.stop",
      "conversationThreadMaterializer.stop",
      "router.stop",
      "router.done",
      "workflowActions.stop",
      "surface.discord.adapter.disconnect",
      "surface.discord.adapter-ingress.stop",
      ...RELEASES,
    ]);
  });
});

describe("a stop of the request pipeline", () => {
  const failOnFatal = (error: Error) => {
    throw error;
  };

  it("closes the databases when nothing else ends in time", async () => {
    const pipeline = createRequestPipeline();
    const parts = await everyPart([], pipeline);
    expect((await startRequestPipeline(pipeline, parts)).isOk()).toBe(true);
    const never = new Promise<never>(() => {});
    const hanging = new Proxy({}, { get: () => () => never }) as never;
    for (const name of ["agentRunner", "engine", "jobs", "questions", "router", "waits"] as const)
      pipeline[name] = hanging;
    pipeline.relays.set("discord", {
      platform: "discord",
      beginDrain: () => never,
      stop: () => never,
    });
    const cleanup = createCoreRuntimeCleanupSupervisor(null);
    const closed: string[] = [];

    await stopRequestPipeline({
      pipeline,
      pass: "full",
      wasFullyStarted: true,
      // Each phase is over at once.
      hardDeadlineAtMs: Date.now(),
      cleanup,
      endPublicationRetries: () => undefined,
      releases: {
        "bus.close": () => never,
        "transcriptStore.close": async () => void closed.push("transcripts"),
        "requestDeliveryStore.close": async () => void closed.push("requests"),
      },
      reportFatalError: failOnFatal,
    });

    expect(closed).toEqual(["requests", "transcripts"]);
    expect(cleanup.failures.map(({ label }) => label)).toContain("agentRunner.stop");
    expect(cleanup.failures.map(({ label }) => label)).toContain("bus.close");
    expect(pipeline.fullCleanupPending).toBe(false);
  });

  it("tells the jobs to end before it waits for anything else", async () => {
    const calls: string[] = [];
    const pipeline = createRequestPipeline();
    pipeline.jobs = part(calls, "jobs");
    pipeline.schedules = part(calls, "schedules");

    await stop(pipeline, [], false);

    expect(calls).toEqual(["jobs.close", "schedules.stop", "jobs.close"]);
  });

  it("ends a start that is under way, with the part that it was starting", async () => {
    const calls: string[] = [];
    const pipeline = createRequestPipeline();
    const parts = await everyPart(calls, pipeline);
    const starting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let isStopping = false;
    const started = startRequestPipeline(pipeline, {
      ...parts,
      isStopping: () => isStopping,
      startRouter: async (surfaces) => {
        starting.resolve();
        await release.promise;
        return parts.startRouter!(surfaces);
      },
    });
    await starting.promise;

    isStopping = true;
    const labels: string[] = [];
    const stops = [stop(pipeline, labels, false), stop(pipeline, labels, false)];
    release.resolve();
    await Promise.all(stops);

    expect((await started).isErr()).toBe(true);
    expect(calls).toContain("router is started");
    expect(calls).not.toContain("toolServer.start");
    expect(pipeline.router).toBeNull();
    expect(labels.filter((label) => label === "router.stop")).toHaveLength(1);
  });

  it("gives the router of an interrupted start the time that other pipelines drain in", async () => {
    const pipeline = createRequestPipeline();
    const hardDeadlineAtMs = Date.now() + STOP_DEADLINE_MS;
    let allowedUntil = 0;
    let routerLeavesMs = 0;
    pipeline.router = part([], "router", {
      stop: async () => void (routerLeavesMs = hardDeadlineAtMs - allowedUntil),
    });

    await stopRequestPipeline({
      pipeline,
      pass: "full",
      wasFullyStarted: false,
      hardDeadlineAtMs,
      cleanup: { ...recordingCleanup([]), allowUntil: (at) => void (allowedUntil = at) },
      endPublicationRetries: () => undefined,
      releases: { "bus.close": async () => undefined },
      reportFatalError: failOnFatal,
    });

    expect(routerLeavesMs).toBe(STOP_LEAVES_MS.drain);
  });

  it("tells the adapters how much time is left for them", async () => {
    const pipeline = createRequestPipeline();
    const parts = await everyPart([], pipeline);
    expect((await startRequestPipeline(pipeline, parts)).isOk()).toBe(true);
    const adapter = new SurfaceAdapterStub();
    const disconnect = spyOn(adapter, "disconnect");
    pipeline.connectedAdapters.set("discord", adapter);
    jest.useFakeTimers();
    try {
      pipeline.workflowActions = { stop: async () => void jest.setSystemTime(Date.now() + 1_000) };
      await stop(pipeline, [], false);
    } finally {
      jest.useRealTimers();
    }

    const leftMs = STOP_DEADLINE_MS - 1_000 - STOP_LEAVES_MS.connections;
    expect(disconnect).toHaveBeenCalledWith({ deadlineMs: leftMs });
  });
});

describe("request delivery maintenance", () => {
  it("keeps expired records for some minutes after a start and after a pause", async () => {
    jest.useFakeTimers();
    try {
      const kept: Array<boolean | undefined> = [];
      const maintenance = startRequestDeliveryMaintenance({
        pipeline: { native: null, resources: null, liveParents: null },
        stores: { blobStore: () => null, transcriptStore: () => null, workflowStore: () => null },
        requestDelivery: {
          async maintain(options) {
            kept.push(options?.keepExpired);
            return Result.ok({
              inputObjectsDeleted: 0,
              outputObjectsDeleted: 0,
              tombstonesDeleted: 0,
              receiptsDeleted: 0,
              failures: [],
            });
          },
        },
        recoverUnheldRuns: async () => undefined,
        logger: quiet,
        reportFatalError: (error) => {
          throw error;
        },
      });
      const pass = async () => {
        const passes = kept.length;
        jest.advanceTimersByTime(60_000);
        while (kept.length === passes) await Promise.resolve();
        // The next pass is due only once this one has ended.
        for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
      };
      for (let minute = 0; minute < 6; minute += 1) await pass();
      expect(kept).toEqual([true, true, true, true, false, false]);

      kept.length = 0;
      jest.setSystemTime(Date.now() + 8 * 24 * 60 * 60_000);
      for (let minute = 0; minute < 6; minute += 1) await pass();
      expect(kept).toEqual([true, true, true, true, true, false]);
      await maintenance.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it("skips a pass while the last one runs, and waits for it when it stops", async () => {
    let tick!: () => void;
    const interval = spyOn(globalThis, "setInterval").mockImplementation(((due: () => void) => {
      tick = due;
      return setTimeout(() => {}, 0);
    }) as unknown as typeof setInterval);
    cleanups.push(() => interval.mockRestore());
    const passes: Array<PromiseWithResolvers<void>> = [];
    const started = Promise.withResolvers<void>();
    const maintenance = startRequestDeliveryMaintenance({
      recoverUnheldRuns: async () => undefined,
      pipeline: { native: null, resources: null, liveParents: null },
      stores: { blobStore: () => null, transcriptStore: () => null, workflowStore: () => null },
      requestDelivery: {
        async maintain() {
          const pass = Promise.withResolvers<void>();
          passes.push(pass);
          started.resolve();
          await pass.promise;
          return Result.ok({
            inputObjectsDeleted: 0,
            outputObjectsDeleted: 0,
            tombstonesDeleted: 0,
            receiptsDeleted: 0,
            failures: [],
          });
        },
      },
      logger: quiet,
      reportFatalError: (error) => {
        throw error;
      },
    });
    expect(interval).toHaveBeenCalledWith(expect.any(Function), 60_000);

    tick();
    tick();
    await started.promise;
    tick();
    expect(passes).toHaveLength(1);

    let isStopped = false;
    const stopped = maintenance.stop().then(() => {
      isStopped = true;
    });
    await Promise.resolve();
    expect(isStopped).toBe(false);
    passes[0]!.resolve();
    await stopped;
  });
});
