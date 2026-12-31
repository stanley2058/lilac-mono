import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import type { Panic } from "better-result";
import type { CoreRuntimeCleanupSupervisor } from "./core-runtime-cleanup";
import { GRACEFUL_DRAIN_DEADLINE_MS, type RequestPipeline } from "./request-pipeline";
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

export const CORE_BLOB_STORE_CLEANUP_SLICE_MS = 1_000;
const PUBLICATION_RETRY_STOP_DEADLINE_MS = 1_000;

export function scheduleCoreBlobStoreClose(params: {
  readonly hardDeadlineAtMs: number;
  readonly close: () => Promise<void>;
  readonly now?: () => number;
  readonly scheduleDeadline?: (callback: () => void, delayMs: number) => () => void;
}): { readonly closeNow: () => Promise<void> } {
  const now = params.now ?? Date.now;
  const scheduleDeadline =
    params.scheduleDeadline ??
    ((callback: () => void, delayMs: number) => {
      const timeout = setTimeout(callback, delayMs);
      return () => clearTimeout(timeout);
    });
  let closeOperation: Promise<void> | null = null;
  let cancelDeadline = (): void => undefined;

  const closeNow = (): Promise<void> => {
    if (closeOperation) return closeOperation;
    cancelDeadline();
    closeOperation = Promise.resolve().then(params.close);
    return closeOperation;
  };

  cancelDeadline = scheduleDeadline(
    () => {
      void closeNow();
    },
    Math.max(0, params.hardDeadlineAtMs - CORE_BLOB_STORE_CLEANUP_SLICE_MS - now()),
  );
  return { closeNow };
}

export function resolveCoreGracefulDrainDeadlineMs(input: {
  readonly nowMs: number;
  readonly hardDeadlineAtMs: number;
  readonly configuredDrainDeadlineMs: number;
}): number {
  return Math.max(
    0,
    Math.min(
      input.configuredDrainDeadlineMs,
      input.hardDeadlineAtMs - CORE_BLOB_STORE_CLEANUP_SLICE_MS - input.nowMs,
    ),
  );
}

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
  /** Only a pipeline that started completely has work to drain. */
  readonly wasFullyStarted: boolean;
  readonly hardDeadlineAtMs: number;
  readonly cleanup: CoreRuntimeCleanupSupervisor;
  /** Gives up the blob store of this process, so that no later start or maintenance uses it. */
  readonly takeBlobStore?: () => BlobStore | null;
  readonly releases: RequestPipelineReleases;
  readonly reportFatalError: (error: Panic) => void;
};

function scheduleBlobStoreClose({ cleanup, hardDeadlineAtMs, pass, takeBlobStore }: StopInput) {
  const owned = pass === "full" ? (takeBlobStore?.() ?? null) : null;
  if (!owned) return null;
  return scheduleCoreBlobStoreClose({
    hardDeadlineAtMs,
    close: () =>
      cleanup.run("blobStore.close.panic", async () => {
        const closed = await owned.close({
          deadlineAtMs: hardDeadlineAtMs,
        });
        closed.match({
          ok: () => undefined,
          err: (error) => cleanup.record("blobStore.close", error),
        });
      }),
  });
}

function drainDeadlineMs(hardDeadlineAtMs: number): number {
  return resolveCoreGracefulDrainDeadlineMs({
    nowMs: Date.now(),
    hardDeadlineAtMs,
    configuredDrainDeadlineMs: GRACEFUL_DRAIN_DEADLINE_MS,
  });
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
  const { pipeline, cleanup, hardDeadlineAtMs } = input;
  const agentRunner = pipeline.agentRunner;
  const registry = pipeline.surfaces;
  if (input.pass !== "full" || !input.wasFullyStarted || !agentRunner || !registry) return;
  await stopIngressAndDrainSurfaces({
    registry,
    stopAdapterIngress: () =>
      stopSurfaceAdapterIngress({
        registry,
        handles: pipeline.adapterIngress,
        runCleanup: cleanup.run,
        graceful: true,
      }),
    stopRouterIngress: () => stopRouterIngress(input),
    stopWorkflowRequestProducers: () => stopWorkflowRequestProducers(input),
    stopRequestIngress: () =>
      stopSurfaceRequestIngress({
        registry,
        handles: pipeline.requestIngress,
        runCleanup: cleanup.run,
        graceful: true,
      }),
    stopRemainingRequestProducers: () => stopRemainingRequestProducers(input),
    deadlineMs: drainDeadlineMs(hardDeadlineAtMs),
    runCleanup: cleanup.run,
    agentRunner,
    relays: pipeline.relays,
  });
}

/** Stops in the reverse order of the start. */
async function stopExecutionAndOutputs(input: StopInput): Promise<void> {
  const { pipeline, cleanup, hardDeadlineAtMs } = input;
  const safe = cleanup.run;
  const registry = pipeline.surfaces;
  await safe(
    "agentRunner.stop",
    () =>
      pipeline.agentRunner?.stop({
        deadlineAtMs: hardDeadlineAtMs - CORE_BLOB_STORE_CLEANUP_SLICE_MS,
      }) ?? Promise.resolve(),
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
  blobStoreClose: ReturnType<typeof scheduleBlobStoreClose>,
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
    await stopSurfaceAdapterIngress({
      registry,
      handles: pipeline.adapterIngress,
      runCleanup: safe,
      graceful: false,
    });

    await disconnectSurfaceAdapters({
      registry,
      runCleanup: safe,
      connected: pipeline.connectedAdapters,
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
  await safe("resourceService.close", async () => {
    await pipeline.resources?.close();
    pipeline.resources = null;
  });
  await blobStoreClose?.closeNow();
  for (const label of SERVICES) await safe(label, releases[label]);
  await safe(
    "requestMessageCache.stop",
    () => pipeline.requestMessageCache?.stop() ?? Promise.resolve(),
  );
  for (const label of STORES) await safe(label, releases[label]);
  pipeline.fullCleanupPending = false;
}

/**
 * Stops the request pipeline in the order that loses no accepted work: first what makes requests, then the runs
 * and their output until a deadline, then the consumers, the surfaces, the bus and the stores. A step that fails
 * is recorded in `cleanup`, and the next one still runs.
 */
export async function stopRequestPipeline(input: StopInput): Promise<void> {
  const { pipeline, pass, cleanup, hardDeadlineAtMs } = input;
  await cleanup.run("scheduleService.stop", () => pipeline.schedules?.stop() ?? Promise.resolve());
  await cleanup.run("native.ingress.stop", async () => pipeline.native?.stopIngress());
  const blobStoreClose = scheduleBlobStoreClose(input);
  await drain(input);
  const registry = pipeline.surfaces;
  if (pass === "full") await stopExecutionAndOutputs(input);
  // Residual routers follow outputs and precede ingress/adapters because they own bus subscriptions.
  await stopResidualRouter(input);
  if (pass === "full") await stopIngressAndRelease(input, registry, blobStoreClose);
  for (const supervision of pipeline.residualRouterDoneSupervisions) {
    await settleCoreResidualDiscordRequestRouterDone({
      supervision,
      cleanup,
      reportLatePanic: input.reportFatalError,
      deadlineMs: drainDeadlineMs(hardDeadlineAtMs),
    });
  }
  pipeline.residualRouterDoneSupervisions.length = 0;
}
