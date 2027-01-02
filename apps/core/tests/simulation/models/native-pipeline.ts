import path from "node:path";
import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import type { LilacBus } from "@stanley2058/lilac-event-bus";
import type {
  NativeRuntime,
  NativeRuntimeOptions,
} from "@stanley2058/lilac-surface-native/runtime";
import type { CoreConfig } from "@stanley2058/lilac-utils";
import type { Logger } from "@stanley2058/simple-module-logger";
import { Database } from "bun:sqlite";
import type { RequestPipelineParts } from "../../../src/runtime/request-pipeline-start";
import type { Generation } from "../engine/simulation";
import { DATABASES, OWNER, type NativeProduction } from "../native-production";
import type { CoreProduction, Production, WorkflowProduction } from "../production";
import { agentSelection } from "./agent-selection";
import { openAuthority, type Authority } from "./core-authority";
import { openCoreBase, RUNNER_SUBSCRIPTION, type SimulatedCore } from "./core-base";
import type { CoreExtension, ExtendCore } from "./core-extension";
import { fileSender } from "./file-sender";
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
export function named(bus: LilacBus, requestType: string, names: Map<string, string>): LilacBus {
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
  /** Redis no longer delivers this entry, because each attempt outlived its lease or its Core. */
  readonly onInterrupted: (cursor: string) => void;
  readonly onCreated?: (core: SimulatedCore) => void;
  readonly extend?: ExtendCore;
};

type RunnerInput = Parameters<CoreProduction["runner"]["startBusAgentRunner"]>[0];

/**
 * The native surface of one life of Core as create-core-runtime.ts puts it together, for a Core with this surface
 * alone and for one that also has Discord.
 */
export async function openNativePart(
  input: Pick<
    NativePipelineInput,
    | "generation"
    | "production"
    | "core"
    | "native"
    | "directory"
    | "blobStore"
    | "web"
    | "config"
    | "fatal"
  > &
    Pick<
      Parameters<ExtendCore>[0],
      "pipeline" | "bus" | "transcripts" | "workflows" | "requests" | "closing" | "logger"
    > & {
      readonly authority: Authority;
      /** Where the agent works. */
      readonly workspace: () => string;
      /** As the pages get them, if not as they are. */
      readonly schedules?: () => CoreExtension["schedules"];
    },
) {
  const { generation, production, core, native, directory, blobStore, config, fatal } = input;
  const { pipeline, bus, transcripts, workflows, logger } = input;
  const { Result } = production;
  const database = new Database(path.join(directory, DATABASES.native));
  const close = input.closing(database);
  const store = new native.nativeStore.NativeStore(database);
  store.initialize().unwrap();
  const authority = input.authority(generation, store, database);
  const customCommands = new native.commands.CustomCommandManager(directory);
  (await customCommands.init()).unwrap();
  return {
    close,
    async create(): Promise<NativeRuntime> {
      const schedules = input.schedules?.() ?? pipeline.schedules;
      const created = await native.runtime.createNativeRuntime({
        ...absentParts(Result),
        ...(pipeline.jobs ? { jobs: pipeline.jobs } : {}),
        ...(schedules ? { schedules } : {}),
        installation: { database, store, ...authority },
        bus,
        blobs: blobStore,
        transcript: transcripts,
        resourceAccess: pipeline.resources!,
        getConfig: () => config,
        resolveRunModel: core.runner.resolveAgentRunModelResult,
        dataDir: directory,
        workspaceRoot: input.workspace(),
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
        deliveryState: deliveryStateIn({ store: input.requests }, Result),
        reportFatalError: fatal,
        // Only subagents have no title of their own here.
        generateTitle: () => Promise.resolve(Result.ok({ title: "Work", needsRefinement: false })),
        warn: (message, error) => logger.warn(message, { error: error.message }),
      });
      input.web.host(generation);
      return created.unwrap();
    },
    /** What the agent runner gets of it. */
    runner(): Partial<RunnerInput> {
      const surface = pipeline.native!;
      return {
        customCommands,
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
      };
    },
  };
}

