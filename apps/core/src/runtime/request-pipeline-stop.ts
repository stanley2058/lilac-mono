import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import type { Panic } from "better-result";
import type { CoreRuntimeCleanupSupervisor } from "./core-runtime-cleanup";
import { STOP_LEAVES_MS, type RequestPipeline } from "./request-pipeline";
import {
  retainCoreResidualDiscordRequestRouter,
  settleCoreResidualDiscordRequestRouterDone,
  stopCoreResidualDiscordRequestRouter,
} from "./residual-discord-router";
import {
  disconnectSurfaceAdapters,
  stopIngressAndDrainSurfaces,
  stopSurfaceAdapterIngress,
  stopSurfaceOutputs,
  stopSurfaceRequestIngress,
} from "./surface-runtime-lifecycle";

export type CoreRuntimeStopPass = "none" | "full" | "residual-router";

const PUBLICATION_RETRY_STOP_DEADLINE_MS = 1_000;
/** How much of the time of the producers Core still sends events again. The rest is for what their failure leaves to do. */
const PUBLICATION_RETRY_SHARE = 0.75;

export function selectCoreRuntimeStopPass(params: {
  readonly fullCleanupPending: boolean;
  readonly hasResidualRouter: boolean;
}): CoreRuntimeStopPass {
  if (params.fullCleanupPending) return "full";
  if (params.hasResidualRouter) return "residual-router";
  return "none";
}

export async function stopConversationThreadWorkers(input: {
  readonly runCleanup: CoreRuntimeCleanupSupervisor["run"];
  readonly labelPrefix: "" | "graceful.";
  readonly periodicWorker: { stop(): Promise<void> } | null;
  readonly summarizationWorker: { stop(): Promise<void> } | null;
}): Promise<void> {
  // The periodic worker waits for its summarization, which can take minutes unless its worker ends.
  await input.runCleanup(
    `${input.labelPrefix}conversationThreadSummarizationWorker.stop`,
    async () => input.summarizationWorker?.stop(),
  );
  await input.runCleanup(`${input.labelPrefix}conversationThreadWorker.stop`, async () =>
    input.periodicWorker?.stop(),
  );
}

/** Released in this order once nothing of the pipeline runs and the blob store is closed. */
const SERVICES = [
  "temporaryFiles.remove",
  "mcpOAuthCallback.stop",
  "mcpRegistry.shutdown",
] as const;
const STORES = [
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
] as const;

type Release = () => Promise<void>;

/** How to release what the pipeline used but does not own. Leave out what this process does not have. */
export type RequestPipelineReleases = {
  readonly "redisHealthPing.close"?: Release;
  readonly "bus.close": Release;
} & { readonly [label in (typeof SERVICES)[number] | (typeof STORES)[number]]?: Release };

type StopInput = {
  readonly pipeline: RequestPipeline;
  readonly pass: Exclude<CoreRuntimeStopPass, "none">;
  /** Only a pipeline that started completely has runs and output to drain. */
  readonly wasFullyStarted: boolean;
  readonly hardDeadlineAtMs: number;
  readonly cleanup: CoreRuntimeCleanupSupervisor;
  /** Gives up the blob store of this process, so that no later start or maintenance uses it. */
  readonly takeBlobStore?: () => BlobStore | null;
  /** From now on, an event that Redis does not take is a failure of its producer. */
  readonly endPublicationRetries: () => void;
  readonly releases: RequestPipelineReleases;
  readonly reportFatalError: (error: Panic) => void;
};

function deadlineOf({ hardDeadlineAtMs }: StopInput, phase: keyof typeof STOP_LEAVES_MS): number {
  return hardDeadlineAtMs - STOP_LEAVES_MS[phase];
}

async function closeBlobStore(input: StopInput, owned: BlobStore | null): Promise<void> {
  if (!owned) return;
  const { cleanup } = input;
  await cleanup.run("blobStore.close.panic", async () => {
    const closed = await owned.close({ deadlineAtMs: deadlineOf(input, "storage") });
    closed.match({
      ok: () => undefined,
      err: (error) => cleanup.record("blobStore.close", error),
    });
  });
}

