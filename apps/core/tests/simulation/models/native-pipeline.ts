import path from "node:path";
import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import type { LilacBus } from "@stanley2058/lilac-event-bus";
import type { NativeRuntimeOptions } from "@stanley2058/lilac-surface-native/runtime";
import type { CoreConfig } from "@stanley2058/lilac-utils";
import type { Logger } from "@stanley2058/simple-module-logger";
import { Database } from "bun:sqlite";
import type { RequestPipelineParts } from "../../../src/runtime/request-pipeline-start";
import type { Generation } from "../engine/simulation";
import { DATABASES, OWNER, type NativeProduction } from "../native-production";
import type { CoreProduction, Production, WorkflowProduction } from "../production";
import { openAuthority } from "./core-authority";
import { openCoreBase, RUNNER_SUBSCRIPTION, type SimulatedCore } from "./core-base";
import type { ExtendCore } from "./core-extension";
import type { SimulatedModel } from "./language-model";
import { absentParts } from "./native-core";
import type { SimulatedRedis } from "./redis";
import type { SimulatedWebServer } from "./web-server";

export const NATIVE_REQUEST_DB = "request-delivery.db";
const REQUEST_NAME = /\bask-\w+/u;

type DeliveryState = NonNullable<NativeRuntimeOptions["deliveryState"]>;

/** What create-core-runtime.ts tells the native surface of a request. */
function deliveryStateIn(
  { store }: Pick<ReturnType<typeof openCoreBase>, "store">,
  Result: Production["Result"],
): DeliveryState {
  return (id) =>
    store
      .state(id)
      .map((record) => {
        if (record.state !== "terminal") return "owned" as const;
        const { kind } = record.outcome;
        if (kind === "completed" || kind === "cancelled" || kind === "abandoned") return kind;
        return "failed" as const;
      })
      .tryRecover((error) =>
        error._tag === "RequestDeliveryNotFound"
          ? Result.ok("missing" as const)
          : Result.err(error),
      );
}

/** Tells the trace which message a request is about. The IDs of requests are random. */
function named(bus: LilacBus, requestType: string, names: Map<string, string>): LilacBus {
  const publish = (type: string, data: unknown, options: unknown): unknown => {
    if (type === requestType) {
      const { requestDeliveryId, messages } = data as {
        requestDeliveryId: string;
        messages: readonly { readonly content: unknown }[];
      };
      const text = JSON.stringify(messages.at(-1)?.content);
      names.set(requestDeliveryId, REQUEST_NAME.exec(text)?.[0] ?? "a request");
    }
    return Reflect.apply(bus.publish, bus, [type, data, options]);
  };
  return { ...bus, publish: publish as LilacBus["publish"] };
}

export type NativePipelineInput = {
  readonly generation: Generation;
  readonly production: Production;
  readonly core: CoreProduction;
  readonly workflow: WorkflowProduction;
  readonly native: NativeProduction;
  readonly directory: string;
  readonly blobStore: BlobStore;
  readonly redis: SimulatedRedis;
  readonly redisOutages: boolean;
  readonly web: SimulatedWebServer;
  readonly config: CoreConfig;
  readonly model: SimulatedModel;
  readonly fatal: (error: Error) => void;
  readonly logs: (generation: Generation) => Logger;
  readonly onDeaf: (topic: string, mode: string, reader?: string) => void;
  /** Redis no longer delivers this entry, because each attempt outlived its lease or its Core. */
  readonly onInterrupted: (cursor: string) => void;
  readonly onCreated?: (core: SimulatedCore) => void;
  readonly extend?: ExtendCore;
};

/**
 * One life of Core whose only surface is the native one: its web server, request delivery, agent runner and journal
 * over their real SQLite files. The browser, the model with its tools, and Redis are services of the simulation.
 */