/**
 * One life of Core whose only surface is the native one: its web server, request delivery, agent runner and journal
 * over their real SQLite files. The browser, the model with its tools, and Redis are services of the simulation.
 */
export async function startNativePipeline(input: NativePipelineInput): Promise<SimulatedCore> {
  const { generation, production, core, workflow, directory, blobStore } = input;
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
    onDeadLetter({ reason, source }) {
      if (reason.kind === "attempts-exhausted" && reason.finalFailure.kind === "lease-expired")
        input.onInterrupted(source.cursor);
    },
  });
  const { pipeline, coordinator, transcripts, workflows } = base;
  const bus = named(base.bus, eventBus.lilacEventTypes.CmdRequestMessage, base.publications);
  const part = await openNativePart({
    ...input,
    pipeline,
    bus,
    transcripts,
    workflows,
    requests: base.store,
    closing: base.closing,
    authority: openAuthority(production, OWNER),
    workspace: () => workspace,
    schedules: () => extension.schedules,
    logger,
  });
  // Core reads its file when it starts. Plugins read it later, and would otherwise find that of an earlier case.
  if (input.extend) await core.config.getCoreConfig({ forceReload: true });
  const extension =
    (await input.extend?.({
      generation,
      production: core,
      pipeline,
      bus,
      publications: base.publications,
      redis: base.redis,
      workflows,
      transcripts,
      blobStore,
      config,
      fixedConfig: config,
      adapter: undefined,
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
  const workspace = extension.workspace ?? directory;

  const parts: RequestPipelineParts = {
    ...base.parts,
    maintenance: { ...base.parts.maintenance, ...extension.maintenance },
    createResources: () =>
      new core.resources.CoreResourceService({
        store: transcripts,
        blobStore,
        originAdapters: new core.resources.ResourceOriginAdapterRegistry([]),
        logger,
      }),
    createNative: part.create,
    composeSurfaces: () =>
      Result.ok(
        core.surfaces.SurfaceRuntimeRegistry.create([pipeline.native!.descriptor]).unwrap(),
      ),
    createTriggers: () =>
      new workflow.triggers.WorkflowTriggerScheduler({
        ...own,
        reportFatalPanic: fatal,
        progressCards: pipeline.workflowProgress ?? undefined,
      }),
    startAgentRunner({ surfaces, journal }) {
      const surface = pipeline.native!;
      const tools = model.toolSet(
        generation,
        fileSender({
          core,
          bus,
          blobStore,
          coordinator,
          directory,
          Result,
          nativeOutput: surface.attachmentOutput,
        }),
      );
      return core.runner.startBusAgentRunner({
        bus,
        blobStore,
        requestDelivery: coordinator,
        answers: base.store.answers,
        ...part.runner(),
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
        resourceAccess: pipeline.resources!,
        pluginManager: model.pluginManager(tools, Result),
        cwd: workspace,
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
    createEngine: () =>
      new workflow.engine.WorkflowEngine({
        ...own,
        bus: base.engineBus,
        dataDir: directory,
        blobStore,
        subscriptionId: "engine",
        recordDisruption: (sessionId, key, text) =>
          base.store.answers.recordDisruption(sessionId, key, text),
        loadSnapshot: async (revision) =>
          (await extension.loadSnapshot?.(revision)) ??
          generation.unsupported("a workflow of no extra"),
        reportFatalError: fatal,
        ...agentSelection(core, () => Promise.resolve(config)),
      }),
    ...extension.parts,
  };
  return base.start({
    parts,
    releases: {
      ...base.releases,
      "nativeInstallation.close": part.close,
      ...extension.releases,
    },
    ...(extension.prepare ? { prepare: () => extension.prepare!() } : {}),
    ...(input.onCreated ? { onCreated: input.onCreated } : {}),
  });
}