/** A part that waits for Redis must hear in time that it has to leave its event to the next start. */
function schedulePublicationRetriesEnd(input: StopInput): { readonly endNow: () => void } {
  const hasWork = input.pass === "full" && input.wasFullyStarted;
  const producersLeaveMs = Math.max(0, deadlineOf(input, "producers") - Date.now());
  const delayMs = hasWork ? producersLeaveMs * PUBLICATION_RETRY_SHARE : 0;
  const timer = setTimeout(input.endPublicationRetries, delayMs);
  return {
    endNow() {
      clearTimeout(timer);
      input.endPublicationRetries();
    },
  };
}

async function stopRouterIngress({ pipeline, cleanup }: StopInput): Promise<void> {
  await cleanup.run(
    "graceful.ingress.router.stop",
    () => pipeline.router?.stop() ?? Promise.resolve(),
  );
  pipeline.router = null;
  await cleanup.run(
    "graceful.ingress.router.done",
    () => pipeline.routerSupervision ?? Promise.resolve(),
  );
  pipeline.routerSupervision = null;
}

async function stopWorkflowRequestProducers({ pipeline, cleanup }: StopInput): Promise<void> {
  await cleanup.run(
    "graceful.ingress.workflowWaitResolver.stop",
    () => pipeline.waits?.stop() ?? Promise.resolve(),
  );
  pipeline.waits = null;

  await cleanup.run(
    "graceful.ingress.workflowTriggerScheduler.stop",
    () => pipeline.triggers?.stop() ?? Promise.resolve(),
  );
  pipeline.triggers = null;

  await cleanup.run(
    "graceful.ingress.workflowActions.stop",
    () => pipeline.workflowActions?.stop() ?? Promise.resolve(),
  );
  pipeline.workflowActions = null;

  await cleanup.run(
    "graceful.ingress.workflowEngine.stop",
    () => pipeline.engine?.stop() ?? Promise.resolve(),
  );
  pipeline.engine = null;
}

async function stopRemainingRequestProducers({ pipeline, cleanup }: StopInput): Promise<void> {
  await cleanup.run(
    "graceful.toolServer.stop",
    () => pipeline.toolServer?.stop() ?? Promise.resolve(),
  );
  await cleanup.run(
    "graceful.workflowLiveParentBridge.stop",
    () => pipeline.liveParents?.stop() ?? Promise.resolve(),
  );
  pipeline.liveParents = null;
  pipeline.subagentDispatcher = null;

  await cleanup.run(
    "graceful.requestDeliveryMaintenance.stop",
    () => pipeline.maintenance?.stop() ?? Promise.resolve(),
  );
  pipeline.maintenance = null;
  await cleanup.run(
    "graceful.requestPublicationRetry.stop",
    () =>
      pipeline.publicationRetry?.stop({ deadlineMs: PUBLICATION_RETRY_STOP_DEADLINE_MS }) ??
      Promise.resolve(),
  );
  pipeline.publicationRetry = null;

  const heartbeat = pipeline.heartbeat;
  await cleanup.runOutcome(
    "graceful.heartbeat.stop",
    heartbeat ? () => heartbeat.stopOutcome() : undefined,
  );
  pipeline.heartbeat = null;

  await stopConversationThreadWorkers({
    runCleanup: cleanup.run,
    labelPrefix: "graceful.",
    periodicWorker: pipeline.threadWorker,
    summarizationWorker: pipeline.summarizationWorker,
  });
  pipeline.threadWorker = null;
  pipeline.summarizationWorker = null;
  pipeline.summarizationRunner = null;
}

/** Ends everything that makes requests, then gives the runs and their output until the deadline to end. */
async function drain(input: StopInput): Promise<void> {
  const { pipeline, cleanup } = input;
  const agentRunner = pipeline.agentRunner;
  const registry = pipeline.surfaces;
  if (input.pass !== "full" || !input.wasFullyStarted || !agentRunner || !registry) return;
  await stopIngressAndDrainSurfaces({
    registry,
    stopRouterIngress: () => stopRouterIngress(input),
    stopWorkflowRequestProducers: () => stopWorkflowRequestProducers(input),
    stopRequestIngress: () =>
      stopSurfaceRequestIngress({
        registry,
        handles: pipeline.requestIngress,
        runCleanup: cleanup.run,
        graceful: true,
      }),
    stopRemainingRequestProducers: async () => {
      await stopRemainingRequestProducers(input);
      cleanup.allowUntil(deadlineOf(input, "runs"));
    },
    deadlineMs: Math.max(0, deadlineOf(input, "drain") - Date.now()),
    runCleanup: cleanup.run,
    agentRunner,
    relays: pipeline.relays,
  });
}

