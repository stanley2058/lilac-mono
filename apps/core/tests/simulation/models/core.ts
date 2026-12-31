import path from "node:path";
import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import type { CoreConfig } from "@stanley2058/lilac-utils";
import type { LilacBus } from "@stanley2058/lilac-event-bus";
import type { SurfaceAdapter } from "@stanley2058/lilac-surface-contracts/adapter";
import type { SurfaceRuntimeRegistry } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import type { Logger } from "@stanley2058/simple-module-logger";
import type { RequestPipelineParts } from "../../../src/runtime/request-pipeline-start";
import type { Generation, Simulation } from "../engine/simulation";
import type { CoreProduction, Production, WorkflowProduction } from "../production";
import { openCoreBase, RUNNER_SUBSCRIPTION, type SimulatedCore } from "./core-base";
import { createChatAdapter, type SimulatedChat } from "./chat";
import type { ExtendCore } from "./core-extension";
import { CoreSettings } from "./core-settings";
import type { SimulatedModel } from "./language-model";
import type { SimulatedRedis } from "./redis";
import { compareStreamIds, parseStreamId } from "./redis-streams";

export type { SimulatedCore } from "./core-base";
/** How long a stopping Core waits for its runs and its last writes to the chat. */
export { GRACEFUL_DRAIN_DEADLINE_MS as DRAIN_MS } from "../../../src/runtime/request-pipeline";

type Gate = NonNullable<
  Parameters<CoreProduction["router"]["startDiscordRequestRouter"]>[0]["routerGate"]
>;
export type GateInput = Parameters<Gate>[0];

export const REQUEST_DB = "request-delivery.db";
export const WORKFLOW_DB = "workflow.db";
export const TRANSCRIPT_DB = "transcripts.db";

const ENDS: ReadonlySet<string> = new Set(["resolved", "failed", "cancelled"]);

type LifecycleEvent = {
  readonly type: string;
  readonly data: { readonly state?: string };
  readonly headers?: { readonly request_id?: string };
};
type LifecycleHandler = (event: LifecycleEvent, context: { readonly cursor: string }) => unknown;

function reportLateStarts(
  bus: LilacBus,
  { lilacEventTypes }: Production["eventBus"],
  onLateStart: (requestId: string) => void,
): LilacBus {
  const endedAt = new Map<string, string>();
  const note = ({ type, data, headers }: LifecycleEvent, cursor: string): void => {
    const requestId = headers?.request_id;
    if (type !== lilacEventTypes.EvtRequestLifecycleChanged || !requestId) return;
    if (ENDS.has(data.state ?? "")) endedAt.set(requestId, cursor);
    const end = endedAt.get(requestId);
    if (data.state !== "running" || end === undefined) return;
    if (compareStreamIds(parseStreamId(cursor), parseStreamId(end)) < 0) onLateStart(requestId);
  };
  const subscribeTopic = (
    topic: string,
    options: object,
    handle: LifecycleHandler,
    ...rest: unknown[]
  ): unknown => {
    const hear: LifecycleHandler = (event, context) => {
      note(event, context.cursor);
      return handle(event, context);
    };
    return Reflect.apply(bus.subscribeTopic, bus, [topic, options, hear, ...rest]);
  };
  return { ...bus, subscribeTopic: subscribeTopic as LilacBus["subscribeTopic"] };
}

/**
 * One life of Core: its Discord router, request delivery, agent runner, journal, output relay and workflows over
 * their real SQLite files. The chat platform, the model, its tool and Redis are services of the simulation.
 *
 * `request-pipeline-start.ts` and `request-pipeline-stop.ts` of production start and stop it. An optional part of
 * the pipeline that is not simulated is left out of `parts`. To add one, name it there, and give what it leaves
 * open to `releases`.
 */
