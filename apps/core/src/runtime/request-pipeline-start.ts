import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import type { ConversationThreadSummarizationRunner } from "@stanley2058/lilac-conversation-memory/thread-worker";
import { REQUEST_PUBLICATION_CLAIM_TTL_MS } from "@stanley2058/lilac-event-bus";
import {
  startRequestPublicationRetry,
  type createCoreRequestDelivery,
  type createLilacBusRequestDeliveryPublisher,
  type RequestDeadLetters,
} from "@stanley2058/lilac-request-delivery";
import type { SqliteAgentRunJournal } from "@stanley2058/lilac-request-delivery/agent-run-journal";
import { ownsDeferredQuestion } from "./agent-run-recovery";
import type { QuestionCall } from "@stanley2058/lilac-surface-contracts/question-domain";
import type { QuestionService } from "@stanley2058/lilac-request-delivery/question-service";
import type { SurfaceRuntimeRegistry } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import type { DiscordRequestRouter } from "@stanley2058/lilac-surface-discord/discord-request-router";
import type { NativeRuntime } from "@stanley2058/lilac-surface-native/runtime";
import type { CoreResourceService } from "@stanley2058/lilac-transcript/resource";
import type { SqliteTranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import { formatTaggedErrorForLog } from "@stanley2058/lilac-utils";
import type { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import { maintainWorkflowArtifactPublications } from "@stanley2058/lilac-workflow/workflow-artifact-store";
import type { SchedulePort } from "@stanley2058/lilac-workflow/schedules/schedule-service";
import type { WorkflowEngine } from "@stanley2058/lilac-workflow/workflow-engine";
import type { WorkflowLiveParentBridge } from "@stanley2058/lilac-workflow/workflow-live-parent-bridge";
import type { WorkflowProgressProjector } from "@stanley2058/lilac-workflow/workflow-progress-projector";
import type { WorkflowSubagentDispatcher } from "@stanley2058/lilac-workflow/workflow-subagent-dispatcher";
import type { WorkflowTriggerScheduler } from "@stanley2058/lilac-workflow/workflow-trigger-scheduler";
import type { WorkflowWaitResolver } from "@stanley2058/lilac-workflow/workflow-wait-resolver";
import { Result, TaggedError, type Result as ResultType } from "better-result";
import type { HeartbeatService } from "../heartbeat/heartbeat-service";
import type { RequestMessageCache } from "../tool-server/request-message-cache";
import { loadAgentRunStartupRecovery, resumeAcceptedAgentRuns } from "./agent-run-startup";
import { startJobWakes } from "./job-wakes";
import {
  openNativeIngress,
  recoverNativeSurface,
  resumeNativeExecution,
  startNativeOutput,
} from "./native-surface-start";
import {
  startRequestDeliveryMaintenance,
  type RequestDeliveryMaintenanceStores,
} from "./request-delivery-maintenance";
import {
  type AgentRunner,
  type PipelineToolServer,
  type RequestPipeline,
} from "./request-pipeline";
import { superviseCoreRouterDone } from "./residual-discord-router";
import {
  connectAndValidateSurfaceAdapters,
  createSurfaceWorkflowProgressPortMap,
  startSurfaceAdapterIngress,
  startSurfaceOutputs,
} from "./surface-runtime-lifecycle";
import { createUnheldRunRecovery } from "./unheld-agent-runs";

export class RequestPipelineStartFailed extends TaggedError("RequestPipelineStartFailed")<{
  readonly cause: Error | undefined;
  readonly message: string;
}> {}

type StepResult<T = void> = ResultType<T, RequestPipelineStartFailed>;
type LogContext = Readonly<Record<string, unknown>>;
type RequestDelivery = ReturnType<typeof createCoreRequestDelivery>;
type ProgressPorts = ReturnType<typeof createSurfaceWorkflowProgressPortMap>;

export type RequestPipelineLogger = {
  debug(message: string, context?: LogContext): void;
  info(message: string, context?: LogContext): void;
  warn(message: string, context?: LogContext): void;
  error(message: string, context?: LogContext): void;
};

/**
 * What the request pipeline consists of. `startRequestPipeline` decides when each part starts, and the stop ends it
 * at its place. Leave out an optional part that this process does not have.
 *
 * A function that creates a part may read the parts that started before it from the pipeline.
 */
export type RequestPipelineParts = {
  readonly requestDelivery: RequestDelivery;
  readonly publisher: ReturnType<typeof createLilacBusRequestDeliveryPublisher>;
  readonly deadLetters: Pick<RequestDeadLetters, "attach">;
  readonly blobStore: BlobStore;
  readonly transcriptStore: SqliteTranscriptStore;
  readonly workflowStore: DurableWorkflowStore;
  /** `null` when this Core keeps no journal. */
  readonly journal: () => SqliteAgentRunJournal | null;
  /** What the periodic maintenance uses. */
  readonly maintenance: {
    readonly stores: RequestDeliveryMaintenanceStores;
    readonly sweepRequestedSecrets?: () => Promise<void>;
    readonly maintainMcpFiles?: () => Promise<void>;
  };
  readonly logger: RequestPipelineLogger;
  readonly requestDeliveryLogger: Omit<RequestPipelineLogger, "debug">;
  readonly subscriptionId: (name: string) => string;
  readonly isStopping: () => boolean;
  /** The router no longer reads its subscriptions. */
  readonly markUnhealthy: () => void;
  readonly reportFatalError: (error: Error) => void;

  /** Files of tools, MCP and the credentials of surfaces, before any surface exists. */
  readonly prepareTools?: () => Promise<StepResult>;
  readonly createResources?: () => CoreResourceService;
  readonly createNative?: () => Promise<NativeRuntime>;
  readonly composeSurfaces: () => StepResult<SurfaceRuntimeRegistry>;
  readonly watchConfig?: () => Promise<void>;
  /** Records the materializer, the summarization and the indexer in the pipeline, each as soon as it runs. */
  readonly startSearch?: (surfaces: SurfaceRuntimeRegistry) => Promise<void>;
  readonly createRequestMessageCache?: () => RequestMessageCache;
  readonly startWorkflowActions?: (
    surfaces: SurfaceRuntimeRegistry,
    ports: ProgressPorts,
  ) => Promise<{ stop(): Promise<void> }>;
  readonly createWaits: () => WorkflowWaitResolver;
  readonly createQuestions?: (
    surfaces: SurfaceRuntimeRegistry,
    ownsQuestion: (call: QuestionCall) => ReturnType<typeof ownsDeferredQuestion>,
  ) => StepResult<QuestionService>;
  readonly createWorkflowProgress?: (ports: ProgressPorts) => WorkflowProgressProjector;
  readonly createTriggers: () => WorkflowTriggerScheduler;
  readonly createLiveParents: () => WorkflowLiveParentBridge;
  readonly createSubagentDispatcher?: () => WorkflowSubagentDispatcher;
  readonly startRouter?: (surfaces: SurfaceRuntimeRegistry) => Promise<DiscordRequestRouter>;
  readonly toolServer?: {
    readonly create: (surfaces: SurfaceRuntimeRegistry) => PipelineToolServer;
    readonly port: number;
  };
  /** Must start it paused. */
  readonly startAgentRunner: (input: {
    readonly surfaces: SurfaceRuntimeRegistry;
    readonly journal: SqliteAgentRunJournal | null;
  }) => Promise<AgentRunner>;
  readonly createEngine: () => WorkflowEngine;
  readonly startHeartbeat?: (externalState: {
    readonly activeRequestIds: readonly string[];
  }) => Promise<StepResult<HeartbeatService>>;
  readonly schedulePort?: () => SchedulePort;
  readonly startThreadWorker?: (runner: ConversationThreadSummarizationRunner) => {
    stop(): Promise<void>;
  };
};

async function recoverArtifactPublications(parts: RequestPipelineParts): Promise<void> {
  const recovered = await maintainWorkflowArtifactPublications({
    blobStore: parts.blobStore,
    workflowStore: parts.workflowStore,
  });
  recovered.match({
    ok: () => undefined,
    err: (error) =>
      parts.logger.warn(
        "Workflow artifact startup publication recovery deferred",
        formatTaggedErrorForLog(error),
      ),
  });
}

async function recoverPreparedPublications(parts: RequestPipelineParts): Promise<StepResult> {
  const recovered = await parts.requestDelivery.coordinator.recoverPreparedPublications(
    parts.publisher,
    {
      claimWait: {
        timeoutMs: REQUEST_PUBLICATION_CLAIM_TTL_MS + 5_000,
        now: () => performance.now(),
        sleep: Bun.sleep,
        onWait: (count) =>
          parts.logger.info("Waiting for publication claims left by the previous process", {
            count,
          }),
      },
    },
  );
  // One request must not keep Core down. `startRequestPublicationRetry` takes it up again.
  const failures = recovered.unwrapOr(null)?.failures ?? [];
  if (failures[0]) {
    parts.logger.error("Requests of the previous process are not published yet", {
      failures: failures.length,
      errorTag: failures[0].name,
      errorMessage: failures[0].message,
    });
  }
  return recovered
    .map(() => undefined)
    .mapError(
      (cause) =>
        new RequestPipelineStartFailed({
          cause,
          message: "Core request publication recovery failed",
        }),
    );
}

async function expireTranscripts({
  blobStore,
  logger,
  transcriptStore,
}: RequestPipelineParts): Promise<void> {
  // Expires idle threads before a new message can make them active again.
  transcriptStore.applyRetention();
  const maintained = await transcriptStore.maintainCoreOwnedBlobs({ blobStore, limit: 64 });
  maintained.match({
    err: (error) =>
      logger.warn("Core transcript blob startup maintenance failed", {
        errorTag: error.name,
        errorMessage: error.message,
      }),
    ok: (summary) => {
      if (summary.failed === 0) return;
      logger.warn("Core transcript blob startup maintenance completed with deletion failures", {
        failed: summary.failed,
        inspected: summary.inspected,
      });
    },
  });
}

async function startNative(
  pipeline: RequestPipeline,
  { createNative }: RequestPipelineParts,
): Promise<void> {
  if (!createNative) return;
  pipeline.native = await createNative();
  await startNativeOutput(pipeline.native);
}

async function maintainResources(
  pipeline: RequestPipeline,
  { createResources, logger }: RequestPipelineParts,
): Promise<void> {
  if (!createResources) return;
  const maintained = await pipeline.resources!.maintain({ limit: 64 });
  maintained.match({
    err: (error) =>
      logger.warn("Core resource startup maintenance failed", formatTaggedErrorForLog(error)),
    ok: () => undefined,
  });
}

async function startQuestions(
  pipeline: RequestPipeline,
  surfaces: SurfaceRuntimeRegistry,
  { createQuestions, requestDelivery, journal }: RequestPipelineParts,
): Promise<StepResult> {
  if (!createQuestions) return Result.ok(undefined);
  const created = createQuestions(surfaces, (call) => {
    const runs = journal();
    return runs ? ownsDeferredQuestion(requestDelivery.store, runs, call) : Result.ok(false);
  });
  if (created.isErr()) return Result.err(created.error);
  const questions = created.value;
  pipeline.questions = questions;
  const started = await questions.start();
  return started.mapError(
    (error) => new RequestPipelineStartFailed({ cause: error, message: error.message }),
  );
}

async function startWorkflowProducers(
  pipeline: RequestPipeline,
  parts: RequestPipelineParts,
  progressPorts: ProgressPorts,
): Promise<void> {
  if (parts.createWorkflowProgress) {
    pipeline.workflowProgress = parts.createWorkflowProgress(progressPorts);
    await pipeline.workflowProgress.start();
  }
  pipeline.triggers = parts.createTriggers();
  await pipeline.triggers.start();
  pipeline.liveParents = parts.createLiveParents();
  await pipeline.liveParents.start();
  if (parts.createSubagentDispatcher)
    pipeline.subagentDispatcher = await parts.createSubagentDispatcher();
}

async function startRouter(
  pipeline: RequestPipeline,
  surfaces: SurfaceRuntimeRegistry,
  parts: RequestPipelineParts,
): Promise<void> {
  if (!parts.startRouter) return;
  pipeline.router = await parts.startRouter(surfaces);
  pipeline.routerSupervision = superviseCoreRouterDone({
    done: pipeline.router.done,
    isStopping: parts.isStopping,
    markUnhealthy: parts.markUnhealthy,
    reportFatalError: parts.reportFatalError,
  });
  parts.logger.debug("Discord request router started", {
    subscriptionId: parts.subscriptionId("router"),
  });
}

async function startToolServer(
  pipeline: RequestPipeline,
  surfaces: SurfaceRuntimeRegistry,
  { toolServer }: RequestPipelineParts,
): Promise<void> {
  if (!toolServer) return;
  pipeline.toolServer = toolServer.create(surfaces);
  await pipeline.toolServer.init();
  await pipeline.toolServer.start(toolServer.port);
}

/** Starts the runner, hands it what the previous life accepted, and leaves it paused. */
async function recoverAgentRuns(
  pipeline: RequestPipeline,
  surfaces: SurfaceRuntimeRegistry,
  parts: RequestPipelineParts,
): Promise<
  StepResult<{
    readonly agentRunner: AgentRunner;
    readonly journal: SqliteAgentRunJournal | null;
    readonly parents: readonly string[];
  }>
> {
  const { logger, requestDelivery, transcriptStore } = parts;
  const loaded = await loadAgentRunStartupRecovery({
    journal: parts.journal(),
    requestDeliveryStore: requestDelivery.store,
    transcriptStore,
    workflowAuthority: parts.workflowStore,
    logger,
  });
  if (loaded.isErr()) {
    return Result.err(
      new RequestPipelineStartFailed({
        cause: loaded.error,
        message:
          "Core cannot read the stored progress of its agent runs in request-delivery.db. Check its disk, then start Core again.",
      }),
    );
  }
  const recovery = loaded.value;
  // Start agent runner last so it can't publish replies before relay is online.
  const agentRunner = await parts.startAgentRunner({ surfaces, journal: recovery.journal });
  pipeline.agentRunner = agentRunner;
  parts.deadLetters.attach(agentRunner.endDeadLetteredRequest);
  if (pipeline.native) await recoverNativeSurface(pipeline.native);
  if (pipeline.jobs) startJobWakes(pipeline.jobs, pipeline, requestDelivery.store);
  if (parts.schedulePort) pipeline.schedules?.start(parts.schedulePort());
  logger.debug("Bus agent runner started");

  const resumed = await resumeAcceptedAgentRuns({
    recovery,
    runner: agentRunner,
    requestDelivery: requestDelivery.coordinator,
    requestDeliveryStore: requestDelivery.store,
    transcriptStore,
    logger,
  });
  return resumed
    .map(() => ({
      agentRunner,
      journal: recovery.journal,
      parents: recovery.join.recoverableRootParentRequestIds,
    }))
    .mapError(
      (cause) =>
        new RequestPipelineStartFailed({
          cause,
          message: "Core accepted request recovery failed",
        }),
    );
}

async function startEngine(
  pipeline: RequestPipeline,
  { createEngine, logger, subscriptionId }: RequestPipelineParts,
): Promise<void> {
  pipeline.engine = createEngine();
  await pipeline.engine.start();
  logger.debug("Unified workflow engine started", {
    subscriptionId: subscriptionId("workflow-engine"),
  });
}

async function startHeartbeat(
  pipeline: RequestPipeline,
  activeRequestIds: readonly string[],
  parts: RequestPipelineParts,
): Promise<StepResult> {
  if (!parts.startHeartbeat) return Result.ok(undefined);
  const started = await parts.startHeartbeat({ activeRequestIds });
  if (started.isErr()) return Result.err(started.error);
  pipeline.heartbeat = started.value;
  parts.logger.debug("Heartbeat service started", {
    subscriptionId: parts.subscriptionId("heartbeat"),
  });
  return Result.ok(undefined);
}

function startThreadWorker(
  pipeline: RequestPipeline,
  { logger, startThreadWorker: start }: RequestPipelineParts,
): void {
  if (!start || !pipeline.summarizationRunner) return;
  pipeline.threadWorker = start(pipeline.summarizationRunner);
  logger.debug("Conversation thread worker started");
}

async function maintainRequestDelivery(parts: RequestPipelineParts): Promise<StepResult> {
  const maintained = await parts.requestDelivery.coordinator.maintain({ keepExpired: true });
  return maintained.match<StepResult>({
    err: (cause) =>
      Result.err(
        new RequestPipelineStartFailed({
          cause,
          message: "Core request delivery startup maintenance failed",
        }),
      ),
    ok: ({ failures }) => {
      if (failures[0]) {
        parts.logger.warn(
          "Core request delivery startup maintenance completed with deletion failures",
          formatTaggedErrorForLog(failures[0]),
        );
      }
      return Result.ok(undefined);
    },
  });
}

/**
 * Starts the request pipeline in the order that loses no request: consumers before what produces for them, output
 * before execution, and recovery before new work. The caller stops the pipeline when this fails or throws. When a
 * fatal error stops it in the middle, the start ends with the step that it is in.
 */
export async function startRequestPipeline(
  pipeline: RequestPipeline,
  parts: RequestPipelineParts,
): Promise<StepResult> {
  const start = runSteps(startSteps(pipeline, parts), parts.isStopping);
  pipeline.starting = Promise.allSettled([start]).then(() => {
    pipeline.starting = null;
  });
  await pipeline.starting;
  return start;
}

type Step = () => Promise<StepResult | void>;

/** A stop ends only what it finds, so nothing may start after it has begun. */
async function runSteps(steps: readonly Step[], isStopping: () => boolean): Promise<StepResult> {
  for (const step of steps) {
    if (isStopping()) {
      const message = "Core was stopped while it started";
      return Result.err(new RequestPipelineStartFailed({ cause: undefined, message }));
    }
    const ended = await step();
    if (ended?.isErr()) return Result.err(ended.error);
  }
  return Result.ok(undefined);
}

function startSteps(pipeline: RequestPipeline, parts: RequestPipelineParts): readonly Step[] {
  const { logger } = parts;
  let surfaces!: SurfaceRuntimeRegistry;
  let progressPorts!: ProgressPorts;
  let agentRunner!: AgentRunner;
  let journal!: SqliteAgentRunJournal | null;
  let parents!: readonly string[];

  return [
    () => recoverArtifactPublications(parts),
    () => recoverPreparedPublications(parts),
    async () => {
      pipeline.publicationRetry = startRequestPublicationRetry({
        coordinator: parts.requestDelivery.coordinator,
        publisher: parts.publisher,
        logger: parts.requestDeliveryLogger,
        reportFatalPanic: parts.reportFatalError,
      });
      await expireTranscripts(parts);
    },

    async () => parts.prepareTools?.(),
    async () => {
      if (parts.createResources) pipeline.resources = parts.createResources();
      await startNative(pipeline, parts);
    },
    async () => {
      const composed = parts.composeSurfaces();
      if (composed.isErr()) return Result.err(composed.error);
      surfaces = composed.value;
      pipeline.surfaces = surfaces;
      await maintainResources(pipeline, parts);
      progressPorts = createSurfaceWorkflowProgressPortMap(surfaces);
      return Result.ok(undefined);
    },
    async () => parts.watchConfig?.(),
    async () => parts.startSearch?.(surfaces),

    // Subscribe to adapter events before connecting, so we don't miss early messages.
    () => startSurfaceAdapterIngress({ registry: surfaces, handles: pipeline.adapterIngress }),
    async () => {
      if (parts.createRequestMessageCache)
        pipeline.requestMessageCache = parts.createRequestMessageCache();
      if (parts.startWorkflowActions)
        pipeline.workflowActions = await parts.startWorkflowActions(surfaces, progressPorts);
    },
    // Subscribe durably before adapter.connect() so replies around startup replay.
    async () => {
      pipeline.waits = parts.createWaits();
      await pipeline.waits.start();
    },
    () => startQuestions(pipeline, surfaces, parts),
    async () => {
      await connectAndValidateSurfaceAdapters({
        registry: surfaces,
        connected: pipeline.connectedAdapters,
      });
      logger.debug("Surface adapters connected");
    },
    async () => pipeline.questions?.finishStartupRecovery(),

    () => startWorkflowProducers(pipeline, parts, progressPorts),
    () => startRouter(pipeline, surfaces, parts),
    () => startToolServer(pipeline, surfaces, parts),
    () =>
      startSurfaceOutputs({
        registry: surfaces,
        requestIngress: pipeline.requestIngress,
        relays: pipeline.relays,
      }),

    async () => {
      const accepted = await recoverAgentRuns(pipeline, surfaces, parts);
      if (accepted.isErr()) return Result.err(accepted.error);
      ({ agentRunner, journal, parents } = accepted.value);
      return Result.ok(undefined);
    },
    () => pipeline.liveParents!.enableOrphanHandling(),
    () => startEngine(pipeline, parts),
    () => startHeartbeat(pipeline, parents, parts),
    async () => {
      startThreadWorker(pipeline, parts);
      if (pipeline.native) await resumeNativeExecution(pipeline.native);
    },
    // Deletes the records of ended requests. The native store must read them first, or it runs
    // a request again that ended just before a crash.
    () => maintainRequestDelivery(parts),
    async () => {
      pipeline.maintenance = startRequestDeliveryMaintenance({
        ...parts.maintenance,
        pipeline,
        requestDelivery: parts.requestDelivery.coordinator,
        recoverUnheldRuns: createUnheldRunRecovery({
          journal,
          requestDelivery: parts.requestDelivery,
          runner: agentRunner,
          transcriptStore: parts.transcriptStore,
          workflowAuthority: parts.workflowStore,
          logger,
        }),
        logger,
        reportFatalError: parts.reportFatalError,
      });
      agentRunner.activate();
      if (!pipeline.native) return;
      openNativeIngress(pipeline.native);
      logger.info("Native surface started");
    },
  ];
}