export async function startNativePipeline(input: NativePipelineInput): Promise<SimulatedCore> {
  const { generation, production, core, workflow, native, directory, blobStore } = input;
  const { config, fatal, model } = input;
  const { Result, eventBus } = production;
  const logger = input.logs(generation);
  const base = openCoreBase({
    generation,
    production,
    core,
    workflow,
    directory,
    databases: { requests: NATIVE_REQUEST_DB, ...DATABASES },
    blobStore,
    redis: input.redis,
    redisOutages: input.redisOutages,
    logger,
    fatal,
    named: (text) => text,
    onDeaf: input.onDeaf,
    onDeadLetter({ reason, source }) {
      if (reason.kind === "attempts-exhausted" && reason.finalFailure.kind === "lease-expired")
        input.onInterrupted(source.cursor);
    },
  });
  const { pipeline, coordinator, transcripts, workflows } = base;
  const bus = named(base.bus, eventBus.lilacEventTypes.CmdRequestMessage, base.publications);
  const database = new Database(path.join(directory, DATABASES.native));
  const closeInstallation = base.closing(database);
  const store = new native.nativeStore.NativeStore(database);
  store.initialize().unwrap();
  const authority = openAuthority(production, OWNER)(generation, store, database);
  const customCommands = new native.commands.CustomCommandManager(directory);
  (await customCommands.init()).unwrap();
  const extension =
    (await input.extend?.({
      generation,
      production: core,
      pipeline,
      bus,
      redis: base.redis,
      workflows,
      transcripts,
      blobStore,
      config,
      fixedConfig: config,
      get adapter() {
        return generation.unsupported("a Core without Discord");
      },
      coordinator,
      requests: base.store,
      directory,
      logger,
      fatal,
      closing: base.closing,
      isFullyStarted: base.isFullyStarted,
      isRouterHealthy: base.isRouterHealthy,
    })) ?? {};
  const own = { bus, store: workflows };

  const parts: RequestPipelineParts = {
    ...base.parts,
    createResources: () =>
      new core.resources.CoreResourceService({
        store: transcripts,
        blobStore,
        originAdapters: new core.resources.ResourceOriginAdapterRegistry([]),
        logger,
      }),
    async createNative() {
      const created = await native.runtime.createNativeRuntime({
        ...absentParts(Result),
        ...(pipeline.jobs ? { jobs: pipeline.jobs } : {}),
        installation: { database, store, ...authority },
        bus,
        blobs: blobStore,
        transcript: transcripts,
        resourceAccess: pipeline.resources!,
        getConfig: () => config,
        resolveRunModel: core.runner.resolveAgentRunModelResult,
        dataDir: directory,
        workspaceRoot: directory,
        denyPaths: [],
        subscriptionPrefix: "core",
        customCommands,
        adapters: {
          registeredPlatforms: () =>
            pipeline.surfaces?.adapterResolver().registeredPlatforms() ?? [],
          resolve: (platform) => pipeline.surfaces?.adapterResolver().resolve(platform) ?? null,
        },
        conversationThreads: () => undefined,
        runner: () => pipeline.agentRunner ?? undefined,
        workflows,
        deliveryState: deliveryStateIn(base, Result),
        reportFatalError: fatal,
        warn: (message, error) => logger.warn(message, { error: error.message }),
      });
      input.web.host(generation);
      return created.unwrap();
    },
    composeSurfaces: () =>
      Result.ok(
        core.surfaces.SurfaceRuntimeRegistry.create([pipeline.native!.descriptor]).unwrap(),
      ),
    createTriggers: () =>
      new workflow.triggers.WorkflowTriggerScheduler({ ...own, reportFatalPanic: fatal }),
    startAgentRunner({ surfaces, journal }) {
      const surface = pipeline.native!;
      const sendFile = (): never => generation.unsupported("a file from a tool");
      const tools = model.toolSet(generation, sendFile);
      return core.runner.startBusAgentRunner({
        bus,
        blobStore,
        requestDelivery: coordinator,
        nativeExecution: surface.execution.runnerLifecycle,
        createNativeOutput: surface.createOutput,
        nativeResourceAccess: surface.scopedResources,
        nativeConversationThreads: surface.scopedThreads,
        onRequestSettled() {
          surface.flushSurfaceSends().match({
            ok: () => undefined,
            err: ({ message }) => logger.warn("Native deferred sends delayed", { error: message }),
          });
        },
        resubmitMissedInput: async () => "deferred",
        ...(journal ? { agentRunJournal: journal } : {}),
        transcriptStore: transcripts,
        durableWorkflowStore: workflows,
        workflowLiveParentBridge: pipeline.liveParents!,
        ...(pipeline.jobs ? { jobs: pipeline.jobs } : {}),
        ...(pipeline.questions ? { questions: pipeline.questions } : {}),
        subscriptionId: RUNNER_SUBSCRIPTION,
        startPaused: true,
        config,
        customCommands,
        resourceAccess: pipeline.resources!,
        pluginManager: model.pluginManager(tools, Result),
        cwd: directory,
        surfaceProtocolResolver: surfaces.protocolResolver(),
        issueControlCapability: ({ authenticatedOrigin = null }) => ({
          capability: "simulated",
          principal: null,
          authenticatedOrigin,
        }),
        issueHeartbeatCapability: () => "simulated",
        createAgent: model.createAgent(generation, core.agent.AiSdkPiAgent),
        reportFatalPanic: fatal,
        ...extension.equip?.(tools),
      });
    },
    // No request of a case starts a workflow.
    createEngine: () =>
      new workflow.engine.WorkflowEngine({
        ...own,
        dataDir: directory,
        blobStore,
        subscriptionId: "engine",
        loadSnapshot: () => generation.unsupported("a workflow"),
        reportFatalError: fatal,
        validateAgentSelection: () => generation.unsupported("a workflow"),
        resolveAgentFallbacks: () => generation.unsupported("a workflow"),
      }),
    ...extension.parts,
  };
  return base.start({
    parts,
    releases: {
      ...base.releases,
      "nativeInstallation.close": closeInstallation,
      ...extension.releases,
    },
    ...(extension.prepare ? { prepare: () => extension.prepare!() } : {}),
    ...(input.onCreated ? { onCreated: input.onCreated } : {}),
  });
}