/** Such a pipeline drains nothing, so its router gets that time too. Messages that it holds have no other copy. */
async function stopRouterOfInterruptedStart(input: StopInput): Promise<void> {
  if (input.pass !== "full" || input.wasFullyStarted) return;
  input.cleanup.allowUntil(deadlineOf(input, "drain"));
  await stopRouterIngress(input);
}

/** Stops in the reverse order of the start. */
async function stopExecutionAndOutputs(input: StopInput): Promise<void> {
  const { pipeline, cleanup } = input;
  const safe = cleanup.run;
  const registry = pipeline.surfaces;
  await safe(
    "agentRunner.stop",
    () =>
      pipeline.agentRunner?.stop({ deadlineAtMs: deadlineOf(input, "runner") }) ??
      Promise.resolve(),
  );
  await safe("jobService.close", () => pipeline.jobs?.close() ?? Promise.resolve());
  await safe("native.output.stop", () => pipeline.native?.stopOutput() ?? Promise.resolve());
  await safe("questionService.stop", () => pipeline.questions?.stop() ?? Promise.resolve());
  pipeline.questions = null;
  await safe(
    "workflowLiveParentBridge.stop",
    () => pipeline.liveParents?.stop() ?? Promise.resolve(),
  );
  pipeline.liveParents = null;
  pipeline.subagentDispatcher = null;
  await stopConversationThreadWorkers({
    runCleanup: safe,
    labelPrefix: "",
    periodicWorker: pipeline.threadWorker,
    summarizationWorker: pipeline.summarizationWorker,
  });
  pipeline.summarizationRunner = null;
  const heartbeat = pipeline.heartbeat;
  await cleanup.runOutcome("heartbeat.stop", heartbeat ? () => heartbeat.stopOutcome() : undefined);
  await safe("workflowTriggerScheduler.stop", () => pipeline.triggers?.stop() ?? Promise.resolve());
  pipeline.triggers = null;
  await safe("workflowWaitResolver.stop", () => pipeline.waits?.stop() ?? Promise.resolve());
  pipeline.waits = null;
  await safe("workflowEngine.stop", () => pipeline.engine?.stop() ?? Promise.resolve());
  pipeline.engine = null;
  await safe(
    "workflowProgressProjector.stop",
    () => pipeline.workflowProgress?.stop() ?? Promise.resolve(),
  );
  pipeline.workflowProgress = null;
  await safe(
    "discordSearchIndexer.stop",
    () => pipeline.searchIndexer?.stop() ?? Promise.resolve(),
  );
  pipeline.searchIndexer = null;
  if (registry) {
    await stopSurfaceOutputs({
      registry,
      runCleanup: safe,
      relays: pipeline.relays,
      requestIngress: pipeline.requestIngress,
    });
  }

  await safe("toolServer.stop", () => pipeline.toolServer?.stop() ?? Promise.resolve());
  await safe(
    "conversationThreadMaterializer.stop",
    () => pipeline.threadMaterializer?.stop() ?? Promise.resolve(),
  );
  pipeline.threadMaterializer = null;
}

async function stopResidualRouter({ pipeline, cleanup }: StopInput): Promise<void> {
  if (!pipeline.residualRouter) return;
  const replacementRouter = await stopCoreResidualDiscordRequestRouter({
    router: pipeline.residualRouter,
    cleanup,
  });
  pipeline.residualRouter = null;
  if (replacementRouter) retainResidualRouter(pipeline, replacementRouter);
}

export function retainResidualRouter(
  pipeline: RequestPipeline,
  router: NonNullable<RequestPipeline["residualRouter"]>,
): void {
  retainCoreResidualDiscordRequestRouter({
    router,
    retainRouter: (retained) => {
      pipeline.residualRouter = retained;
    },
    retainDoneSupervision: (supervision) => {
      pipeline.residualRouterDoneSupervisions.push(supervision);
    },
  });
}