export async function startSimulatedCore(input: {
  readonly generation: Generation;
  readonly simulation: Simulation;
  readonly production: Production;
  readonly core: CoreProduction;
  readonly workflow: WorkflowProduction;
  readonly directory: string;
  readonly blobStore: BlobStore;
  readonly redis: SimulatedRedis;
  readonly redisOutages: boolean;
  readonly chat: SimulatedChat;
  /** What its configuration file says, or the file itself if somebody edits it. */
  readonly settings: object | CoreSettings;
  readonly model: SimulatedModel;
  readonly workflowSource: string;
  readonly fatal: (error: Error) => void;
  readonly logs: (generation: Generation) => Logger;
  readonly onDeaf: (topic: string, mode: string, reader?: string) => void;
  /** Core exists and is about to start. From now on it can be stopped. */
  readonly onCreated?: (core: SimulatedCore) => void;
  /** Core could not start, and is about to stop what has started. */
  readonly onFailedStart: () => void;
  /** The entries that Redis no longer delivers, because each attempt outlived its lease or its Core. */
  readonly interrupted: Set<string>;
  /** The router hears that a request runs after it has heard of its end. */
  readonly onLateStart: (requestId: string) => void;
  /** The router has published a message again, and Redis did not say in time that another request has it. */
  readonly onUnclearRepeat: (deliveryId: string) => void;
  readonly extend?: ExtendCore;
  /** Decides for the small model that production asks which messages are for the bot. */
  readonly gate?: (
    generation: Generation,
    input: GateInput,
    isStopping: () => boolean,
  ) => ReturnType<Gate>;
}): Promise<SimulatedCore> {
  const { generation, production, core, workflow, directory, blobStore, fatal, model } = input;
  const { eventBus, Result } = production;
  const { delivery } = core;
  const logger = input.logs(generation);
  const base = openCoreBase({
    generation,
    production,
    core,
    workflow,
    directory,
    databases: { requests: REQUEST_DB, transcripts: TRANSCRIPT_DB, workflows: WORKFLOW_DB },
    blobStore,
    redis: input.redis,
    redisOutages: input.redisOutages,
    logger,
    fatal,
    named: (text) => input.chat.named(text),
    onDeaf: input.onDeaf,
    onDeadLetter({ reason, source }) {
      if (reason.kind !== "attempts-exhausted") return;
      if (reason.finalFailure.kind === "lease-expired") input.interrupted.add(source.cursor);
      if (source.topic === "evt.adapter") input.chat.givenUp.add(source.cursor);
    },
  });
  const { pipeline, coordinator, transcripts, workflows, publisher, publications, bus } = base;

  const settings = input.settings instanceof CoreSettings ? input.settings : undefined;
  const config = settings
    ? await settings.reload()
    : core.config.parseCoreConfigV2ToUniversal(input.settings);
  const getConfig = (): Promise<CoreConfig> => settings?.read() ?? Promise.resolve(config);
  const fixed = settings ? {} : { config };
  const { adapter, searchStore, startIndexer } = createChatAdapter({
    generation,
    chat: input.chat,
    core,
    config,
    getConfig,
    directory,
    fatal,
  });
  const eventSource = core.guard.createDescriptorBoundSurfaceEventSource("discord", adapter);
  const own = { bus, store: workflows };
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
      fixedConfig: fixed.config,
      adapter,
      coordinator,
      requests: base.store,
      directory,
      logger,
      fatal,
      closing: base.closing,
      isFullyStarted: base.isFullyStarted,
      isRouterHealthy: base.isRouterHealthy,
    })) ?? {};
  const decision = (message: string, context?: Record<string, unknown>): void => {
    if (message !== "router.route.decision") return;
    const { messageId = "a batch", decision: chosen, reason } = context ?? {};
    generation.note(`routes ${input.chat.named(String(messageId))}: ${chosen}, ${reason}`);
  };
  const routerLogger = { ...logger, info: decision, debug: decision } as unknown as Logger;
  const chatSurface = core.discord.createDiscordSurfaceRuntimeDescriptor({
    adapter,
    questionAnswers: adapter,
    getConfig,
    projectDisplayMessages: () => generation.unsupported("the control of threads"),
    adapterIngress: {
      async start() {
        const ingress = await core.ingress.bridgeAdapterToBus({
          eventSource,
          platform: "discord",
          bus,
          transcriptStore: transcripts,
        });
        return { platform: "discord", stop: () => ingress.stop() };
      },
    },
    createRelay(guarded) {
      const policy = core.discord.createDiscordRelayPolicy(guarded);
      const start = () =>
        core.relay.bridgeBusToAdapter({
          adapter: guarded,
          blobStore,
          bus,
          platform: "discord",
          policy,
          subscriptionId: "relay",
          transcriptStore: transcripts,
          reportFatalError: fatal,
        });
      return { ...policy, lifecycle: { platform: "discord", start } };
    },
  });
  const guardedAdapter = (surfaces: SurfaceRuntimeRegistry): SurfaceAdapter =>
    surfaces.adapterResolver().resolve("discord")!.adapter;

  const parts: RequestPipelineParts = {
    ...base.parts,
    createResources: () =>
      new core.resources.CoreResourceService({
        store: transcripts,
        blobStore,
        originAdapters: new core.resources.ResourceOriginAdapterRegistry([
          core.resourceOrigin.createDiscordResourceOriginAdapter(adapter),
        ]),
        fetch: (url, { signal }) => input.chat.cdn.fetch(generation, url, signal ?? undefined),
        logger,
      }),
    composeSurfaces: () =>
      Result.ok(core.surfaces.SurfaceRuntimeRegistry.create([chatSurface]).unwrap()),
    async startSearch() {
      pipeline.searchIndexer = await startIndexer();
    },
    createTriggers: () =>
      new workflow.triggers.WorkflowTriggerScheduler({
        ...own,
        reportFatalPanic: fatal,
        progressCards: pipeline.workflowProgress ?? undefined,
      }),
    startRouter: async (surfaces) =>
      core.router.adaptDiscordRequestRouterStartOutcomeToHost(
        await core.router.startDiscordRequestRouter({
          adapter: guardedAdapter(surfaces),
          bus: reportLateStarts(bus, eventBus, input.onLateStart),
          blobStore,
          ...fixed,
          transcriptStore: transcripts,
          messageCache: searchStore,
          relayOutputs: adapter,
          subscriptionId: "router",
          resourceRegistry: pipeline.resources!,
          ...(input.gate
            ? { routerGate: (batch: GateInput) => input.gate!(generation, batch, base.isStopping) }
            : {}),
          shouldSuppressAdapterEvent: async ({ evt }) =>
            core.suppression.shouldSuppressRouterForWorkflowReply({ store: workflows, event: evt }),
          requestDelivery: {
            async prepareAndPublish(request) {
              publications.set(request.requestDeliveryId, input.chat.named(request.requestId));
              const published = await coordinator.prepareAndPublish(request, publisher);
              const { status, record } = published.unwrapOr(null) ?? {};
              if (status === "ambiguous" && record!.requestId !== request.requestId)
                input.onUnclearRepeat(request.requestDeliveryId);
              return published
                .map(({ status }) =>
                  status === "already-published" ? ("already-handled" as const) : undefined,
                )
                .mapError(
                  (cause) =>
                    new core.publish.DiscordRequestDeliveryFailed({
                      cause,
                      message: cause.message,
                    }),
                );
            },
          },
          logger: routerLogger,
        }),
        (router) => core.order.stop.retainResidualRouter(pipeline, router),
        () => {},
      ),
    startAgentRunner({ surfaces, journal: recovered }) {
      const tools = model.toolSet(
        generation,
        fileSender({ core, bus, blobStore, coordinator, directory, Result }),
      );
      return core.runner.startBusAgentRunner({
        bus,
        blobStore,
        requestDelivery: coordinator,
        resubmitMissedInput: async (missed) =>
          (await pipeline.router?.resubmitMissedInput(missed)) ?? "deferred",
        ...(recovered ? { agentRunJournal: recovered } : {}),
        transcriptStore: transcripts,
        durableWorkflowStore: workflows,
        workflowLiveParentBridge: pipeline.liveParents!,
        ...(pipeline.jobs ? { jobs: pipeline.jobs } : {}),
        ...(pipeline.questions ? { questions: pipeline.questions } : {}),
        subscriptionId: RUNNER_SUBSCRIPTION,
        startPaused: true,
        ...fixed,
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
    createEngine: () =>
      new workflow.engine.WorkflowEngine({
        ...own,
        dataDir: directory,
        blobStore,
        subscriptionId: "engine",
        loadSnapshot: async (revision) =>
          (await extension.loadSnapshot?.(revision)) ?? input.workflowSource,
        reportFatalError: fatal,
        async validateAgentSelection({ profile, model: override, reasoning, options }) {
          const cfg = await getConfig();
          const resolved = core.runner.resolveAgentRunModel({
            cfg,
            runProfile: profile,
            ...(override ? { requestModelOverride: override } : {}),
            ...(reasoning ? { reasoningOverride: reasoning } : {}),
            ...(options ? { providerOptionsOverride: options } : {}),
          });
          return {
            model: resolved.head.spec,
            reasoning: resolved.head.reasoning ?? null,
            request: core.config.toDurableResolvedModelPlan(resolved, cfg.agent.reasoningDisplay),
          };
        },
        async resolveAgentFallbacks({ profile, model: override, reasoning }) {
          const cfg = await getConfig();
          return core.runner
            .resolveAgentRunModelFallbacks({
              cfg,
              runProfile: profile,
              ...(override ? { requestModelOverride: override } : {}),
              ...(reasoning ? { reasoningOverride: reasoning } : {}),
            })
            .map((fallback) =>
              core.config.toDurableResolvedModelRequest(fallback, cfg.agent.reasoningDisplay),
            );
        },
      }),
    ...extension.parts,
  };
  return base.start({
    parts,
    releases: { ...base.releases, ...extension.releases },
    ...(extension.prepare ? { prepare: () => extension.prepare!() } : {}),
    ...(input.onCreated ? { onCreated: input.onCreated } : {}),
    onFailed: input.onFailedStart,
  });
}

/** Sends a file as the tool `attachment.add_files` does, which an agent calls over the tool server. */
function fileSender(input: {
  readonly core: CoreProduction;
  readonly bus: LilacBus;
  readonly blobStore: BlobStore;
  readonly coordinator: ReturnType<
    CoreProduction["delivery"]["createCoreRequestDelivery"]
  >["coordinator"];
  readonly directory: string;
  readonly Result: Production["Result"];
}): (file: string, context: unknown) => Promise<void> {
  const { core, bus, blobStore, coordinator, directory, Result } = input;
  const tool = new core.attachment.Attachment({
    bus,
    blobStore,
    outputLifecycle: {
      registerOutputHandle({ requestDeliveryId, handle, mimeType, filename }) {
        const registered = coordinator.registerOutputHandle({
          requestDeliveryId: requestDeliveryId!,
          handle,
          metadata: { mimeType, ...(filename ? { filename } : {}) },
        });
        return registered.isErr() ? Result.err(registered.error as never) : Result.ok(undefined);
      },
    },
  });
  return async (file, context) => {
    const sent = await tool.call(
      "attachment.add_files",
      { paths: [path.join(directory, file)] },
      // A restricted session can send only files of its own directory, which is not simulated.
      { context: { ...(context as object), cwd: directory, safetyMode: "trusted" } as never },
    );
    if (sent.isErr()) throw new Error(sent.error.message);
  };
}
