import { checkLocalRunner } from "@stanley2058/lilac-execution/check-local-runner";
import { JobService } from "@stanley2058/lilac-execution/jobs/job-service";
import { SqliteJobStore } from "@stanley2058/lilac-execution/jobs/job-store";
import { ScheduleService } from "@stanley2058/lilac-workflow/schedules/schedule-service";
import { SqliteScheduleStore } from "@stanley2058/lilac-workflow/schedules/schedule-store";
import { runScheduleCheck } from "./schedule-check";
import { createSchedulePort } from "./schedule-port";
import { LOCAL_TOOLS_PLUGIN_ID } from "../plugins/builtin/plugin-ids";
import { resolveSessionSafetyMode } from "@stanley2058/lilac-surface-contracts/session-policy";
import {
  requestedSecretsDir,
  sweepRequestedSecrets,
} from "@stanley2058/lilac-execution/requested-secrets";
import { ConversationThreadSearchPool } from "@stanley2058/lilac-conversation-memory/thread-search-pool";
import { nativeFailure } from "@stanley2058/lilac-native-store/errors";
import {
  openNativeInstallation,
  type NativeInstallation,
} from "@stanley2058/lilac-surface-native/installation";
import {
  createNativeRuntime,
  nativeRuntimeResultToHost,
} from "@stanley2058/lilac-surface-native/runtime";
import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import type { LogLevel } from "@stanley2058/simple-module-logger";
import {
  configureTelemetry,
  createLogger,
  env,
  errorMessage,
  flushTelemetry,
  formatTaggedErrorForLog,
  getCoreConfig,
  getOpenObserveDiagnostics,
  getTelemetryDiagnostics,
  isPanic,
  readCoreConfigVersionResult,
  resolveDiscordDbPath,
  resolveCoreConfigPath,
  resolveCustomCommandsDir,
  resolveDiscoveryDbPath,
  resolveDiscordSearchDbPath,
  resolveTranscriptDbPath,
  toDurableResolvedModelRequest,
  toDurableResolvedModelPlan,
  type CustomCommandDiscoveryError,
} from "@stanley2058/lilac-utils";
import path from "node:path";
import { watch, type FSWatcher } from "node:fs";
import fs from "node:fs/promises";
import { Panic, Result, TaggedError, type Result as ResultType } from "better-result";
import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import { lilacEventTypes, repeatPublications } from "@stanley2058/lilac-event-bus";

import { DiscordAdapter } from "@stanley2058/lilac-surface-discord/discord-adapter";
import { createDiscordResourceOriginAdapter } from "@stanley2058/lilac-surface-discord/discord-resource-origin";
import { GithubAdapter } from "@stanley2058/lilac-surface-github/github-adapter";
import { createDiscordRuntimeHealthPort } from "@stanley2058/lilac-surface-discord/discord-runtime-health";
import { createDescriptorBoundSurfaceEventSource } from "@stanley2058/lilac-surface-contracts/produced-ref-guard";
import {
  adaptDiscordRequestRouterStartOutcomeToHost,
  startDiscordRequestRouter,
} from "@stanley2058/lilac-surface-discord/discord-request-router";
import {
  resolveAgentRunModel,
  resolveAgentRunModelFallbacks,
  resolveAgentRunModelResult,
  startBusAgentRunner,
} from "../surface/bridge/bus-agent-runner";
import { startDiscordSearchIndexer } from "@stanley2058/lilac-surface-discord/discord-search-indexer";
import {
  removeToolTemporaryFiles,
  sweepMcpFiles,
} from "@stanley2058/lilac-utils/core-temporary-files";
import {
  DiscordSearchService,
  DiscordSearchStore,
} from "@stanley2058/lilac-discord-store/discord-search-store";
import { DiscordSurfaceStore } from "@stanley2058/lilac-discord-store/discord-surface-store";
import { createDiscordEntityMapper } from "@stanley2058/lilac-discord-store/entity-mapper";
import { DiscoveryService } from "@stanley2058/lilac-conversation-memory/discovery-service";
import {
  createConversationThreadToolService,
  type ConversationThreadAttachmentHydrator,
  ConversationThreadOperationFailed,
  ConversationThreadService,
  type ConversationThreadRunSummarizationInput,
  type ConversationThreadToolService,
} from "@stanley2058/lilac-conversation-memory/thread-service";
import { toReplyChainMessage } from "@stanley2058/lilac-surface-discord/request-composition/reply-chain";
import {
  createCoreRequestDelivery,
  createDurableCoreRequestBus,
  createLilacBusRequestDeliveryPublisher,
  createRequestDeadLetters,
  createRequestDeliveryPostCommitObserver,
  type CoreRequestOutputMetadata,
} from "@stanley2058/lilac-request-delivery";
import { createDiscordRequestDelivery } from "@stanley2058/lilac-surface-discord/discord-request-router/publish";
import { ConversationThreadStore } from "@stanley2058/lilac-conversation-memory/thread-store";
import { createConversationThreadEmbeddingAdapterResolver } from "@stanley2058/lilac-conversation-memory/thread-embedding";
import {
  startConversationThreadMaterializer,
  type ConversationThreadMaterializer,
} from "@stanley2058/lilac-conversation-memory/thread-materializer-worker";
import {
  startConversationThreadSummarizationWorker,
  startConversationThreadWorker,
  ConversationThreadSummarizationRuntimeError,
  ConversationThreadSummarizationTransportError,
  type ConversationThreadSummarizationRunner,
} from "@stanley2058/lilac-conversation-memory/thread-worker";

import { readGithubAppSecretResult } from "@stanley2058/lilac-surface-github/github-app";

import { SqliteTranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import {
  CoreResourceService,
  ResourceOriginAdapterRegistry,
} from "@stanley2058/lilac-transcript/resource";
import { createDiscordEventDeadLetters } from "@stanley2058/lilac-surface-discord/discord-request-router/dead-letters";
import { hasFinishedHeartbeatWake } from "../heartbeat/heartbeat-history";
import { startHeartbeatServiceResult } from "../heartbeat/heartbeat-service";

import { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import { startWorkflowActionResolver } from "@stanley2058/lilac-workflow/workflow-action-resolver";
import { WorkflowProgressProjector } from "@stanley2058/lilac-workflow/workflow-progress-projector";
import { WorkflowEngine } from "@stanley2058/lilac-workflow/workflow-engine";
import { checkWorkflowParser } from "@stanley2058/lilac-workflow/workflow-parser";
import { WorkflowWaitResolver } from "@stanley2058/lilac-workflow/workflow-wait-resolver";
import { WorkflowTriggerScheduler } from "@stanley2058/lilac-workflow/workflow-trigger-scheduler";
import { shouldSuppressRouterForWorkflowReply } from "@stanley2058/lilac-workflow/workflow-router-suppression";
import { WorkflowLiveParentBridge } from "@stanley2058/lilac-workflow/workflow-live-parent-bridge";
import { WorkflowSubagentDispatcher } from "@stanley2058/lilac-workflow/workflow-subagent-dispatcher";

import { createToolServer } from "../tool-server/create-tool-server";
import { resolveConversationThreadSummarizationToolOperation } from "../tool-server/tools/conversation-thread";
import {
  HEARTBEAT_LEVEL2_CALLABLES,
  RequestControlAuthority,
} from "../tool-server/request-control-authority";
import type {
  ToolServerHealthCheck,
  ToolServerHealthProviderResult,
  ToolServerHealthSnapshot,
} from "../tool-server/create-tool-server";
import { createRequestMessageCache } from "../tool-server/request-message-cache";
import {
  projectAuthenticatedRequest,
  type AuthenticatedRequestProjection,
} from "@stanley2058/lilac-surface-contracts/authenticated-request";
import type { AuthenticatedSurfaceOrigin } from "@stanley2058/lilac-surface-contracts/types";
import { SqliteAgentRunJournal } from "@stanley2058/lilac-request-delivery/agent-run-journal";
import { createCoreToolPluginManager, type CoreToolPluginManager } from "../plugins";
import { createDiscordContextReportProvider } from "./discord-context-report";
import { CustomCommandManager } from "@stanley2058/lilac-utils/custom-command-manager";
import { createCoreConfigValidationLog, handleCoreConfigWatchEvent } from "./core-config-watch";
import { publishConfigSchemas } from "./config-schemas";
import {
  captureRuntimeError,
  formatRuntimeErrorForLog,
  projectCapturedRuntimeError,
  safeRuntimeErrorText,
} from "@stanley2058/lilac-utils/runtime-error-format";

import type { SurfaceRuntimeRegistry } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import { resolveAuthenticatedRequestSafetyMode } from "@stanley2058/lilac-surface-contracts/builtin-surface-protocols";
import type { SurfacePrincipal } from "@stanley2058/lilac-surface-contracts/types";
import { composeBuiltinSurfaceRuntimes } from "./compose-builtin-surface-runtimes";
import { ConfigFiles } from "./config-files";
import { createCoreBlobStore, type CoreBlobStoreCreateError } from "./create-core-blob-store";
import { SqliteQuestionStore } from "@stanley2058/lilac-request-delivery/question-store";
import { QuestionService } from "@stanley2058/lilac-request-delivery/question-service";
import {
  adaptToolResultArtifactStoreInitToHost,
  createToolResultArtifactStore,
} from "@stanley2058/lilac-tool-results/core-artifact-store";
import {
  AttachmentOutputLifecycleError,
  type AttachmentOutputLifecycle,
} from "../tools/attachment-output-lifecycle";
import {
  createEmptyMcpConfig,
  createMcpRegistryResult,
  McpOAuthCallbackService,
  McpOAuthProviderService,
  readMcpConfigFile,
  rethrowPanic,
  resolveMcpConfigPath,
  resolveMcpOAuthCallbackUrl,
  createMcpOAuthControl,
  type McpOAuthCallbackListenerStatus,
  type McpRegistryOptionsInvalid,
  type UniversalMcpConfig,
} from "@stanley2058/lilac-mcp";
import {
  openCoreDurableStoresInStartupOrder,
  recoverCoreDurableStores,
} from "./core-durable-stores";
import { createRequestPipeline, DEFAULT_HARD_SHUTDOWN_DEADLINE_MS } from "./request-pipeline";
import {
  RequestPipelineStartFailed,
  startRequestPipeline,
  type RequestPipelineParts,
} from "./request-pipeline-start";
import {
  retainResidualRouter,
  selectCoreRuntimeStopPass,
  stopRequestPipeline,
} from "./request-pipeline-stop";
import {
  type CoreEventBusResources,
  type CoreEventBusSetupError,
  CoreEventBusSetupFailed,
  type CoreEventBusSetupOutcome,
  adaptCoreEventBusCleanupResultToHost,
  captureCoreEventBusCleanup,
  setupCoreEventBusResources,
} from "./core-event-bus";
import { createCoreRuntimeCleanupSupervisor } from "./core-runtime-cleanup";
import { createRedisHealthPing } from "./redis-health-ping";
import {
  DiscordContextReportFailed,
  type DiscordContextReportProvider,
} from "@stanley2058/lilac-surface-discord/discord-context-command";

export function resolveRequestCapabilityIdentity(input: {
  readonly requestClient: string;
  readonly sessionId: string;
  readonly safetyMode: "trusted" | "restricted";
  readonly authenticatedOrigin?: AuthenticatedSurfaceOrigin;
  readonly cachedRequest?: AuthenticatedRequestProjection;
}): {
  readonly principal: SurfacePrincipal | null;
  readonly authenticatedOrigin: AuthenticatedSurfaceOrigin | null;
  readonly safetyMode: "trusted" | "restricted";
} {
  const proposedOrigin = input.authenticatedOrigin ?? null;
  const cachedOrigin = input.cachedRequest?.authenticatedOrigin ?? null;
  const cacheMatches =
    input.cachedRequest !== undefined &&
    input.cachedRequest.requestClient === input.requestClient &&
    input.cachedRequest.sessionId === input.sessionId &&
    ((cachedOrigin === null && proposedOrigin === null) ||
      (cachedOrigin !== null &&
        proposedOrigin !== null &&
        cachedOrigin.platform === proposedOrigin.platform &&
        cachedOrigin.userId === proposedOrigin.userId &&
        cachedOrigin.sessionRef.channelId === proposedOrigin.sessionRef.channelId));
  const authenticatedOrigin = cacheMatches ? proposedOrigin : null;
  const principal = authenticatedOrigin
    ? {
        platform: authenticatedOrigin.platform,
        userId: authenticatedOrigin.userId,
      }
    : null;
  const safetyMode = input.cachedRequest
    ? resolveAuthenticatedRequestSafetyMode({
        projection: input.cachedRequest,
        assertedSafetyMode: input.safetyMode,
        correlatedAuthority: cacheMatches,
      })
    : "restricted";
  return { principal, authenticatedOrigin, safetyMode };
}

export type CoreRuntime = {
  start(): Promise<CoreRuntimeStartOutcome>;
  stop(priorPanic?: Panic | null, hardDeadlineAtMs?: number): Promise<void>;
  recordUnhandledRejection(reason: Error): void;
};

export class CoreRuntimeCreateFailed extends TaggedError("CoreRuntimeCreateFailed")<{
  readonly cause:
    | Error
    | CoreBlobStoreCreateError
    | CoreEventBusSetupError
    | CustomCommandDiscoveryError
    | McpRegistryOptionsInvalid;
  readonly message: string;
}> {}

export type CoreRuntimeCreateOutcome =
  | {
      readonly kind: "result";
      readonly result: ResultType<CoreRuntime, CoreRuntimeCreateFailed>;
    }
  | { readonly kind: "panic"; readonly panic: Panic };

export class CoreRuntimeStartFailed extends TaggedError("CoreRuntimeStartFailed")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

export type CoreRuntimeStartOutcome =
  | {
      readonly kind: "result";
      readonly result: ResultType<void, CoreRuntimeStartFailed>;
    }
  | { readonly kind: "panic"; readonly panic: Panic };

function pipelineFailure(cause: Error, message = cause.message): RequestPipelineStartFailed {
  return new RequestPipelineStartFailed({ cause, message });
}

function createFailed(
  cause: CoreRuntimeCreateFailed["cause"],
  message = cause.message,
): CoreRuntimeCreateOutcome {
  if (isPanic(cause)) return { kind: "panic", panic: cause };
  return {
    kind: "result",
    result: Result.err(new CoreRuntimeCreateFailed({ cause, message })),
  };
}

function startFailed(cause: Error | undefined, message: string): CoreRuntimeStartOutcome {
  return {
    kind: "result",
    result: Result.err(new CoreRuntimeStartFailed({ cause, message })),
  };
}

export type CoreRuntimeOptions = {
  /** The fs/bash tool root. Default: $LILAC_WORKSPACE_DIR or $DATA_DIR/workspace. */
  cwd?: string;
  toolServerPort?: number;
  /** Prefix for Redis consumer group ids / subscription ids. Default: "core". */
  subscriptionPrefix?: string;
  /** Default: LOG_LEVEL env or "info". */
  logLevel?: LogLevel;
  onUnhealthy?: (snapshot: ToolServerHealthSnapshot) => void | Promise<void>;
  reportFatalError: (error: Error) => void;
  /** Ends a creation that waits, so that it fails and closes what it has opened. */
  stopSignal?: AbortSignal;
};

function rebuildDiscordConversationThreads(
  materializer: ConversationThreadMaterializer,
  getStore: () => ConversationThreadStore | null,
): void {
  const store = getStore();
  if (!store?.isDiscordRebuildPending()) return;
  materializer.markAllDirty();
  void Promise.allSettled([materializer.waitUntilIdle()]).then(([settled]) => {
    // A failed or interrupted rebuild stays pending, so the next start repeats it.
    if (
      settled?.status === "fulfilled" &&
      !materializer.hasIncompleteWork() &&
      getStore() === store
    ) {
      store.completeDiscordRebuild();
    }
  });
}

export function createCoreRuntimeFatalReporter(
  reportFatalError: (error: Error) => void,
): (error: Error) => void {
  const reported = new WeakSet<Error>();
  return (error) => {
    if (reported.has(error)) return;
    reported.add(error);
    reportFatalError(error);
  };
}

export async function superviseDetachedCoreConfigValidation(params: {
  readonly validate: () => Promise<void>;
  readonly reportFatalError: (error: Error) => void;
}): Promise<void> {
  const [settled] = await Promise.allSettled([params.validate()]);
  if (settled.status === "fulfilled") return;
  if (isPanic(settled.reason)) {
    params.reportFatalError(settled.reason);
    return;
  }
  if (settled.reason instanceof Error) {
    params.reportFatalError(settled.reason);
    return;
  }
  params.reportFatalError(
    new Panic({
      message: "Core config validation rejected",
      cause: settled.reason,
    }),
  );
}

type CoreMcpStartupLogger = {
  info(message: string, details: Readonly<Record<string, unknown>>): void;
  warn(message: string, details: Readonly<Record<string, unknown>>): void;
  error(message: string, details: Readonly<Record<string, unknown>>): void;
};

export type CoreMcpStartupOptions = {
  readonly configPath: string;
  readonly providers: { reconcile(config: UniversalMcpConfig): void };
  readonly registry: { init(): Promise<void> };
  readonly callback: { start(): McpOAuthCallbackListenerStatus };
  readonly logger: CoreMcpStartupLogger;
  readonly readConfig?: typeof readMcpConfigFile;
};

export async function startCoreMcpServices(
  options: CoreMcpStartupOptions,
): Promise<{ readonly registryInit: Promise<void> }> {
  let config = createEmptyMcpConfig();
  const configResult = await (options.readConfig ?? readMcpConfigFile)(options.configPath);
  configResult.match({
    ok: (value) => {
      config = value.config;
    },
    err: (error) => {
      options.logger.warn("MCP OAuth providers reconciled to empty configuration", {
        path: options.configPath,
        error: formatTaggedErrorForLog(error).errorMessage,
      });
    },
  });
  options.providers.reconcile(config);

  const callbackStatus = options.callback.start();
  if (callbackStatus.status === "unavailable") {
    options.logger.warn("MCP OAuth callback listener unavailable", callbackStatus);
  } else {
    options.logger.info("MCP OAuth callback listener started", callbackStatus);
  }

  const registryInit = (async () => {
    const initialized = await Result.tryPromise({
      try: () => options.registry.init(),
      catch: (error) => ({ restoreError: () => error }),
    });
    if (initialized.isErr()) {
      const error = initialized.error.restoreError();
      options.logger.error("MCP registry background initialization failed", {
        path: options.configPath,
        error: errorMessage(error),
      });
      rethrowPanic(error);
    }
  })();

  return { registryInit };
}

function subId(prefix: string, name: string): string {
  return `${prefix}:${name}`;
}

function runtimeFsDenyPaths(): readonly string[] {
  const home = process.env.HOME;
  return [
    path.resolve(env.dataDir, "secret"),
    requestedSecretsDir(env.dataDir),
    path.resolve(env.dataDir, "tool-results"),
    ...(home ? [path.join(home, ".ssh"), path.join(home, ".aws"), path.join(home, ".gnupg")] : []),
  ];
}

export async function createCoreRuntime(
  opts: CoreRuntimeOptions,
): Promise<CoreRuntimeCreateOutcome> {
  const logger = createLogger({
    logLevel: opts.logLevel,
    module: "core-runtime",
  });
  const blobStorageLogger = createLogger({
    logLevel: opts.logLevel,
    module: "blob-storage",
  });
  const requestDeliveryLogger = createLogger({
    logLevel: opts.logLevel,
    module: "request-delivery",
  });

  const subscriptionPrefix = opts.subscriptionPrefix ?? "core";
  const cwd =
    opts.cwd ??
    process.env.LILAC_WORKSPACE_DIR ??
    path.resolve(process.cwd(), env.dataDir, "workspace");
  const toolServerPort = opts.toolServerPort ?? Number(env.toolServer.port ?? 8080);
  const reportFatalError = createCoreRuntimeFatalReporter(opts.reportFatalError);

  logger.info("Core runtime init", {
    cwd,
    toolServerPort,
    subscriptionPrefix,
  });

  // Opening and recovering the stores changes workflow runs, and without the parser every run fails.
  const parser = checkWorkflowParser();
  if (parser.isErr()) {
    logger.error("Workflow parser is unavailable", { errorMessage: parser.error });
    return createFailed(new Error(parser.error));
  }

  const loadedCoreConfig = (
    await Result.tryPromise({
      try: async () => {
        await publishConfigSchemas(env.dataDir);
        return getCoreConfig();
      },
      catch: captureRuntimeError,
    })
  ).mapError((captured) =>
    projectCapturedRuntimeError(captured, "Core config startup preparation failed"),
  );
  if (loadedCoreConfig.isErr()) return createFailed(loadedCoreConfig.error);
  const initialCoreConfig = loadedCoreConfig.value;
  let currentCoreConfig = initialCoreConfig;
  const operatorTokenSha256 = process.env.LILAC_OPERATOR_TOKEN_SHA256;
  const nativeEnabled = initialCoreConfig.surface.native.enabled || Boolean(operatorTokenSha256);
  const discordEnabled =
    !nativeEnabled || Boolean(process.env[initialCoreConfig.surface.discord.tokenEnv]);
  const syncTelemetryConfig = (config: typeof initialCoreConfig): void => {
    const enabledSurfaces: string[] = [];
    if (discordEnabled) enabledSurfaces.push("discord");
    if (nativeEnabled) enabledSurfaces.push("native");
    if (env.github.webhookSecret) enabledSurfaces.push("github");
    configureTelemetry({
      errors: config.telemetry.errors,
      usage: config.telemetry.usage,
      dataDir: env.dataDir,
      disabled: env.telemetry.disabled,
      envSnapshot: {
        surfaces: enabledSurfaces,
        blobBackend: config.blobStorage.kind,
      },
    });
  };
  syncTelemetryConfig(initialCoreConfig);
  const pipeline = createRequestPipeline();
  const publications = new AbortController();
  let nativeInstallation: NativeInstallation | null = null;
  let nativeConversationPlanner: ConversationThreadToolService | undefined;
  let activeTranscriptRetention = initialCoreConfig.agent.transcriptRetention;
  const createdBlobStore = await createCoreBlobStore({
    config: initialCoreConfig.blobStorage,
    dataDir: env.dataDir,
    logger: blobStorageLogger,
  });
  if (createdBlobStore.isErr()) return createFailed(createdBlobStore.error);
  const initialBlobStore = createdBlobStore.value;
  let blobStore: BlobStore | null = initialBlobStore;
  let requestDeliveryStore: ReturnType<typeof createCoreRequestDelivery>["store"] | null = null;
  let agentRunJournal: SqliteAgentRunJournal | null = null;
  let questionStore: SqliteQuestionStore | null = null;
  let jobStore: SqliteJobStore | null = null;
  let scheduleStore: SqliteScheduleStore | null = null;
  let durableWorkflowStore: DurableWorkflowStore | null = null;
  let transcriptStore: SqliteTranscriptStore | null = null;
  let discordSearchStore: DiscordSearchStore | null = null;
  let discordSurfaceStore: DiscordSurfaceStore | null = null;
  let conversationThreadSearchPool: ConversationThreadSearchPool | null = null;
  let conversationThreadStore: ConversationThreadStore | null = null;
  let discoveryService: DiscoveryService | null = null;

  async function finishCoreRuntimeCreateFailure(
    outcome: CoreRuntimeCreateOutcome,
    eventBusResources: CoreEventBusResources | null = null,
  ): Promise<CoreRuntimeCreateOutcome> {
    const priorPanic = outcome.kind === "panic" ? outcome.panic : null;
    const cleanup = createCoreRuntimeCleanupSupervisor(priorPanic);
    if (eventBusResources) {
      await cleanup.run("eventBus.setup.close", async () => {
        adaptCoreEventBusCleanupResultToHost(
          await captureCoreEventBusCleanup({
            redis: eventBusResources.redis,
            raw: eventBusResources.raw,
            bus: eventBusResources.bus,
          }),
        );
      });
    }
    await cleanup.run(
      "agentRunJournal.createFailure.close",
      agentRunJournal
        ? async () => {
            agentRunJournal?.close();
            agentRunJournal = null;
          }
        : undefined,
    );
    await cleanup.run(
      "jobStore.createFailure.close",
      jobStore
        ? async () => {
            jobStore?.close();
            jobStore = null;
          }
        : undefined,
    );
    await cleanup.run(
      "scheduleStore.createFailure.close",
      scheduleStore
        ? async () => {
            scheduleStore?.close();
            scheduleStore = null;
          }
        : undefined,
    );
    await cleanup.run(
      "questionStore.createFailure.close",
      questionStore
        ? async () => {
            questionStore?.close();
            questionStore = null;
          }
        : undefined,
    );
    await cleanup.run(
      "requestDeliveryStore.createFailure.close",
      requestDeliveryStore
        ? async () => {
            requestDeliveryStore?.close();
            requestDeliveryStore = null;
          }
        : undefined,
    );
    await cleanup.run("discoveryService.createFailure.close", async () => {
      discoveryService?.close();
      discoveryService = null;
    });
    await cleanup.run("nativeInstallation.createFailure.close", async () => {
      nativeInstallation?.database.close();
      nativeInstallation = null;
    });
    await cleanup.run("conversationThreadStore.createFailure.close", async () => {
      conversationThreadSearchPool?.close();
      conversationThreadSearchPool = null;
      conversationThreadStore?.close();
      conversationThreadStore = null;
    });
    await cleanup.run("discordSurfaceStore.createFailure.close", async () => {
      discordSurfaceStore?.close();
      discordSurfaceStore = null;
    });
    await cleanup.run("discordSearchStore.createFailure.close", async () => {
      discordSearchStore?.close();
      discordSearchStore = null;
    });
    await cleanup.run("transcriptStore.createFailure.close", async () => {
      transcriptStore?.close();
      transcriptStore = null;
    });
    await cleanup.run("durableWorkflowStore.createFailure.close", async () => {
      durableWorkflowStore?.close();
      durableWorkflowStore = null;
    });
    const ownedBlobStore = blobStore;
    blobStore = null;
    if (ownedBlobStore) {
      await cleanup.run("blobStore.createFailure.close.panic", async () => {
        const closed = await ownedBlobStore.close({
          deadlineAtMs: Date.now() + 1_000,
        });
        closed.match({
          ok: () => undefined,
          err: (error) => cleanup.record("blobStore.createFailure.close", error),
        });
      });
    }
    for (const failure of cleanup.failures) {
      logger.error("Core runtime create cleanup failed", {
        label: failure.label,
        error: failure.error,
        panic: failure.panic,
      });
    }
    if (priorPanic) return outcome;
    const cleanupPanic = cleanup.panics[0];
    return cleanupPanic ? { kind: "panic", panic: cleanupPanic } : outcome;
  }

  const requestDeliveryCreation = (
    await Result.tryPromise({
      try: async () => {
        await fs.mkdir(env.dataDir, { recursive: true });
        return createCoreRequestDelivery({
          dbPath: path.join(env.dataDir, "request-delivery.db"),
          blobStore: initialBlobStore,
          logger: requestDeliveryLogger,
          inputBlobRetained: (objectId) =>
            transcriptStore
              ? transcriptStore.readCoreOwnedBlob(objectId).map((blob) => blob !== null)
              : Result.err(new Error("Transcript ownership is unavailable during input cleanup")),
          activity: {
            requestStarted: (id) => adapter.presence.requestStarted(id),
            requestSettled: (id) => adapter.presence.requestSettled(id),
          },
        });
      },
      catch: captureRuntimeError,
    })
  ).mapError((captured) =>
    projectCapturedRuntimeError(captured, "Core request delivery store creation failed"),
  );
  if (requestDeliveryCreation.isErr()) {
    return finishCoreRuntimeCreateFailure(createFailed(requestDeliveryCreation.error));
  }
  const requestDeliveryCoordinator = requestDeliveryCreation.value.coordinator;
  const activeRequestDeliveryStore = requestDeliveryCreation.value.store;
  requestDeliveryStore = activeRequestDeliveryStore;
  const journalCreation = Result.try({
    try: () =>
      new SqliteAgentRunJournal({
        dbPath: path.join(env.dataDir, "request-delivery.db"),
      }),
    catch: captureRuntimeError,
  }).mapError((captured) =>
    projectCapturedRuntimeError(captured, "Agent run journal creation failed"),
  );
  // Running without the journal would restart and prune the runs that its old checkpoints hold.
  if (journalCreation.isErr()) {
    return finishCoreRuntimeCreateFailure(createFailed(journalCreation.error));
  }
  agentRunJournal = journalCreation.value;
  const jobServiceCreation = Result.try({
    try: () => {
      const store = new SqliteJobStore({ dbPath: path.join(env.dataDir, "background-jobs.db") });
      jobStore = store;
      return new JobService({
        store,
        logDir: path.join(env.dataDir, "background-jobs"),
        reportPanic: reportFatalError,
        unfinishedRequestIds: () => activeRequestDeliveryStore.listUnfinishedRequestIds(),
      });
    },
    catch: captureRuntimeError,
  }).mapError((captured) =>
    projectCapturedRuntimeError(captured, "Background job store creation failed"),
  );
  if (jobServiceCreation.isErr()) {
    return finishCoreRuntimeCreateFailure(
      createFailed(jobServiceCreation.error, "Background job store creation failed"),
    );
  }
  pipeline.jobs = jobServiceCreation.value;
  // Runs before the agent runner so recovered requests see their jobs as lost.
  pipeline.jobs.reconcileAfterRestart();
  const scheduleServiceCreation = Result.try({
    try: () => {
      const store = new SqliteScheduleStore({ dbPath: path.join(env.dataDir, "schedules.db") });
      scheduleStore = store;
      return new ScheduleService({
        store,
        runCheck: runScheduleCheck,
        reportPanic: reportFatalError,
      });
    },
    catch: captureRuntimeError,
  }).mapError((captured) =>
    projectCapturedRuntimeError(captured, "Schedule store creation failed"),
  );
  if (scheduleServiceCreation.isErr()) {
    return finishCoreRuntimeCreateFailure(
      createFailed(scheduleServiceCreation.error, "Schedule store creation failed"),
    );
  }
  pipeline.schedules = scheduleServiceCreation.value;
  const questionStoreCreation = Result.try({
    try: () =>
      new SqliteQuestionStore({
        dbPath: path.join(env.dataDir, "request-delivery.db"),
      }),
    catch: captureRuntimeError,
  }).mapError((captured) =>
    projectCapturedRuntimeError(captured, "Question store creation failed"),
  );
  if (questionStoreCreation.isErr()) {
    return finishCoreRuntimeCreateFailure(
      createFailed(questionStoreCreation.error, "Question store creation failed"),
    );
  }
  questionStore = questionStoreCreation.value;
  const durableStoresCreated = Result.try({
    try: () => {
      const discordSearchDbPath = resolveDiscordSearchDbPath();
      const discordSurfaceDbPath = resolveDiscordDbPath(initialCoreConfig);
      openCoreDurableStoresInStartupOrder({
        openTranscript: () => {
          transcriptStore = new SqliteTranscriptStore(
            resolveTranscriptDbPath(),
            undefined,
            undefined,
            {
              deferStartupRecovery: true,
              getRetention: () => activeTranscriptRetention,
            },
          );
        },
        openDiscordSearch: () => {
          discordSearchStore = new DiscordSearchStore(discordSearchDbPath);
        },
        openDiscordSurface: () => {
          discordSurfaceStore = new DiscordSurfaceStore(discordSurfaceDbPath);
        },
        openConversationThread: () => {
          conversationThreadStore = new ConversationThreadStore(discordSearchDbPath, {
            surfaceDbPath: discordSurfaceDbPath,
            mainAgentUserNames: [initialCoreConfig.surface.discord.botName],
          });
        },
        openDiscovery: () => {
          discoveryService = new DiscoveryService({
            dbPath: resolveDiscoveryDbPath(),
            dataDir: env.dataDir,
            discordSearchStore: discordSearchStore ?? undefined,
            transcriptStore: transcriptStore ?? undefined,
            getConfig: () => getCoreConfig(),
          });
        },
        openWorkflow: () => {
          durableWorkflowStore = new DurableWorkflowStore();
        },
      });
      recoverCoreDurableStores({ transcriptStore, workflowStore: durableWorkflowStore });
    },
    catch: captureRuntimeError,
  }).mapError((captured) =>
    projectCapturedRuntimeError(captured, "Core durable store preflight failed"),
  );
  if (durableStoresCreated.isErr()) {
    return finishCoreRuntimeCreateFailure(createFailed(durableStoresCreated.error));
  }
  const requestDeliveryPostCommitObserver = createRequestDeliveryPostCommitObserver({
    observeTransportCommit: (requestDeliveryId, streamId) =>
      requestDeliveryCoordinator.observeTransportCommit(requestDeliveryId, streamId),
  });
  const agentRunnerSubscriptionId = subId(subscriptionPrefix, "agent-runner");
  const requestDeadLetters = createRequestDeadLetters({
    store: requestDeliveryCreation.value.store,
    coordinator: requestDeliveryCoordinator,
    runnerSubscriptionId: agentRunnerSubscriptionId,
    logger: requestDeliveryLogger,
  });

  const routerSubscriptionId = subId(subscriptionPrefix, "router");
  const discordEventDeadLetters = createDiscordEventDeadLetters({ routerSubscriptionId });

  const redisUrl = env.redisUrl;
  let eventBusSetup: CoreEventBusSetupOutcome;
  if (!redisUrl) {
    logger.error("Missing REDIS_URL env var (required)");
    eventBusSetup = {
      kind: "result",
      result: Result.err(
        new CoreEventBusSetupFailed({
          operation: "read-config",
          cause: undefined,
          message: "REDIS_URL must be set",
        }),
      ),
    };
  } else {
    eventBusSetup = await setupCoreEventBusResources({
      redisUrl,
      cwd,
      dataDir: env.dataDir,
      evidenceBlobStore: initialBlobStore,
      logger,
      reportFatalError,
      postCommitObserver: requestDeliveryPostCommitObserver,
      settleDeadLetter: (record, entry) =>
        record.source.topic === "evt.adapter"
          ? discordEventDeadLetters.settle(record)
          : requestDeadLetters.settle(record, entry),
      ...(opts.stopSignal ? { stopSignal: opts.stopSignal } : {}),
    });
  }
  if (eventBusSetup.kind === "panic") {
    return finishCoreRuntimeCreateFailure(eventBusSetup);
  }
  const eventBusResult = eventBusSetup.result;
  if (eventBusResult.isErr()) {
    return finishCoreRuntimeCreateFailure(createFailed(eventBusResult.error));
  }
  const eventBusResources = eventBusResult.value;
  const { redis, raw, bus, canonicalWorkspaceRoot } = eventBusResources;

  const customCommandManager = new CustomCommandManager(env.dataDir);
  const customCommandsInitialized = await customCommandManager.init();
  if (customCommandsInitialized.isErr()) {
    return finishCoreRuntimeCreateFailure(
      createFailed(customCommandsInitialized.error),
      eventBusResources,
    );
  }
  const customCommands = customCommandManager;
  const loadedCustomCommands = customCommands.list();
  const customCommandWarnings = customCommands.listWarnings();
  logger.debug("custom commands initialized", {
    dataDir: env.dataDir,
    commandsDir: resolveCustomCommandsDir(env.dataDir),
    discoveredCount: loadedCustomCommands.length + customCommandWarnings.length,
    loadedCount: loadedCustomCommands.length,
    warningCount: customCommandWarnings.length,
    loadedNames: loadedCustomCommands.map((command) => command.def.name),
  });
  for (const warning of customCommandWarnings) {
    logger.warn("custom command skipped", { warning });
  }

  let contextReportProvider: DiscordContextReportProvider | null = null;
  const buildContextReport: DiscordContextReportProvider = (request) => {
    const provider = contextReportProvider;
    return provider
      ? provider(request)
      : Promise.resolve(
          Result.err(
            new DiscordContextReportFailed({
              stage: "tools",
              message: "Context reporting is not ready yet",
            }),
          ),
        );
  };
  const adapter = new DiscordAdapter({
    customCommands,
    contextReport: buildContextReport,
    cancelMessage: (message) => pipeline.router?.cancelMessage(message),
    reportFatalPanic: reportFatalError,
  });
  const githubAdapter = new GithubAdapter();
  const discordEventSource = createDescriptorBoundSurfaceEventSource("discord", adapter);
  let discordSearchService: DiscordSearchService | null = null;

  let started = false;

  let conversationThreadSummarizationStopping = false;

  const requestControlAuthority = new RequestControlAuthority();
  const mcpConfigPath = resolveMcpConfigPath({ dataDir: env.dataDir });
  const mcpOAuthCallbackUrl = resolveMcpOAuthCallbackUrl(initialCoreConfig.surface.native);
  const mcpOAuthProviders = new McpOAuthProviderService({
    dataDir: env.dataDir,
    configBaseDir: path.dirname(mcpConfigPath),
    redirectUrl: mcpOAuthCallbackUrl,
  });
  const mcpOAuthCallback = new McpOAuthCallbackService({
    providers: mcpOAuthProviders,
    callbackUrl: mcpOAuthCallbackUrl,
    listener: !initialCoreConfig.surface.native.enabled,
    // New tokens take effect without a manual MCP reload.
    onAuthorized: (serverId) => void reloadAuthorizedMcpServer(serverId),
  });
  async function reloadAuthorizedMcpServer(serverId: string): Promise<void> {
    const reloaded = await Result.tryPromise({
      try: () => mcpRegistry.reload(serverId),
      catch: captureError,
    });
    reloaded.match({
      err: ({ cause }) => reportFatalError(cause),
      ok: (outcome) =>
        outcome.match({
          ok: () => undefined,
          err: (error) =>
            logger.warn("MCP reload after OAuth failed", {
              serverId,
              ...formatTaggedErrorForLog(error),
            }),
        }),
    });
  }

  const mcpOAuthControl = createMcpOAuthControl({
    configPath: mcpConfigPath,
    callbackUrl: mcpOAuthCallbackUrl,
    providers: mcpOAuthProviders,
    callback: mcpOAuthCallback,
  });
  const mcpRegistryCreated = createMcpRegistryResult({
    configPath: mcpConfigPath,
    onRecoveryEvent: (event) => {
      if (event.event === "exhausted") {
        logger.error("MCP recovery exhausted", event);
        return;
      }
      logger.info("MCP recovery", event);
    },
    reportFatalError,
    dependencies: {
      createAuthProvider: ({ server }) => mcpOAuthProviders.getProviderForDefinition(server),
    },
  });
  if (mcpRegistryCreated.isErr()) {
    return finishCoreRuntimeCreateFailure(
      createFailed(mcpRegistryCreated.error),
      eventBusResources,
    );
  }
  const mcpRegistry = mcpRegistryCreated.value;
  let runtimeFullyStarted = false;
  let routerSubscriptionHealthy = true;
  let mcpRegistryInitPromise: Promise<void> | null = null;
  let coreConfigWatcher: FSWatcher | null = null;
  let coreConfigValidationTimer: ReturnType<typeof setTimeout> | null = null;
  const coreConfigValidationLog = createCoreConfigValidationLog({
    configPath: resolveCoreConfigPath,
    logger,
    readParserVersion: readCoreConfigParserVersion,
  });

  async function maintainMcpFiles(): Promise<void> {
    const unfinished = requestDeliveryStore?.listUnfinishedRequestIds();
    await unfinished?.match({
      ok: (runningRequestIds) => sweepMcpFiles({ runningRequestIds }),
      err: async (error) =>
        logger.warn("Files of MCP tools were not swept", formatTaggedErrorForLog(error)),
    });
  }

  async function readCoreConfigParserVersion(configPath: string): Promise<number | "unknown"> {
    const loaded = (
      await Result.tryPromise({
        try: async (): Promise<number | "unknown"> => {
          const version = readCoreConfigVersionResult(
            Bun.YAML.parse(await fs.readFile(configPath, "utf8")),
          );
          return version.unwrapOr("unknown");
        },
        catch: captureRuntimeError,
      })
    ).mapError((captured) =>
      projectCapturedRuntimeError(captured, "Core config version read failed"),
    );
    if (loaded.isErr()) {
      if (isPanic(loaded.error)) throw loaded.error;
      return "unknown";
    }
    return loaded.value;
  }

  const redisHealthPing = createRedisHealthPing(redis);

  async function probeRedisHealth(): Promise<{
    ok: boolean;
    durationMs: number;
    error?: string;
  }> {
    const startedAt = Date.now();
    const pinged = (
      await Result.tryPromise({ try: () => redisHealthPing.ping(), catch: captureRuntimeError })
    ).mapError((captured) => projectCapturedRuntimeError(captured, "Redis health probe failed"));
    if (pinged.isErr()) {
      const error = pinged.error;
      if (isPanic(error)) throw error;
      return {
        ok: false,
        durationMs: Date.now() - startedAt,
        error: errorMessage(error),
      };
    }
    return { ok: true, durationMs: Date.now() - startedAt };
  }

  async function getRuntimeHealthReport(
    options: { includeMemoryDiagnostics?: boolean } = {},
  ): Promise<ToolServerHealthProviderResult> {
    const now = Date.now();
    const checks: ToolServerHealthCheck[] = [
      {
        name: "runtime.started",
        ok: runtimeFullyStarted,
        impact: "ready",
        reason: runtimeFullyStarted ? undefined : "core runtime has not completed startup",
      },
      {
        name: "runtime.router-subscriptions",
        ok: !started || routerSubscriptionHealthy,
        impact: "live",
        reason:
          !started || routerSubscriptionHealthy
            ? undefined
            : "Discord request router subscriptions terminated unexpectedly",
      },
    ];

    const surfaceInfo: Record<string, object> = {};
    const surfaceMemoryDiagnostics: Record<string, object> = {};
    for (const descriptor of pipeline.surfaces?.entries() ?? []) {
      if (!descriptor.health) continue;
      const contribution = await descriptor.health.getContribution({
        now,
        runtimeFullyStarted,
        includeMemoryDiagnostics: options.includeMemoryDiagnostics === true,
      });
      checks.push(...contribution.checks);
      surfaceInfo[descriptor.platform] = contribution.info;
      if (contribution.memoryDiagnostics) {
        surfaceMemoryDiagnostics[descriptor.platform] = contribution.memoryDiagnostics;
      }
    }

    const redisHealth = await probeRedisHealth();
    checks.push({
      name: "redis.ping",
      ok: redisHealth.ok,
      impact: "live",
      reason: redisHealth.ok ? undefined : redisHealth.error,
      details: redisHealth,
    });

    const workerMemory = {
      searchPool: conversationThreadSearchPool?.getMemoryDiagnostics() ?? [],
      materializer: pipeline.threadMaterializer?.getMemoryDiagnostics() ?? null,
      summarization: pipeline.summarizationWorker?.getMemoryDiagnostics() ?? null,
    };

    return {
      checks,
      ...(options.includeMemoryDiagnostics
        ? {
            memoryDiagnostics: {
              ...surfaceMemoryDiagnostics,
              openObserve: getOpenObserveDiagnostics(),
              telemetry: getTelemetryDiagnostics(),
              workers: workerMemory,
            },
          }
        : {}),
      info: {
        runtime: {
          started,
          runtimeFullyStarted,
          mcpRegistryInitPending: mcpRegistryInitPromise !== null,
          mcpOAuthCallback: mcpOAuthCallback.getStatus(),
          workers: workerMemory,
        },
        ...surfaceInfo,
        redis: redisHealth,
      },
    };
  }

  async function validateCoreConfigOnChange(reason: "watch"): Promise<void> {
    const loaded = (
      await Result.tryPromise({
        try: () => getCoreConfig({ forceReload: true }),
        catch: captureRuntimeError,
      })
    ).mapError((captured) => projectCapturedRuntimeError(captured, "Core config reload failed"));
    if (loaded.isErr()) {
      const error = loaded.error;
      if (isPanic(error)) throw error;
      await coreConfigValidationLog.failed(reason, error);
    } else {
      const config = loaded.value;
      activeTranscriptRetention = config.agent.transcriptRetention;
      currentCoreConfig = config;
      syncTelemetryConfig(config);
      await pipeline.native?.updateCatalog();
      coreConfigValidationLog.succeeded(reason, config.configVersion);
      if (discordEnabled) await adapter.refreshCoreConfig();
      await pipeline.toolServer?.reload();
      pipeline.threadMaterializer?.invalidate();
    }
  }

  function scheduleCoreConfigValidation(reason: "watch"): void {
    if (coreConfigValidationTimer) {
      clearTimeout(coreConfigValidationTimer);
    }

    coreConfigValidationTimer = setTimeout(() => {
      coreConfigValidationTimer = null;
      void superviseDetachedCoreConfigValidation({
        validate: () => validateCoreConfigOnChange(reason),
        reportFatalError,
      });
    }, 200);
  }

  async function startCoreConfigWatcher(): Promise<void> {
    const configPath = resolveCoreConfigPath();
    const configDir = path.dirname(configPath);
    const configFileName = path.basename(configPath);

    const startedWatcher = (
      await Result.tryPromise({
        try: async () => {
          const watchState = {
            lastContent: await fs.readFile(configPath, "utf8"),
          };
          coreConfigWatcher = watch(configDir, (eventType, filename) => {
            void handleCoreConfigWatchEvent({
              configPath,
              configFileName,
              eventType,
              filename,
              state: watchState,
              logger,
              scheduleValidation: scheduleCoreConfigValidation,
            });
          });

          coreConfigWatcher.on("error", (error: Error) => {
            logger.warn("core-config watcher error", {
              path: configPath,
              error: safeRuntimeErrorText(error, "Opaque core-config watcher failure"),
            });
          });

          logger.debug("Core config hot-reload validator started", {
            path: configPath,
            parserVersion: await readCoreConfigParserVersion(configPath),
          });
        },
        catch: captureRuntimeError,
      })
    ).mapError((captured) =>
      projectCapturedRuntimeError(captured, "Core config watcher startup failed"),
    );
    if (startedWatcher.isErr()) {
      if (isPanic(startedWatcher.error)) throw startedWatcher.error;
      disableCoreConfigWatcher(configPath, startedWatcher.error);
    }
  }

  function disableCoreConfigWatcher(configPath: string, error: Error): void {
    logger.warn("Core config hot-reload validator disabled", {
      path: configPath,
      ...formatRuntimeErrorForLog(error, "Core config watcher startup failed"),
    });
    coreConfigWatcher = null;
  }

  function stopCoreConfigWatcher(): void {
    if (coreConfigValidationTimer) {
      clearTimeout(coreConfigValidationTimer);
      coreConfigValidationTimer = null;
    }
    coreConfigWatcher?.close();
    coreConfigWatcher = null;
  }

  async function start(): Promise<CoreRuntimeStartOutcome> {
    if (started) return { kind: "result", result: Result.ok(undefined) };
    started = true;
    pipeline.fullCleanupPending = true;
    routerSubscriptionHealthy = true;
    conversationThreadSummarizationStopping = false;
    // Core also starts without it, because each later call tries again.
    void checkLocalRunner();

    const startup = (
      await Result.tryPromise({
        try: async (): Promise<CoreRuntimeStartOutcome> => {
          const activeBlobStore = blobStore;
          if (!activeBlobStore) {
            return startFailed(
              undefined,
              "Core runtime cannot restart after its blob store has closed",
            );
          }
          const startupConfig = initialCoreConfig;
          const activeDurableWorkflowStore = durableWorkflowStore;
          const activeTranscriptStore = transcriptStore;
          const activeDiscordSearchStore = discordSearchStore;
          const activeDiscordSurfaceStore = discordSurfaceStore;
          const activeConversationThreadStore = conversationThreadStore;
          if (
            !activeDurableWorkflowStore ||
            !activeTranscriptStore ||
            !activeDiscordSearchStore ||
            !activeDiscordSurfaceStore ||
            !activeConversationThreadStore ||
            !discoveryService
          ) {
            return startFailed(
              undefined,
              "Core runtime cannot restart after its durable stores have closed",
            );
          }
          const requestDeliveryPublisher = createLilacBusRequestDeliveryPublisher(bus);
          // Its publications end with their run, so it repeats them itself.
          const engineBus = createDurableCoreRequestBus({
            transportBus: bus,
            coordinator: requestDeliveryCoordinator,
            publisher: requestDeliveryPublisher,
          });
          const durableBus = repeatPublications(engineBus, publications.signal);
          const discordRequestDelivery = createDiscordRequestDelivery({
            store: activeRequestDeliveryStore,
            coordinator: requestDeliveryCoordinator,
            publisher: requestDeliveryPublisher,
          });
          const attachmentOutputLifecycle: AttachmentOutputLifecycle = {
            registerOutputHandle(input) {
              if (!input.requestDeliveryId) {
                return Result.err(
                  new AttachmentOutputLifecycleError({
                    message: "Attachment output registration requires requestDeliveryId",
                  }),
                );
              }
              return requestDeliveryCoordinator
                .registerOutputHandle({
                  requestDeliveryId: input.requestDeliveryId,
                  handle: input.handle,
                  metadata: {
                    mimeType: input.mimeType,
                    ...(input.filename ? { filename: input.filename } : {}),
                  } satisfies CoreRequestOutputMetadata,
                })
                .map(() => undefined)
                .mapError(
                  (error) =>
                    new AttachmentOutputLifecycleError({
                      message: error.message,
                    }),
                );
            },
          };

          const toolResultArtifacts = createToolResultArtifactStore(
            path.join(env.dataDir, "tool-results"),
            activeBlobStore,
          );
          const resources = new CoreResourceService({
            store: activeTranscriptStore,
            blobStore: activeBlobStore,
            originAdapters: new ResourceOriginAdapterRegistry(
              discordEnabled ? [createDiscordResourceOriginAdapter(adapter)] : [],
            ),
            logger: createLogger({ module: "core-resource" }),
          });
          const discordAdapterOf = (surfaces: SurfaceRuntimeRegistry) =>
            surfaces.entries().find((descriptor) => descriptor.platform === "discord")?.adapter ??
            adapter;
          const getMaxActiveRuns = async () => (await getCoreConfig()).workflows.maxActiveRuns;
          let githubAppCredentialsAvailable = false;
          let pluginManager: CoreToolPluginManager | undefined;
          let conversationThreadTools: ConversationThreadToolService | undefined;

          const parts: RequestPipelineParts = {
            requestDelivery: {
              coordinator: requestDeliveryCoordinator,
              store: activeRequestDeliveryStore,
            },
            publisher: requestDeliveryPublisher,
            deadLetters: requestDeadLetters,
            blobStore: activeBlobStore,
            transcriptStore: activeTranscriptStore,
            workflowStore: activeDurableWorkflowStore,
            journal: () => agentRunJournal,
            maintenance: {
              stores: {
                blobStore: () => blobStore,
                transcriptStore: () => transcriptStore,
                workflowStore: () => durableWorkflowStore,
              },
              sweepRequestedSecrets: async () => {
                await sweepRequestedSecrets(env.dataDir);
              },
              maintainMcpFiles,
            },
            logger,
            requestDeliveryLogger,
            subscriptionId: (name) => subId(subscriptionPrefix, name),
            isStopping: () => !started,
            markUnhealthy: () => {
              routerSubscriptionHealthy = false;
              runtimeFullyStarted = false;
            },
            reportFatalError,
            prepareTools: async () => {
              await removeToolTemporaryFiles();
              await maintainMcpFiles();
              const artifactStoreInit = await toolResultArtifacts.init();
              adaptToolResultArtifactStoreInitToHost(artifactStoreInit);

              const mcpStartup = await startCoreMcpServices({
                configPath: mcpConfigPath,
                providers: mcpOAuthProviders,
                registry: mcpRegistry,
                callback: mcpOAuthCallback,
                logger,
              });
              const registryInitPromise = mcpStartup.registryInit.finally(() => {
                if (mcpRegistryInitPromise === registryInitPromise) mcpRegistryInitPromise = null;
              });
              mcpRegistryInitPromise = registryInitPromise;

              const githubAppSecret = await readGithubAppSecretResult(env.dataDir);
              if (githubAppSecret.isErr()) {
                return Result.err(pipelineFailure(githubAppSecret.error));
              }
              githubAppCredentialsAvailable = githubAppSecret.value !== null;
              return Result.ok(undefined);
            },
            createResources: () => resources,
            ...(nativeEnabled
              ? {
                  createNative: async () => {
                    nativeInstallation = nativeRuntimeResultToHost(
                      await openNativeInstallation({
                        config: startupConfig.surface.native,
                        secrets: { ...env.native, operatorTokenSha256 },
                        dataDir: env.dataDir,
                      }),
                    );
                    return nativeRuntimeResultToHost(
                      await createNativeRuntime({
                        ...(pipeline.jobs ? { jobs: pipeline.jobs } : {}),
                        ...(pipeline.schedules ? { schedules: pipeline.schedules } : {}),
                        installation: nativeInstallation,
                        bus: durableBus,
                        blobs: activeBlobStore,
                        transcript: activeTranscriptStore,
                        resourceAccess: resources,
                        getConfig: () => currentCoreConfig,
                        resolveRunModel: resolveAgentRunModelResult,
                        configFiles: new ConfigFiles({ dataDir: env.dataDir }),
                        dataDir: env.dataDir,
                        workspaceRoot: canonicalWorkspaceRoot,
                        denyPaths: runtimeFsDenyPaths(),
                        subscriptionPrefix,
                        customCommands,
                        mcpRegistry,
                        adapters: {
                          registeredPlatforms: () =>
                            pipeline.surfaces?.adapterResolver().registeredPlatforms() ?? [],
                          resolve: (platform) =>
                            pipeline.surfaces?.adapterResolver().resolve(platform) ?? null,
                        },
                        conversationThreads: () => nativeConversationPlanner,
                        runner: () => pipeline.agentRunner ?? undefined,
                        workflows: activeDurableWorkflowStore,
                        externalHistory: conversationThreadStore ?? undefined,
                        externalOutputs: (requestId) =>
                          requestDeliveryStore!
                            .listOutputsForRequest(requestId)
                            .mapError(() =>
                              nativeFailure("sqlite", "Attachment history is unavailable"),
                            ),
                        deliveryState: (id) =>
                          requestDeliveryStore!
                            .state(id)
                            .map((record) => {
                              if (record.state !== "terminal") return "owned" as const;
                              const kind = record.outcome.kind;
                              if (
                                kind === "completed" ||
                                kind === "cancelled" ||
                                kind === "abandoned"
                              )
                                return kind;
                              return "failed" as const;
                            })
                            .tryRecover((error) =>
                              error._tag === "RequestDeliveryNotFound"
                                ? Result.ok("missing" as const)
                                : Result.err(error),
                            ),
                        reportFatalError,
                        warn: (message, error) => logger.warn(message, { error: error.message }),
                        publishableKey: env.native.clerkPublishableKey,
                        operatorTokenSha256,
                        mcpOAuthCallback,
                        mcpOAuth: mcpOAuthControl,
                      }),
                    );
                  },
                }
              : {}),
            composeSurfaces: () =>
              composeBuiltinSurfaceRuntimes({
                discordAdapter: adapter,
                discordEnabled,
                ...(pipeline.native ? { nativeDescriptor: pipeline.native.descriptor } : {}),
                discordQuestionAnswers: adapter,
                discordMessageRelay: adapter,
                discordRouter: {
                  activeRequest: (sessionId) => pipeline.router?.activeRequest(sessionId),
                  relayAdmission: (relay) =>
                    pipeline.router?.relayAdmission(relay) ?? { kind: "starts", queued: false },
                },
                githubAdapter,
                descriptorBoundDiscordEventSource: discordEventSource,
                discordHealth: createDiscordRuntimeHealthPort(adapter),
                bus: durableBus,
                blobStore: activeBlobStore,
                subscriptionPrefix,
                webhookSecret: env.github.webhookSecret,
                githubAppCredentialsAvailable,
                hasPublishedRequest: (requestDeliveryId) =>
                  requestDeliveryStore!.hasReceipt(requestDeliveryId),
                getTranscriptStore: () => activeTranscriptStore,
                answers: requestDeliveryStore!.answers,
                getConfig: () => getCoreConfig(),
                logger,
                reportFatalError,
              }).mapError((error) => pipelineFailure(error)),
            watchConfig: startCoreConfigWatcher,
            startSearch: async (surfaces) => {
              const surfaceAdapter = discordAdapterOf(surfaces);
              const discordSearchDbPath = resolveDiscordSearchDbPath();
              const discordSurfaceDbPath = resolveDiscordDbPath(startupConfig);
              const conversationThreadEntityMapper = createDiscordEntityMapper({
                cfg: startupConfig,
                store: activeDiscordSurfaceStore,
              });
              const getConversationThreadEmbeddingAdapter =
                createConversationThreadEmbeddingAdapterResolver(() => getCoreConfig());
              pipeline.threadMaterializer = startConversationThreadMaterializer({
                searchDbPath: discordSearchDbPath,
                surfaceDbPath: discordSurfaceDbPath,
              });
              rebuildDiscordConversationThreads(
                pipeline.threadMaterializer,
                () => conversationThreadStore,
              );
              discordSearchService = new DiscordSearchService({
                adapter: surfaceAdapter,
                store: activeDiscordSearchStore,
                onMessagesIndexed(channelId) {
                  pipeline.threadMaterializer?.markDirty({
                    channelId,
                    kind: "topology",
                  });
                },
              });
              const hydrateThreadAttachments: ConversationThreadAttachmentHydrator = async (
                input,
              ) => {
                const hydrated: Awaited<
                  ReturnType<ConversationThreadAttachmentHydrator>
                > extends ResultType<infer Value, ConversationThreadOperationFailed>
                  ? Value
                  : never = [];
                const hydrateNativeAt = async (
                  index: number,
                  ref: Parameters<ConversationThreadAttachmentHydrator>[0]["refs"][number],
                ): Promise<ResultType<typeof hydrated, ConversationThreadOperationFailed>> => {
                  if (!pipeline.native)
                    return Result.err(
                      new ConversationThreadOperationFailed({
                        message: "Native conversation storage is unavailable",
                      }),
                    );
                  const remainingBytes =
                    50 * 1024 * 1024 -
                    hydrated.reduce(
                      (total, item) =>
                        total +
                        item.attachments.reduce(
                          (sum, attachment) => sum + (attachment.data?.byteLength ?? 0),
                          0,
                        ),
                      0,
                    );
                  const result = await pipeline.native.hydrateConversationAttachments(
                    ref,
                    remainingBytes,
                  );
                  if (result.isErr()) return Result.err(result.error);
                  hydrated.push(result.value);
                  return hydrateAt(index + 1);
                };
                const hydrateAt = async (
                  index: number,
                ): Promise<ResultType<typeof hydrated, ConversationThreadOperationFailed>> => {
                  const ref = input.refs[index];
                  if (!ref) return Result.ok(hydrated);
                  if (ref.surface === "native") return hydrateNativeAt(index, ref);
                  const read = await surfaceAdapter.readMsg({
                    platform: "discord",
                    ...ref,
                  });
                  if (read.isErr()) {
                    return Result.err(
                      new ConversationThreadOperationFailed({
                        message: read.error.message,
                      }),
                    );
                  }
                  if (!read.value) {
                    return Result.err(
                      new ConversationThreadOperationFailed({
                        message: `Surface message not found: ${ref.messageId}`,
                      }),
                    );
                  }
                  hydrated.push({
                    ref,
                    attachments: toReplyChainMessage(read.value).attachments,
                  });
                  return await hydrateAt(index + 1);
                };
                return await hydrateAt(0);
              };
              const nativeConversationDbPath = nativeInstallation
                ? path.join(env.dataDir, "native-surface.db")
                : undefined;
              if (nativeConversationDbPath)
                activeConversationThreadStore.attachNativeSource(nativeConversationDbPath);
              conversationThreadSearchPool = new ConversationThreadSearchPool({
                searchDbPath: discordSearchDbPath,
                surfaceDbPath: discordSurfaceDbPath,
                nativeDbPath: nativeConversationDbPath,
                botName: initialCoreConfig.surface.discord.botName,
              });
              const threadService = new ConversationThreadService({
                searchPool: conversationThreadSearchPool,
                store: activeConversationThreadStore,
                getConfig: () => getCoreConfig(),
                getEmbeddingAdapter: getConversationThreadEmbeddingAdapter,
                entityMapper: conversationThreadEntityMapper,
                attachmentHydrator: hydrateThreadAttachments,
              });
              const captureSummarizationRuntimeOperation = async <T>(
                effect: () => Promise<T>,
              ): Promise<ResultType<T, ConversationThreadSummarizationRuntimeError>> => {
                const captured = await Result.tryPromise({
                  try: async () => {
                    return Result.ok(await effect());
                  },
                  catch: captureError,
                });

                if (captured.isErr()) {
                  const cause = captured.error.cause;
                  rethrowPanic(cause);
                  return Result.err(
                    new ConversationThreadSummarizationRuntimeError({
                      cause,
                      message: errorMessage(cause),
                    }),
                  );
                }
                return captured.value;
              };
              const runInProcessSummarization = (
                input: ConversationThreadRunSummarizationInput = {},
              ) =>
                captureSummarizationRuntimeOperation(() => threadService.runSummarization(input));
              pipeline.summarizationWorker = startConversationThreadSummarizationWorker({
                nativeDbPath: nativeConversationDbPath,
                attachmentHydrator: hydrateThreadAttachments,
                searchDbPath: discordSearchDbPath,
                surfaceDbPath: discordSurfaceDbPath,
                adapter: surfaceAdapter,
              });
              const summarizationRunner: ConversationThreadSummarizationRunner = {
                async runSummarization(input) {
                  if (conversationThreadSummarizationStopping) {
                    return Result.err(
                      new ConversationThreadSummarizationTransportError({
                        operation: "stopped",
                        message: "conversation thread summarization is stopping",
                      }),
                    );
                  }
                  const trigger = input?.trigger ?? "manual";
                  const flushed = await captureSummarizationRuntimeOperation(async () => {
                    await pipeline.threadMaterializer?.flush();
                  });
                  const continueRun = () =>
                    input?.dryRun === true || !pipeline.summarizationWorker
                      ? runInProcessSummarization(input)
                      : pipeline.summarizationWorker.runSummarization(input);
                  if (flushed.isErr()) return Result.err(flushed.error);
                  if (conversationThreadSummarizationStopping) {
                    return Result.err(
                      new ConversationThreadSummarizationTransportError({
                        operation: "stopped",
                        message: "conversation thread summarization is stopping",
                      }),
                    );
                  }
                  if (trigger !== "periodic") return continueRun();
                  const config = await captureSummarizationRuntimeOperation(() => getCoreConfig());
                  if (config.isErr()) return Result.err(config.error);
                  const value = config.value;
                  if (value.conversation.thread.summarization.enabled === true) {
                    return continueRun();
                  }
                  return Result.ok({
                    dryRun: false,
                    refreshed: { channels: 0, threads: 0, messages: 0 },
                    eligible: 0,
                    eligibleTotal: 0,
                    eligibility: {
                      summary: 0,
                      embeddingOnly: 0,
                      reasons: {},
                    },
                    cleared: 0,
                    summarized: 0,
                    failed: 0,
                    failures: [],
                    threadIds: [],
                  });
                },
              };
              pipeline.summarizationRunner = summarizationRunner;
              conversationThreadTools = {
                ...createConversationThreadToolService(threadService),
                async runSummarization(input) {
                  const result = await resolveConversationThreadSummarizationToolOperation(
                    summarizationRunner.runSummarization(input),
                  );
                  return adaptToolResultToHost(
                    result.mapError((error) => new Error(error.message)),
                  );
                },
              };
              pipeline.searchIndexer = await startDiscordSearchIndexer({
                eventSource: discordEventSource,
                search: discordSearchService,
                getConfig: () => getCoreConfig(),
                materializer: pipeline.threadMaterializer,
              });

              logger.debug("Discord search indexer started", {
                dbPath: discordSearchDbPath,
              });
            },
            createRequestMessageCache,
            startWorkflowActions: (surfaces, ports) =>
              startWorkflowActionResolver({
                bus: durableBus,
                store: activeDurableWorkflowStore,
                ports,
                subscriptionId: subId(subscriptionPrefix, "workflow-actions"),
                surfaceProtocolResolver: surfaces.protocolResolver(),
                reportFatalError,
              }),
            createWaits: () =>
              new WorkflowWaitResolver({
                bus: durableBus,
                store: activeDurableWorkflowStore,
              }),
            createQuestions: (surfaces) => {
              if (!questionStore) {
                return Result.err(
                  new RequestPipelineStartFailed({
                    cause: undefined,
                    message: "Question store is unavailable",
                  }),
                );
              }
              return Result.ok(
                new QuestionService({
                  store: questionStore,
                  surfaces: surfaces.questionResolver(),
                  logger,
                }),
              );
            },
            createWorkflowProgress: (ports) =>
              new WorkflowProgressProjector({
                bus: durableBus,
                store: activeDurableWorkflowStore,
                ports,
                subscriptionId: subId(subscriptionPrefix, "workflow-progress"),
                reportFatalError,
              }),
            createTriggers: () =>
              new WorkflowTriggerScheduler({
                bus: durableBus,
                store: activeDurableWorkflowStore,
                progressCards: pipeline.workflowProgress ?? undefined,
                getMaxActiveRuns,
                reportFatalPanic: reportFatalError,
              }),
            createLiveParents: () =>
              new WorkflowLiveParentBridge({
                bus: durableBus,
                store: activeDurableWorkflowStore,
                subscriptionId: subId(subscriptionPrefix, "workflow-live-parents"),
                unfinishedRequestIds: () => activeRequestDeliveryStore.listUnfinishedRequestIds(),
                blobStore: activeBlobStore,
                toolResultArtifacts,
                reportFatalError,
              }),
            createSubagentDispatcher: () =>
              WorkflowSubagentDispatcher.create({
                store: activeDurableWorkflowStore,
                dataDir: env.dataDir,
                blobStore: activeBlobStore,
                toolResultArtifacts,
                getMaxActiveRuns,
                onRunCreated: async (run) => {
                  adaptToolResultToHost(
                    await durableBus.publish(lilacEventTypes.EvtWorkflowRunChanged, {
                      runId: run.runId,
                      revisionId: run.revisionId,
                      state: run.state,
                      ts: Date.now(),
                    }),
                  );
                },
                onRunCancelled: async (run, previousState) => {
                  adaptToolResultToHost(
                    await durableBus.publish(lilacEventTypes.EvtWorkflowRunChanged, {
                      runId: run.runId,
                      revisionId: run.revisionId,
                      state: "cancelled",
                      previousState,
                      detail: run.terminalDetail ?? undefined,
                      ts: Date.now(),
                    }),
                  );
                  adaptToolResultToHost(
                    await durableBus.publish(lilacEventTypes.EvtWorkflowResultReady, {
                      runId: run.runId,
                      revisionId: run.revisionId,
                      state: "cancelled",
                      summary: run.terminalDetail ?? undefined,
                      ts: Date.now(),
                    }),
                  );
                },
              }),
            ...(discordEnabled
              ? {
                  startRouter: async (surfaces: SurfaceRuntimeRegistry) =>
                    adaptDiscordRequestRouterStartOutcomeToHost(
                      await startDiscordRequestRouter({
                        adapter: discordAdapterOf(surfaces),
                        bus: durableBus,
                        blobStore: activeBlobStore,
                        resourceRegistry: resources,
                        messageCache: discordSearchStore ?? undefined,
                        requestDelivery: discordRequestDelivery,
                        deadLetters: discordEventDeadLetters,
                        subscriptionId: routerSubscriptionId,
                        customCommands,
                        contextReport: buildContextReport,
                        shouldSuppressAdapterEvent: async ({ evt }) =>
                          shouldSuppressRouterForWorkflowReply({
                            store: activeDurableWorkflowStore,
                            event: evt,
                          }),
                        transcriptStore: transcriptStore ?? undefined,
                        relayOutputs: adapter,
                      }),
                      (retainedRouter) => retainResidualRouter(pipeline, retainedRouter),
                      (diagnostics) => {
                        if (diagnostics.startupFailure) {
                          logger.error(
                            "Discord request router startup failed before cleanup Panic",
                            formatTaggedErrorForLog(diagnostics.startupFailure),
                          );
                        }
                        if (diagnostics.ordinaryCleanupFailure) {
                          logger.error(
                            "Discord request router startup rollback had ordinary cleanup failures",
                            formatTaggedErrorForLog(diagnostics.ordinaryCleanupFailure),
                          );
                        }
                        if (diagnostics.additionalPanicCount > 0) {
                          logger.error(
                            "Discord request router startup rollback had additional Panics",
                          );
                        }
                      },
                    ),
                }
              : {}),
            toolServer: {
              port: toolServerPort,
              create: (surfaces) => {
                nativeConversationPlanner = conversationThreadTools;

                const manager = createCoreToolPluginManager({
                  discordSearch: discordSearchService ?? undefined,
                  nativeOwnerId: initialCoreConfig.surface.native.auth.ownerId,
                  runtime: {
                    bus: durableBus,
                    blobStore: activeBlobStore,
                    attachmentOutputLifecycle,
                    surfaceAdapterResolver: surfaces.adapterResolver(),
                    threadControl: surfaces.threadControlResolver(),
                    subagentSnapshots: () => pipeline.agentRunner ?? undefined,
                    getConfig: () => getCoreConfig(),
                    discovery: discoveryService ?? undefined,
                    nativeSearch: pipeline.native?.search,
                    nativeAdapterForContext: pipeline.native?.nativeAdapterForContext,
                    resourceAccessForContext: pipeline.native?.resourceAccessForContext,
                    nativeAttachmentOutput: pipeline.native?.attachmentOutput,
                    requestNativeSecret: pipeline.native?.requestSecret,
                    conversationThreads: conversationThreadTools,
                    transcriptStore: transcriptStore ?? undefined,
                    resourceAccess: resources,
                    toolResultArtifacts,
                    durableWorkflowStore: activeDurableWorkflowStore,
                    workflowProgressCards: pipeline.workflowProgress ?? undefined,
                    questions: pipeline.questions ?? undefined,
                    ...(pipeline.jobs ? { jobs: pipeline.jobs } : {}),
                    ...(pipeline.schedules ? { schedules: pipeline.schedules } : {}),
                    mcpRegistry,
                    mcpOAuthProviders,
                    mcpOAuthCallback,
                    mcpConfigPath,
                  },
                  dataDir: env.dataDir,
                });
                pluginManager = manager;
                contextReportProvider = createDiscordContextReportProvider({
                  pluginManager: manager,
                  transcriptStore: transcriptStore ?? undefined,
                  cwd: canonicalWorkspaceRoot,
                });

                return createToolServer({
                  pluginManager: manager,
                  reportFatalToolCallDefect: reportFatalError,
                  logger: createLogger({
                    module: "tool-server",
                  }),
                  healthProvider: getRuntimeHealthReport,
                  activeLevel1WorkProvider: () => pipeline.agentRunner?.getActiveLevel1Work() ?? [],
                  onUnhealthy: opts.onUnhealthy,
                  getConfig: () => getCoreConfig(),
                  ...(pipeline.requestMessageCache
                    ? {
                        requestMessageCache: {
                          get: pipeline.requestMessageCache.get,
                          getOrigin: pipeline.requestMessageCache.getOrigin,
                        },
                      }
                    : {}),
                  canonicalWorkspaceRoot,
                  operatorTokenSha256: process.env.LILAC_OPERATOR_TOKEN_SHA256,
                  authorizeControlRequest: (input) => requestControlAuthority.authorize(input),
                });
              },
            },
            startAgentRunner: ({ surfaces, journal }) => {
              agentRunJournal = journal;
              return startBusAgentRunner({
                questions: pipeline.questions ?? undefined,
                ...(pipeline.jobs ? { jobs: pipeline.jobs } : {}),
                bus: durableBus,
                blobStore: activeBlobStore,
                requestDelivery: requestDeliveryCoordinator,
                answers: requestDeliveryStore!.answers,
                ...(pipeline.native
                  ? {
                      nativeExecution: pipeline.native.execution.runnerLifecycle,
                      createNativeOutput: pipeline.native.createOutput,
                      nativeResourceAccess: pipeline.native.scopedResources,
                      nativeConversationThreads: pipeline.native.scopedThreads,
                    }
                  : {}),
                onRequestSettled: (id) => {
                  adapter.presence.requestSettled(id);
                  pipeline.native?.flushSurfaceSends().match({
                    ok: () => undefined,
                    err: (error) =>
                      logger.warn("Native deferred sends delayed", formatTaggedErrorForLog(error)),
                  });
                },
                resubmitMissedInput: async (input) =>
                  (await pipeline.router?.resubmitMissedInput(input)) ?? "deferred",
                resubmitMissedScheduledRun: async (input) =>
                  (await pipeline.router?.resubmitMissedScheduledRun(input)) ?? "deferred",
                ...(journal ? { agentRunJournal: journal } : {}),
                subscriptionId: agentRunnerSubscriptionId,
                reportFatalPanic: reportFatalError,
                // The tool server, which starts earlier, creates it.
                pluginManager: pluginManager!,
                customCommands,
                cwd: canonicalWorkspaceRoot,
                transcriptStore: transcriptStore ?? undefined,
                resourceAccess: resources,
                conversationThreads: nativeConversationPlanner,
                toolResultArtifacts,
                workflowLiveParentBridge: pipeline.liveParents ?? undefined,
                workflowSubagentDispatcher: pipeline.subagentDispatcher ?? undefined,
                durableWorkflowStore: activeDurableWorkflowStore,
                projectAuthenticatedRequest,
                requestMessageCache: pipeline.requestMessageCache ?? undefined,
                surfaceProtocolResolver: surfaces.protocolResolver(),
                startPaused: true,
                issueControlCapability: async (input) => {
                  const cachedRequest = pipeline.requestMessageCache?.getOrigin(input.requestId);
                  const identity = resolveRequestCapabilityIdentity({
                    requestClient: input.requestClient,
                    sessionId: input.sessionId,
                    safetyMode: input.safetyMode,
                    ...(input.authenticatedOrigin
                      ? { authenticatedOrigin: input.authenticatedOrigin }
                      : {}),
                    ...(cachedRequest ? { cachedRequest } : {}),
                  });
                  const policy = {
                    kind: "primary",
                    requestId: input.requestId,
                    sessionId: input.sessionId,
                    platform: input.requestClient,
                    principal: identity.principal,
                    authenticatedOrigin: identity.authenticatedOrigin,
                    allowedCallables: null,
                    profile: input.profile,
                    canonicalCwd: input.canonicalCwd,
                    safetyMode: identity.safetyMode,
                    expiresAt: input.expiresAt,
                  } as const;
                  return {
                    capability: requestControlAuthority.issue(policy),
                    principal: policy.principal,
                    authenticatedOrigin: policy.authenticatedOrigin,
                    safetyMode: policy.safetyMode,
                  };
                },
                issueHeartbeatCapability: (input) =>
                  requestControlAuthority.issue({
                    kind: "heartbeat",
                    requestId: input.requestId,
                    sessionId: input.sessionId,
                    platform: input.requestClient,
                    principal: null,
                    authenticatedOrigin: null,
                    allowedCallables: HEARTBEAT_LEVEL2_CALLABLES,
                    profile: input.profile,
                    canonicalCwd: input.canonicalCwd,
                    safetyMode: "trusted",
                    expiresAt: input.expiresAt,
                  }),
                expireControlCapability: (requestId) => requestControlAuthority.expire(requestId),
                resolveDiscordSessionContext: (sessionId) => {
                  const session = discordSurfaceStore?.getSession(sessionId);
                  if (!session) return undefined;
                  return {
                    parentChannelId: session.parent_channel_id,
                    guildId: session.guild_id,
                  };
                },
              });
            },
            createEngine: () =>
              new WorkflowEngine({
                bus: engineBus,
                store: activeDurableWorkflowStore,
                dataDir: env.dataDir,
                blobStore: activeBlobStore,
                subscriptionId: subId(subscriptionPrefix, "workflow-engine"),
                recordDisruption: (sessionId, key, text) =>
                  activeRequestDeliveryStore.answers.recordDisruption(sessionId, key, text),
                reportFatalError,
                validateAgentSelection: async ({ profile, model, reasoning, options }) => {
                  const cfg = await getCoreConfig();
                  const resolved = resolveAgentRunModel({
                    cfg,
                    runProfile: profile,
                    ...(model ? { requestModelOverride: model } : {}),
                    ...(reasoning ? { reasoningOverride: reasoning } : {}),
                    ...(options ? { providerOptionsOverride: options } : {}),
                  });
                  return {
                    model: resolved.head.spec,
                    reasoning: resolved.head.reasoning ?? null,
                    request: toDurableResolvedModelPlan(resolved, cfg.agent.reasoningDisplay),
                  };
                },
                resolveAgentFallbacks: async ({ profile, model, reasoning }) => {
                  const cfg = await getCoreConfig();
                  return resolveAgentRunModelFallbacks({
                    cfg,
                    runProfile: profile,
                    ...(model ? { requestModelOverride: model } : {}),
                    ...(reasoning ? { reasoningOverride: reasoning } : {}),
                  }).map((fallback) =>
                    toDurableResolvedModelRequest(fallback, cfg.agent.reasoningDisplay),
                  );
                },
              }),
            startHeartbeat: async (initialExternalState) =>
              (
                await startHeartbeatServiceResult({
                  bus: durableBus,
                  subscriptionId: subId(subscriptionPrefix, "heartbeat"),
                  schedules: pipeline.schedules!,
                  hasFinishedWake: () => hasFinishedHeartbeatWake(transcriptStore),
                  initialExternalState,
                  hasUnfinishedRequest: (requestId) =>
                    requestDeliveryStore!.hasUnfinishedRequest(requestId),
                  reportFatalError,
                })
              ).mapError((error) =>
                pipelineFailure(error, "Core runtime heartbeat startup failed"),
              ),
            schedulePort: () =>
              createSchedulePort({
                requests: activeRequestDeliveryStore,
                runner: () => pipeline.agentRunner ?? null,
                isBashDisabled: () =>
                  currentCoreConfig.plugins.disabled.includes(LOCAL_TOOLS_PLUGIN_ID),
                safetyMode: ({ platform, sessionId }) => {
                  if (platform !== "discord")
                    return resolveSessionSafetyMode(currentCoreConfig, sessionId);
                  const session = discordSurfaceStore?.getSession(sessionId);
                  if (!session) return "restricted";
                  return resolveSessionSafetyMode(
                    currentCoreConfig,
                    sessionId,
                    session.parent_channel_id ?? undefined,
                    session.guild_id ?? undefined,
                  );
                },
                native: () => pipeline.native,
                discord: () => pipeline.router,
                heartbeat: () => pipeline.heartbeat,
              }),
            startThreadWorker: (runner) =>
              startConversationThreadWorker({ runner, getConfig: () => getCoreConfig() }),
          };
          const pipelineStarted = await startRequestPipeline(pipeline, parts);
          if (pipelineStarted.isErr()) {
            const { cause, message } = pipelineStarted.error;
            return startFailed(cause, message);
          }

          runtimeFullyStarted = routerSubscriptionHealthy;

          logger.info(
            `Core runtime started (tool-server port=${toolServerPort}, subscriptionPrefix=${subscriptionPrefix})`,
          );
          return { kind: "result", result: Result.ok(undefined) };
        },
        catch: captureRuntimeError,
      })
    ).mapError((captured) => projectCapturedRuntimeError(captured, "Core runtime startup failed"));
    const outcome: CoreRuntimeStartOutcome = startup.match({
      ok: (value) => value,
      err: (error) =>
        isPanic(error) ? { kind: "panic", panic: error } : startFailed(error, error.message),
    });
    if (outcome.kind === "panic") {
      logger.error("Core runtime start failed with Panic");
      await stop(outcome.panic);
      return outcome;
    }
    const capturedResult = outcome.result;
    if (capturedResult.isErr()) {
      if (started) {
        logger.error("Core runtime start failed", {
          ...formatTaggedErrorForLog(capturedResult.error),
        });
      }
      await stop();
    }
    return outcome;
  }

  async function stop(
    priorPanic: Panic | null = null,
    hardDeadlineAtMs = Date.now() + DEFAULT_HARD_SHUTDOWN_DEADLINE_MS,
  ): Promise<void> {
    const pass = selectCoreRuntimeStopPass({
      fullCleanupPending: pipeline.fullCleanupPending,
      hasResidualRouter: pipeline.residualRouter !== null,
    });
    if (pass === "none") return;
    const wasFullyStarted = runtimeFullyStarted;
    runtimeFullyStarted = false;
    started = false;
    conversationThreadSummarizationStopping = true;
    const cleanup = createCoreRuntimeCleanupSupervisor(priorPanic);
    await stopRequestPipeline({
      pipeline,
      pass,
      wasFullyStarted,
      hardDeadlineAtMs,
      cleanup,
      takeBlobStore: () => {
        const owned = blobStore;
        blobStore = null;
        return owned;
      },
      reportFatalError,
      endPublicationRetries: () => publications.abort(),
      releases: {
        "redisHealthPing.close": async () => redisHealthPing.close(),
        "bus.close": async () => {
          adaptCoreEventBusCleanupResultToHost(
            await captureCoreEventBusCleanup({ redis, raw, bus }),
          );
        },
        "temporaryFiles.remove": () => removeToolTemporaryFiles(),
        "mcpOAuthCallback.stop": () => mcpOAuthCallback.stop(),
        "mcpRegistry.shutdown": () => mcpRegistry.shutdown(),
        "agentRunJournal.close": async () => {
          agentRunJournal?.close();
          agentRunJournal = null;
        },
        "jobStore.close": async () => {
          jobStore?.close();
          jobStore = null;
          pipeline.jobs = null;
        },
        "scheduleStore.close": async () => {
          scheduleStore?.close();
          scheduleStore = null;
          pipeline.schedules = null;
        },
        "questionStore.close": async () => {
          questionStore?.close();
          questionStore = null;
        },
        "requestDeliveryStore.close": async () => {
          requestDeliveryStore?.close();
          requestDeliveryStore = null;
        },
        "durableWorkflowStore.close": async () => {
          durableWorkflowStore?.close();
          durableWorkflowStore = null;
        },
        "discoveryService.close": async () => {
          discoveryService?.close();
          discoveryService = null;
        },
        "transcriptStore.close": async () => {
          transcriptStore?.close();
          transcriptStore = null;
        },
        "discordSearchStore.close": async () => {
          discordSearchStore?.close();
          discordSearchStore = null;
          discordSearchService = null;
        },
        "discordSurfaceStore.close": async () => {
          discordSurfaceStore?.close();
          discordSurfaceStore = null;
        },
        "conversationThreadStore.close": async () => {
          conversationThreadSearchPool?.close();
          conversationThreadSearchPool = null;
          conversationThreadStore?.close();
          conversationThreadStore = null;
        },
        "nativeInstallation.close": async () => {
          nativeInstallation?.database.close();
          nativeInstallation = null;
          pipeline.native = null;
        },
        "coreConfigWatcher.stop": async () => {
          stopCoreConfigWatcher();
        },
        "telemetry.flush": () => flushTelemetry(2_000),
      },
    });

    runtimeFullyStarted = false;

    for (const failure of cleanup.failures) {
      logger.error(
        `Core runtime cleanup failed [${failure.label}]${failure.panic ? " (panic)" : ""}: ${failure.error}`,
      );
    }

    cleanup.finish();
    logger.info("Core runtime stopped");
  }

  return {
    kind: "result",
    result: Result.ok({
      start,
      stop,
      recordUnhandledRejection(reason: Error) {
        pipeline.toolServer?.recordUnhandledRejection(reason);
      },
    }),
  };
}