async function stopIngressAndRelease(
  input: StopInput,
  registry: RequestPipeline["surfaces"],
  blobStore: BlobStore | null,
): Promise<void> {
  const { pipeline, cleanup, releases } = input;
  const safe = cleanup.run;
  await safe("router.stop", () => pipeline.router?.stop() ?? Promise.resolve());
  pipeline.router = null;
  await safe("router.done", () => pipeline.routerSupervision ?? Promise.resolve());
  pipeline.routerSupervision = null;
  await safe("workflowActions.stop", () => pipeline.workflowActions?.stop() ?? Promise.resolve());
  pipeline.workflowActions = null;
  if (registry) {
    await disconnectSurfaceAdapters({
      registry,
      runCleanup: safe,
      connected: pipeline.connectedAdapters,
      deadlineAtMs: deadlineOf(input, "connections"),
    });
    await stopSurfaceAdapterIngress({
      registry,
      handles: pipeline.adapterIngress,
      runCleanup: safe,
    });
    pipeline.surfaces = null;
  }
  await safe(
    "requestDeliveryMaintenance.stop",
    () => pipeline.maintenance?.stop() ?? Promise.resolve(),
  );
  pipeline.maintenance = null;
  await safe(
    "requestPublicationRetry.stop",
    () =>
      pipeline.publicationRetry?.stop({ deadlineMs: PUBLICATION_RETRY_STOP_DEADLINE_MS }) ??
      Promise.resolve(),
  );
  pipeline.publicationRetry = null;
  await safe("redisHealthPing.close", releases["redisHealthPing.close"]);
  await safe("bus.close", releases["bus.close"]);
  cleanup.allowUntil(deadlineOf(input, "storage"));
  await safe("resourceService.close", async () => {
    await pipeline.resources?.close();
    pipeline.resources = null;
  });
  await closeBlobStore(input, blobStore);
  for (const label of SERVICES) await safe(label, releases[label]);
  await safe(
    "requestMessageCache.stop",
    () => pipeline.requestMessageCache?.stop() ?? Promise.resolve(),
  );
  cleanup.allowUntil(deadlineOf(input, "databases"));
  for (const label of STORES) await safe(label, releases[label]);
  pipeline.fullCleanupPending = false;
}

/**
 * Stops the request pipeline in the order that loses no accepted work: first what makes requests, then the runs
 * and their output until a deadline, then the consumers, the surfaces, the bus and the stores. The adapters publish
 * what users write until they disconnect, and the next start reads it. A step that fails, or that takes longer than
 * `STOP_LEAVES_MS` allows, is recorded in `cleanup`, and the next one still runs. A caller that asks while a stop is
 * under way waits for that one.
 */
export async function stopRequestPipeline(input: StopInput): Promise<void> {
  const { pipeline } = input;
  pipeline.stopping ??= stopParts(input).finally(() => {
    pipeline.stopping = null;
  });
  await pipeline.stopping;
}

async function stopParts(input: StopInput): Promise<void> {
  const { pipeline, pass, cleanup } = input;
  const publicationRetries = schedulePublicationRetriesEnd(input);
  // A job that ignores the first signal needs time of its own, so it gets that one now.
  void pipeline.jobs?.close();
  cleanup.allowUntil(deadlineOf(input, "start"));
  if (pipeline.starting)
    await cleanup.run("start.end", () => pipeline.starting ?? Promise.resolve());
  cleanup.allowUntil(deadlineOf(input, "producers"));
  await cleanup.run("scheduleService.stop", () => pipeline.schedules?.stop() ?? Promise.resolve());
  await cleanup.run("native.ingress.stop", async () => pipeline.native?.stopIngress());
  const blobStore = pass === "full" ? (input.takeBlobStore?.() ?? null) : null;
  await stopRouterOfInterruptedStart(input);
  await drain(input);
  publicationRetries.endNow();
  const registry = pipeline.surfaces;
  cleanup.allowUntil(deadlineOf(input, "outputs"));
  if (pass === "full") await stopExecutionAndOutputs(input);
  cleanup.allowUntil(deadlineOf(input, "connections"));
  // Residual routers follow outputs and precede ingress/adapters because they own bus subscriptions.
  if (pipeline.residualRouter)
    await cleanup.run("residualRouter.stop", () => stopResidualRouter(input));
  if (pass === "full") await stopIngressAndRelease(input, registry, blobStore);
  for (const supervision of pipeline.residualRouterDoneSupervisions) {
    await settleCoreResidualDiscordRequestRouterDone({
      supervision,
      cleanup,
      reportLatePanic: input.reportFatalError,
      deadlineMs: Math.max(0, deadlineOf(input, "databases") - Date.now()),
    });
  }
  pipeline.residualRouterDoneSupervisions.length = 0;
}
