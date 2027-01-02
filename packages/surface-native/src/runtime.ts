import type { ScheduledWake } from "@stanley2058/lilac-surface-contracts/events";
import { NATIVE_JOB_WAKE_COMMAND_PREFIX } from "@stanley2058/lilac-native-store/store";
import type { JobService, JobWakeDelivery } from "@stanley2058/lilac-execution/jobs/job-service";
import type { ScheduleService } from "@stanley2058/lilac-workflow/schedules/schedule-service";
import type { ModelReasoningEffort } from "@stanley2058/lilac-utils";
import { NativeQuestions } from "./questions";
import { NativeSecretRequests } from "./secret-requests";
import { listThemes } from "./themes";
import { reconcileNativeDeferredSends, subscribeNativeDeferredSends } from "./deferred-sends";
import { NativePush } from "./push";
import { NativeComputer } from "./computer";
import { NativeReferences } from "./references";
import {
  TURN_ENDS,
  type NativeMessageLink,
  type NativeStoreError,
  type NativeStoreResult,
} from "@stanley2058/lilac-native-store/store";
import { serverToolFailure } from "@stanley2058/lilac-plugin-runtime";
import type { SessionSafetyMode } from "@stanley2058/lilac-surface-contracts/session-policy";
import type { NativeOutputPublisher } from "./output";
import { createNativeTitleGeneration, type NativeTitleGenerator } from "./title-generation";
import { createNativeVoice } from "./voice";
import { NativeSubagents, type SubagentReader } from "./subagents";
import { NativeWorkflows } from "./workflows";
import { NativeSchedules } from "./schedules";
import type { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import path from "node:path";
import { Panic, Result, type Result as ResultType } from "better-result";
import { FileSystem } from "@stanley2058/lilac-fs";
import {
  DEFAULT_DM_CONTEXT_GAP_MS,
  DEFAULT_DM_TIMESTAMP_GAP_MS,
  type ScheduledRunCard,
} from "@stanley2058/lilac-client-protocol";
import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import {
  lilacEventTypes,
  type LilacBus,
  type DeliveryDisposition,
  type EventDeliveryDoneError,
  type EventDeliveryStartFailed,
  type EventDeliveryStopFailed,
  type NativeOutputFrontier,
  type NativeOutputEvent,
} from "@stanley2058/lilac-event-bus";
import { isTemporarySqliteFailure } from "@stanley2058/lilac-utils/persistence";
import { discoverSkills, type DiscoveredSkill } from "@stanley2058/lilac-utils/skills";
import {
  modelCatalogCache,
  toDurableResolvedModelPlan,
  type CoreConfig,
} from "@stanley2058/lilac-utils";
import type { CustomCommandManager } from "@stanley2058/lilac-utils/custom-command-manager";
import type { ConversationThreadToolService } from "@stanley2058/lilac-conversation-memory/thread-service";
import type { McpRegistryApi } from "@stanley2058/lilac-mcp/registry-types";
import type { CoreResourceService } from "@stanley2058/lilac-transcript/resource";
import type { SqliteTranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import type { SurfaceAdapterResolver } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import { parseNativeRequestEnvelope } from "@stanley2058/lilac-surface-contracts/authenticated-request";
import { NativeSurfaceAdapter, nativeSurfaceError } from "./adapter";
import { agentIdentity, nativeUserDisplay } from "@stanley2058/lilac-native-store/identity";
import { NativeCatalogService } from "./catalogs";
import { NativeConfigService, type NativeConfigFiles } from "./config-service";
import type { McpOAuthControl } from "@stanley2058/lilac-mcp/oauth-control";
import {
  createNativeExecution,
  type NativeRunnerControl,
  type ReadNativeDelivery,
} from "./execution";
import { nativeFailure, NativeStoreFailure } from "@stanley2058/lilac-native-store/errors";
import {
  RequestDeliverySqliteFailure,
  type RequestDeliveryState,
} from "@stanley2058/lilac-request-delivery/types";
import { createNativeGateway } from "./gateway";
import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { consumerId } from "@stanley2058/lilac-event-bus/event-bus-consumer";
import { createNativeOperator, NATIVE_OPERATOR_PORT } from "./operator";
import type { NativeAuthenticator } from "./auth";
import { createNativeMetrics } from "./metrics";
import type { NativeInstallation } from "./installation";
import {
  nativeSessionId,
  nativeThreadId,
} from "@stanley2058/lilac-surface-contracts/native/native-protocol";
import { createNativeOutputPublisher, createNativeBusOutputSink } from "./output";
import { projectNativeOutput } from "./output-projection";
import { HtmlPreviewReply, NativeHtmlPreviews } from "./html-preview";
import { NativeResourceService } from "./resources";
import {
  createOutputFileSnapshots,
  NativeLiveFileService,
  rewriteNativePublishedFileLinks,
} from "./resources-live";
import { createNativeRpcServices } from "./rpc-services";
import { createNativeSurfaceRuntimeDescriptor } from "./runtime-descriptor";
import { createNativeThreadControl } from "./thread-control";
import type { NativeRunnerRequest, ResolveNativeRunModel } from "./runner-port";
import type {
  NativeAdapterForContext,
  NativeAttachmentOutput,
  NativeResourceAccessForContext,
} from "./tool-port";
import { NativeSearchService } from "./search";
import {
  NativeExternalThreads,
  type ExternalHistory,
  type ExternalOutputs,
} from "./search-external";
import { hydrateNativeConversationAttachments } from "./conversation-attachments";
import { NativeSearchStore } from "@stanley2058/lilac-native-store/store-search";
import { RetryBudget, retryTemporary } from "@stanley2058/lilac-utils/retry-temporary";
import { NativeSurfaceStore } from "@stanley2058/lilac-native-store/store-surface";

export function nativeRuntimeFailureToHost(error: Error): never {
  throw error;
}

export function nativeRuntimeResultToHost<T>(result: ResultType<T, Error>): T {
  if (result.isErr()) {
    return nativeRuntimeFailureToHost(result.error);
  }
  return result.value;
}

/** Output of all threads is applied in one order, so an event that is retried holds up every thread. */
function nativeOutputDeliveryPolicy(error: NativeStoreError): DeliveryDisposition {
  if (error._tag !== "NativeStoreFailure") return "dead-letter";
  switch (error.code) {
    case "stale":
      return "commit";
    case "not-found":
    case "forbidden":
    case "invalid":
      return "dead-letter";
    case "sqlite":
    case "conflict":
      return "retry";
  }
}

/** An event that is given up is missing from its thread for good, so a full or locked store gets it later. */
function repeatWhileStoreRefuses<T>(
  retries: RetryBudget,
  attempt: () => NativeStoreResult<T>,
): Promise<NativeStoreResult<T>> {
  return retryTemporary(
    retries.fork(),
    async () => attempt(),
    (error) => (error._tag === "NativeStoreFailure" && error.temporary ? 0 : null),
  );
}

type NativeOutputSubscription = {
  done: Promise<ResultType<void, EventDeliveryDoneError>>;
  stop(): Promise<ResultType<void, EventDeliveryStopFailed>>;
};

export function nativeDeliveryState(record: RequestDeliveryState) {
  if (record.state !== "terminal") return "owned" as const;
  const { kind, code } = record.outcome;
  if (kind === "failed" && code === "interactive-expired") return "interactive-expired" as const;
  if (kind === "abandoned" && code === "target-expired") return "target-expired" as const;
  if (kind === "abandoned" && code === "schedule-expired") return "cancelled" as const;
  if (kind === "completed" || kind === "cancelled" || kind === "abandoned") return kind;
  return "failed" as const;
}

export type NativeRuntimeOptions = {
  jobs?: JobService;
  schedules?: ScheduleService;
  generateTitle?: NativeTitleGenerator;
  installation: NativeInstallation;
  bus: LilacBus;
  blobs: BlobStore;
  transcript: SqliteTranscriptStore;
  resourceAccess: CoreResourceService;
  getConfig: () => CoreConfig;
  resolveRunModel: ResolveNativeRunModel;
  configFiles: NativeConfigFiles;
  dataDir: string;
  workspaceRoot: string;
  denyPaths: readonly string[];
  subscriptionPrefix: string;
  customCommands: CustomCommandManager;
  mcpRegistry: Pick<McpRegistryApi, "reload" | "list" | "getCatalogServers" | "getTools">;
  adapters: SurfaceAdapterResolver;
  conversationThreads: () => ConversationThreadToolService | undefined;
  runner: () => (NativeRunnerControl & SubagentReader) | undefined;
  workflows: DurableWorkflowStore;
  externalOutputs?: ExternalOutputs;
  externalHistory?: ExternalHistory;
  deliveryState: ReadNativeDelivery;
  reportFatalError: (error: Error) => void;
  warn: (message: string, error: Error) => void;
  publishableKey?: string;
  operatorTokenSha256?: string;
  mcpOAuthCallback?: { handleRequest(request: Request): Promise<Response> };
  mcpOAuth?: McpOAuthControl;
};

export async function createNativeRuntime(options: NativeRuntimeOptions) {
  const { store, database, auth: publicAuth, clerk, login, webSessions } = options.installation;
  const legacy = options.getConfig().surface.native;
  const deploymentInitialized = store.initializeDeployment({
    transport: "auto",
    titleModel: legacy.titleModel,
    outputStreaming: legacy.outputStreaming,
    dmContextGapMs: DEFAULT_DM_CONTEXT_GAP_MS,
    dmTimestampGapMs: DEFAULT_DM_TIMESTAMP_GAP_MS,
    oldMessageSelectionMaxAgeMs: legacy.oldMessageSelectionMaxAgeMs,
    storageRetentionMaxAgeMs: legacy.storageRetentionMaxAgeMs,
    crossThreadSend: legacy.crossThreadSend,
  });
  if (deploymentInitialized.isErr()) return Result.err(deploymentInitialized.error);
  const deployment = () => nativeRuntimeResultToHost(store.getDeployment()).settings;
  const metrics = createNativeMetrics();
  let skills: readonly DiscoveredSkill[] = (
    await discoverSkills({ workspaceRoot: options.workspaceRoot, dataDir: options.dataDir })
  ).skills;
  const catalogs = new NativeCatalogService({
    config: options.getConfig(),
    skills,
    commands: options.customCommands.list().map((entry) => entry.def),
  });
  const refreshAgentIdentity = () => {
    store
      .getUser("lilac")
      .map(agentIdentity)
      .match({ ok: (identity) => catalogs.setAgent(identity), err: options.reportFatalError });
  };
  refreshAgentIdentity();
  const stopAgentIdentity = store.subscribe((threadId) => {
    if (!threadId) refreshAgentIdentity();
  });
  const external = new NativeExternalThreads({
    getAgent: () => store.getUser("lilac"),
    profileProvider: clerk,
    getUser: (id) => store.getUser(id),
    adapters: options.adapters,
    transcripts: options.transcript,
    outputs: options.externalOutputs,
    history: options.externalHistory,
  });
  const resources = new NativeResourceService({
    native: store,
    profileProvider: clerk ?? undefined,
    resources: options.transcript,
    access: options.resourceAccess,
    blobs: options.blobs,
    externalFile: (actorId, id) => external.file(actorId, id),
    reportFatalError: options.reportFatalError,
  });
  const liveFiles = new NativeLiveFileService({
    native: store,
    filesystem: new FileSystem(options.workspaceRoot, { denyPaths: options.denyPaths }),
    toolRoot: options.workspaceRoot,
    remoteDenyPaths: options.denyPaths,
  });
  const htmlPreviews = new NativeHtmlPreviews({ store, files: liveFiles, resources });
  const execution = createNativeExecution({
    ...(options.jobs ? { jobs: options.jobs } : {}),
    expandReferences: (userId, text) =>
      references.expand(userId, text, new URL(options.getConfig().surface.native.publicUrl).origin),
    metrics,
    store,
    bus: options.bus,
    transcriptStore: options.transcript,
    blobStore: options.blobs,
    runner: options.runner,
    customCommands: options.customCommands,
    validateSkill: (id) => skills.some((skill) => skill.name === id),
    deliveryState: options.deliveryState,
    uploadProgress: (uploadId) => resources.uploadProgress(uploadId),
    getDmContextGapMs: () => deployment().dmContextGapMs,
    getOldMessageSelectionMaxAgeMs: () => deployment().oldMessageSelectionMaxAgeMs ?? undefined,
    warn: options.warn,
  });
  const operator = options.operatorTokenSha256
    ? createNativeOperator({
        tokenSha256: options.operatorTokenSha256,
        ownerId: options.getConfig().surface.native.auth.ownerId,
        store,
        execution,
      })
    : undefined;
  const auth: NativeAuthenticator = {
    ...publicAuth,
    checkSession: (principal) =>
      principal.provider === "operator" && operator
        ? operator.auth.checkSession(principal)
        : publicAuth.checkSession(principal),
  };
  const surface = new NativeSurfaceStore(database, store, async (actorId, input) =>
    (
      await options.bus.publish(
        lilacEventTypes.EvtAdapterActionInvoked,
        {
          actionId: input.actionId,
          platform: "native",
          userId: actorId,
          messageRef: { platform: "native", channelId: input.threadId, messageId: input.messageId },
          ts: Date.now(),
        },
        {
          headers: {
            request_id: input.requestId,
            session_id: `native:${input.threadId}`,
            request_client: "native",
          },
        },
      )
    )
      .map(() => undefined)
      .mapError(() => nativeFailure("sqlite", "Native action publication failed")),
  );
  const references = new NativeReferences(store, surface, external);
  const initialized = surface
    .initialize()
    .andThen(() => resources.reconcileReferences())
    .map(() => undefined);
  if (initialized.isErr()) return Result.err(initialized.error);
  const kick = (threadId: string) => {
    flushSurfaceSends(threadId).match({
      ok: () => undefined,
      err: (error) => options.warn("Native deferred sends delayed", error),
    });
    void execution.kick(threadId).then((result) =>
      result.match({
        ok: () => undefined,
        err: (error) => options.warn("Native input admission deferred", error),
      }),
    );
  };
  const resolveModel = (modelId?: string, reasoning?: ModelReasoningEffort) => {
    const cfg = options.getConfig();
    return options
      .resolveRunModel({
        cfg,
        runProfile: "primary",
        requestModelOverride: modelId,
        reasoningOverride: reasoning,
      })
      .map((plan) => toDurableResolvedModelPlan(plan, cfg.agent.reasoningDisplay));
  };
  const push = new NativePush(database, store);
  const adapter = new NativeSurfaceAdapter({
    store,
    surface,
    resources,
    resolveModel,
    shouldTriggerRun: () => deployment().crossThreadSend.triggerRun,
    kick,
    notifyPostedMessage: (threadId) => push.posted(threadId),
  });
  const questions = new NativeQuestions(store);
  const secretRequests = new NativeSecretRequests(store, options.dataDir);
  const threadControl = createNativeThreadControl({
    store,
    surface,
    resolveModel,
    shouldTriggerRun: () => deployment().crossThreadSend.triggerRun,
    kick,
    notifyPostedMessage: (threadId) => push.posted(threadId),
    cancel: (actorId, threadId, runId) => execution.cancel(actorId, threadId, runId),
  });
  const descriptor = createNativeSurfaceRuntimeDescriptor({
    adapter,
    question: questions.port,
    threadControl,
    resolveWorkflowAdapter: (threadId) =>
      store
        .getThreadRecord(nativeThreadId(threadId))
        .map((thread) =>
          adapter.forRequest({ principalId: thread.starterId, sourceThreadId: thread.id }),
        )
        .mapError((error) => nativeSurfaceError("send-message", error)),
  });
  const titles = createNativeTitleGeneration({
    store,
    getConfig: options.getConfig,
    generate: options.generateTitle,
    warn: options.warn,
    reportFatalError: options.reportFatalError,
  });
  const voice = createNativeVoice({ getConfig: options.getConfig, warn: options.warn });
  const searchStore = new NativeSearchStore({ db: database, store });
  const search = new NativeSearchService({
    store,
    searchStore,
    get conversationThreads() {
      return options.conversationThreads();
    },
    ...(clerk ? { profileProvider: clerk } : {}),
  });
  const config = new NativeConfigService({
    files: options.configFiles,
    ownerId: options.getConfig().surface.native.auth.ownerId,
    registry: options.mcpRegistry,
    ...(options.mcpOAuth ? { mcpOAuth: options.mcpOAuth } : {}),
  });
  const nativeConfig = options.getConfig().surface.native;
  const subagents = new NativeSubagents({
    native: store,
    workflows: options.workflows,
    transcripts: options.transcript,
    live: options.runner,
    streamingMode: () => deployment().outputStreaming,
  });
  const workflows = new NativeWorkflows({
    native: store,
    surface,
    workflows: options.workflows,
  });
  const schedules = options.schedules
    ? new NativeSchedules({
        native: store,
        schedules: options.schedules,
        discordTitles: () => external.discordTitles(),
        warn: options.warn,
      })
    : undefined;
  const stopScheduleFlags = schedules?.followActive();
  const computer = new NativeComputer(store, options.mcpRegistry);
  const services = createNativeRpcServices({
    ...(options.jobs ? { jobs: options.jobs } : {}),
    titles,
    voice,
    questions,
    secretRequests,
    push,
    computer,
    references,
    files: liveFiles,
    subagents,
    workflows,
    ...(schedules ? { schedules } : {}),
    store,
    auth,
    installationId: nativeConfig.installationId ?? "operator",
    workingIndicators: () => options.getConfig().surface.workingIndicators,
    themes: () => listThemes(options.dataDir),
    catalogs,
    config,
    execution,
    resolveModel,
    resources,
    search: searchStore,
    external,
    surface,
    ...(clerk ? { lookupUser: clerk.lookupUser, profileProvider: clerk } : {}),
  });
  const gateway = createNativeGateway({
    computer,
    metrics,
    reportFatalError: options.reportFatalError,
    hostname: nativeConfig.host,
    port: nativeConfig.port,
    auth: publicAuth,
    publicAuth: {
      provider: nativeConfig.auth.provider,
      ...(nativeConfig.auth.provider === "clerk"
        ? {
            issuer: nativeConfig.auth.clerkIssuer,
            oauthClientId: nativeConfig.auth.clerkOAuthClientId,
          }
        : {}),
      ...(options.publishableKey ? { publishableKey: options.publishableKey } : {}),
    },
    ...(login ? { login } : {}),
    ...(webSessions ? { webSessions } : {}),
    ...(options.mcpOAuthCallback ? { mcpOAuthCallback: options.mcpOAuthCallback } : {}),
    services,
    getViewer: (id) => store.getUser(id).map(nativeUserDisplay),
    resources: {
      async handle(request, actorId) {
        return (
          (await resources.handle(request, actorId)) ??
          (await voice.handle(request)) ??
          (await htmlPreviews.handle(request, actorId)) ??
          liveFiles.handle(request, actorId)
        );
      },
    },
    webRoot: path.resolve(import.meta.dir, "../../../apps/web/dist"),
  });
  const operatorGateway = operator
    ? createNativeGateway({
        metrics,
        reportFatalError: options.reportFatalError,
        hostname: "127.0.0.1",
        port: NATIVE_OPERATOR_PORT,
        auth: operator.auth,
        publicAuth: { provider: "local" },
        operatorSession: operator.handle,
        services,
        getViewer: (id) => store.getUser(id).map(nativeUserDisplay),
        resources: { handle: (request, actorId) => resources.handle(request, actorId) },
      })
    : undefined;
  let operatorTimer: ReturnType<typeof setInterval> | undefined;
  let operatorMaintenance: Promise<void> | undefined;
  async function maintainOperator() {
    const captured = await Result.tryPromise({ try: () => operator!.reap(), catch: captureError });
    if (captured.isErr()) {
      options.reportFatalError(captured.error.cause);
      return;
    }
    captured.value.match({
      ok: () => undefined,
      err: (error) => options.warn("Temporary conversation cleanup deferred", error),
    });
  }
  function tickOperator() {
    if (operatorMaintenance) return;
    operatorMaintenance = maintainOperator().then(() => {
      operatorMaintenance = undefined;
    });
  }
  async function recoverOperator() {
    if (operator) return operator.reap(true);
    // Persisted temporary sessions still need cleanup when operator access is disabled on this boot.
    const threads = store.listEphemeralThreads();
    return Result.gen(async function* () {
      for (const thread of yield* threads) {
        if (!thread.ephemeral) continue;
        const ended = await execution.deleteThread(thread.starterId, {
          threadId: thread.id,
          commandId: `operator-end:${thread.ephemeral.sessionId}`,
        });
        yield* store.skipUnreadable(thread.id, ended);
      }
      return Result.ok();
    });
  }
  let output: NativeOutputSubscription | undefined;
  let workflowOutput: NativeOutputSubscription | undefined;
  let sendOutput: NativeOutputSubscription | undefined;
  let stopping = false;
  let outputStopping = false;
  let outputRetries = RetryBudget.none();
  let unsubscribe: (() => void) | undefined;
  let stopModelCatalog: (() => void) | undefined;
  const nativeAdapterForContext: NativeAdapterForContext = (context) => {
    return adapter.forToolContext(context, options.getConfig().surface.native.auth.ownerId);
  };

  const resourceAccessForContext: NativeResourceAccessForContext = (context) => {
    const principal = context?.requestInitiator;
    if (context?.requestClient !== "native" && principal?.platform !== "native")
      return options.resourceAccess;
    if (principal?.platform !== "native") return undefined;
    // A child's initiator comes from its durable workflow origin, which Core wrote, so only
    // a primary run needs verified ingress.
    const isChildRun = context?.subagentProfile !== undefined;
    if (!context?.serverOwnedRequest && !isChildRun) return undefined;
    const threadId = context.requestInitiatorSessionId ?? context.sessionId;
    if (!threadId) return undefined;
    const allowed = store
      .getThreadRecord(nativeThreadId(threadId))
      .andThen((thread) =>
        store
          .authorizeThread(principal.userId, thread.id)
          .map(() => thread.starterId === principal.userId),
      )
      .unwrapOr(false);
    return allowed ? resources.scopedAccess(principal.userId) : undefined;
  };

  function linkMessages(link: NativeMessageLink) {
    return Result.gen(function* () {
      const created = link.messageIds.map((messageId) => ({
        platform: "native" as const,
        channelId: link.threadId,
        messageId,
      }));
      const last = created.at(-1);
      const captured = Result.try({
        try: () => {
          if (last)
            options.transcript.linkSurfaceMessagesToRequest({
              requestId: link.requestId,
              created,
              last,
            });
          return options.transcript.listSurfaceMessagesForRequest({ requestId: link.requestId });
        },
        catch: captureError,
      });
      const refs = yield* captured.mapError(({ cause }) => {
        if (Panic.is(cause)) nativeRuntimeFailureToHost(cause);
        return nativeFailure("sqlite", "Unable to link native output to its transcript");
      });
      const present = new Set(link.messageIds);
      const unknown = new Map(
        refs
          .filter((ref) => ref.platform === "native" && ref.channelId === link.threadId)
          .filter((ref) => !present.has(ref.messageId))
          .map((ref) => [ref.messageId, link.requestId]),
      );
      if (!unknown.size) return Result.ok(undefined);
      const thread = yield* store.getThreadRecord(link.threadId);
      const missing = yield* surface.missingMessageIds(thread.starterId, link.threadId, unknown);
      for (const messageId of missing)
        yield* options.transcript
          .unlinkSurfaceMessage({ platform: "native", channelId: link.threadId, messageId })
          .mapError((error) => nativeFailure("sqlite", error.message));
      return Result.ok(undefined);
    });
  }

  function linkProjectedMessages(requestId: string) {
    return Result.gen(function* () {
      for (const link of yield* store.listProjectedMessageLinks(requestId))
        yield* linkMessages(link);
      return Result.ok(undefined);
    });
  }

  /** Only a SQLite failure can pass, so any other one must not stop the sends after this one. */
  function skipUnlinkable(id: string, linked: NativeStoreResult<void>): NativeStoreResult<void> {
    return linked.tryRecover((error) => {
      if (error._tag === "NativeStoreFailure" && error.code === "sqlite") return Result.err(error);
      options.warn?.(
        "Native deferred send was not linked to its request",
        nativeFailure("invalid", `Deferred send ${id}: ${error.message}`),
      );
      return Result.ok(undefined);
    });
  }

  /** Nothing repeats the link of a deferred send when Core stops right after its delivery. */
  function linkDeferredSends() {
    return Result.gen(function* () {
      for (const { id, link } of yield* store.listDeferredSendLinks())
        yield* skipUnlinkable(id, link.andThen(linkMessages));
      return Result.ok(undefined);
    });
  }

  function flushSurfaceSends(threadId?: string) {
    return Result.gen(function* () {
      yield* reconcileNativeDeferredSends(store, options.deliveryState);
      const delivered = yield* store.deliverSurfaceSends(threadId);
      for (const requestId of delivered.requestIds)
        yield* skipUnlinkable(requestId, linkProjectedMessages(requestId));
      for (const id of delivered.notifications) push.posted(id);
      return Result.ok(undefined);
    });
  }

  function observeOutput(handle: NativeOutputSubscription) {
    void handle.done.then((done) =>
      done.match({
        ok: () => undefined,
        err: (error) => {
          if (!outputStopping) options.reportFatalError(error);
        },
      }),
    );
  }

  /** A crash can end a request in another way than the output says that is still on its way. */
  function turnEndOf(requestId: string) {
    return Result.gen(function* () {
      const input = yield* store.getInputByRequestId(requestId);
      if (!input) return Result.ok(undefined);
      const end = yield* execution.storedEnd(input.deliveryId).mapError(
        (error) =>
          new NativeStoreFailure({
            code: "sqlite",
            message: "The end of the request could not be read",
            temporary: RequestDeliverySqliteFailure.is(error) && isTemporarySqliteFailure(error),
          }),
      );
      return Result.ok(end ? TURN_ENDS[end] : undefined);
    });
  }

  async function startOutput(): Promise<
    ResultType<void, NativeStoreError | EventDeliveryStartFailed | EventDeliveryStopFailed>
  > {
    outputStopping = false;
    const retries = new RetryBudget(undefined, Number.POSITIVE_INFINITY);
    outputRetries = retries;
    return Result.gen(async function* () {
      yield* questions.recover();
      yield* linkDeferredSends();
      const projectOutputEvent =
        (event: NativeOutputEvent): Parameters<typeof store.projectTurn>[4] =>
        (slot, projection) =>
          Result.gen(function* () {
            if (event.payload.type === "model")
              return Result.ok({
                ...projectNativeOutput(slot, event, projection),
                model: event.payload,
              });
            if (event.payload.type === "reset") {
              const input = yield* store.getInputByRequestId(event.requestId);
              // No attempt follows for a stopped request, so nothing would end its turn again.
              const canceled = input?.state === "canceled";
              return Result.ok(projectNativeOutput(slot, event, projection, canceled));
            }
            if (event.payload.type === "terminal") {
              const state = (yield* turnEndOf(event.requestId)) ?? event.payload.state;
              const payload = { ...event.payload, state };
              return Result.ok(projectNativeOutput(slot, { ...event, payload }, projection));
            }
            if (event.payload.type !== "text" && event.payload.type !== "resource")
              return Result.ok(projectNativeOutput(slot, event, projection));
            const uploads =
              event.payload.type === "resource"
                ? [event.payload.resourceId]
                : event.payload.linkedUploadIds;
            if (uploads?.length) {
              const thread = yield* store.getDisplayThread(event.threadId);
              // projectTurn has already refused the output of discarded turns.
              for (const id of uploads)
                yield* store.publishUpload(thread.starterId, id, { turnKept: true });
            }
            if (event.payload.type !== "text" || uploads || !event.payload.text.includes("]("))
              return Result.ok(projectNativeOutput(slot, event, projection));
            const thread = yield* store.getDisplayThread(event.threadId);
            const text = yield* rewriteNativePublishedFileLinks({
              text: event.payload.text,
              threadId: thread.id,
              actorId: thread.starterId,
              cwd: options.workspaceRoot,
              register: (actorId, threadId, target, cwd) =>
                store.registerPublishedPath(actorId, threadId, target, cwd),
            });
            return Result.ok(
              projectNativeOutput(
                slot,
                { ...event, payload: { ...event.payload, text } },
                projection,
              ),
            );
          });
      const projectOutput = (event: NativeOutputEvent) =>
        Result.gen(function* () {
          const projected = store.projectTurn(
            event.threadId,
            event.generation,
            event.eventId,
            event.turnId,
            projectOutputEvent(event),
            {
              requestId: event.requestId,
              attemptId: event.attemptId,
              run: event.run,
              ...(event.payload.type === "reset"
                ? { previousAttemptId: event.payload.previousAttemptId }
                : {}),
            },
          );
          const committedAt = performance.now();
          const { relink } = yield* projected.tapError(() => {
            metrics.handoffFailure("projection", event.threadId, event.requestId);
          });
          if (relink) yield* linkProjectedMessages(event.requestId);
          const thread = store.getThreadRecord(event.threadId).unwrapOr(undefined);
          if (thread)
            metrics.committed(
              thread.id,
              thread.revision,
              thread.historyGeneration,
              event.requestId,
              committedAt,
            );
          return Result.ok(undefined);
        });
      const started = await options.bus.subscribeTopic(
        "evt.native.output",
        {
          mode: "fanout",
          startFrom: "beginning",
          subscriptionId: `${options.subscriptionPrefix}:native-output`,
          consumerId: consumerId(`${options.subscriptionPrefix}:native-output`),
          ordered: true,
        },
        (message) => repeatWhileStoreRefuses(retries, () => projectOutput(message.data)),
        nativeOutputDeliveryPolicy,
      );
      const handle = yield* started;
      output = handle;
      observeOutput(handle);
      const workflowStarted = await options.bus.subscribeTopic(
        "evt.workflow",
        { mode: "tail", offset: { type: "now" } },
        async (message) =>
          message.type === lilacEventTypes.EvtWorkflowRunChanged
            ? repeatWhileStoreRefuses(retries, () =>
                subagents
                  .reconcile(message.data.runId)
                  .andThen(() => workflows.reconcile(message.data.runId)),
              )
            : Result.ok(undefined),
        () => "retry",
      );
      if (workflowStarted.isErr()) {
        yield* Result.await(handle.stop());
        output = undefined;
        return Result.err(workflowStarted.error);
      }
      const workflowHandle = yield* workflowStarted;
      yield* workflows.seedActive();
      yield* subagents.reconcileUnsettled();
      workflowOutput = workflowHandle;
      observeOutput(workflowHandle);
      const sendStarted = await subscribeNativeDeferredSends({
        bus: options.bus,
        subscriptionPrefix: options.subscriptionPrefix,
        store,
        flush: flushSurfaceSends,
      });
      if (sendStarted.isErr()) {
        yield* Result.await(workflowHandle.stop());
        yield* Result.await(handle.stop());
        workflowOutput = undefined;
        output = undefined;
        return Result.err(sendStarted.error);
      }
      const sendHandle = yield* sendStarted;
      sendOutput = sendHandle;
      observeOutput(sendHandle);
      yield* flushSurfaceSends();
      return Result.ok(undefined);
    });
  }

  const publishOutput = createNativeBusOutputSink(options.bus);
  async function publishDurableOutput(event: NativeOutputEvent) {
    const published = await publishOutput(event);
    // Recovery owns the retained run once publication fences its checkpoint and terminal output.
    // The next start is that recovery when Core stops already.
    return published.tapError((error) => {
      if (!stopping) options.reportFatalError(error);
    });
  }

  const activeOutputs = new Map<
    string,
    {
      publisher: NativeOutputPublisher;
      threadId: string;
      streamId: string;
      sessionId: string;
      delegated: boolean;
    }
  >();
  const attachmentOutput: NativeAttachmentOutput = async (context, input) => {
    const failure = (message: string) =>
      serverToolFailure({
        kind: "unavailable",
        code: "native_attachment_output",
        message,
        retryable: false,
      });
    return Result.gen(async function* () {
      const sourceThreadId = nativeThreadId(
        context.requestInitiatorSessionId ?? context.sessionId ?? "",
      );
      const active = activeOutputs.get(context.requestId ?? "");
      if (
        !active ||
        sourceThreadId !== active.threadId ||
        (active.delegated && context.sessionId !== active.sessionId)
      )
        return Result.err(
          failure("Native attachment requires an active response in the originating thread"),
        );
      if (!active.delegated)
        yield* nativeAdapterForContext(context).mapError((error) => failure(error.message));
      const principal = context.requestInitiator;
      if (principal?.platform !== "native")
        return Result.err(failure("Native attachment requires native starter authority"));
      yield* store.getDisplayThread(active.streamId).mapError((error) => failure(error.message));
      const principalId = principal.userId;
      const thread = yield* store
        .authorizeThread(principalId, active.threadId)
        .mapError((error) => failure(error.message));
      if (thread.starterId !== principalId)
        return Result.err(failure("Native attachment requires starter authority"));
      const stepId = active.publisher.currentStepId();
      const upload = yield* Result.await(
        resources
          .ingest(principalId, active.threadId, input)
          .then((result) => result.mapError((error) => failure(error.message))),
      );
      if (activeOutputs.get(context.requestId ?? "") !== active)
        return Result.err(failure("Native response changed while uploading the attachment"));
      yield* Result.await(
        active.publisher
          .resource({
            stepId,
            resourceId: upload.id,
            filename: upload.filename,
            mediaType: upload.mediaType,
            size: upload.size,
          })
          .then((result) => result.mapError((error) => failure(error.message))),
      );
      return Result.ok(undefined);
    });
  };

  function prepareChildOutput(input: {
    workflowRunId?: string;
    requestId: string;
    sessionId: string;
    prompt: string;
  }) {
    if (!input.workflowRunId) return Result.ok(null);
    return subagents
      .prepareOutput({ ...input, runId: input.workflowRunId })
      .andThen((stream) =>
        stream ? store.beginAgentOutput(stream.id, input.requestId) : Result.ok(null),
      );
  }

  function createOutput(input: {
    // Resolved after output starts, so it is read when the turn ends.
    getSafetyMode: () => SessionSafetyMode | undefined;
    requestId: string;
    requestClient: string;
    recoveryOutputFrontier?: NativeOutputFrontier;
    recoveredTexts?: readonly string[];
    sessionId: string;
    workflowRunId?: string;
    prompt: string;
  }) {
    const prepared =
      input.requestClient === "native"
        ? store
            .beginOutputAttempt(input.requestId)
            .map((attempt) => ({ ...attempt, parentThreadId: attempt.threadId }))
        : prepareChildOutput(input);
    const preparedAttempt = nativeRuntimeResultToHost(prepared);
    if (!preparedAttempt) return undefined;
    const attempt = preparedAttempt;
    const mode = deployment().outputStreaming;
    const snapshotFiles = createOutputFileSnapshots({
      files: liveFiles,
      resources,
      threadId: attempt.parentThreadId,
      starterId: () => store.getThreadRecord(attempt.parentThreadId).unwrapOr(null)?.starterId,
      sessionId: input.sessionId,
      getSafetyMode: input.getSafetyMode,
    });
    const publisher = createNativeOutputPublisher({
      ...attempt,
      requestId: input.requestId,
      mode,
      publish: async (event) => publishDurableOutput(await snapshotFiles(event)),
      recoveryFrontier: input.recoveryOutputFrontier,
    });
    const active = {
      publisher,
      threadId: attempt.parentThreadId,
      streamId: attempt.threadId,
      sessionId: input.sessionId,
      delegated: input.requestClient !== "native",
    };
    activeOutputs.set(input.requestId, active);
    const reply = new HtmlPreviewReply(attempt.attemptId);
    // The stored answer is not published again, but its preview pages are still to save.
    for (const [index, text] of (input.recoveredTexts ?? []).entries()) {
      reply.start(`recovered:${index}`, "recovered");
      reply.append(`recovered:${index}`, text);
    }
    let snapshotted = false;
    async function snapshotPreviews(state: Parameters<NativeOutputPublisher["terminal"]>[0]) {
      if (snapshotted || state === "canceled") return;
      snapshotted = true;
      await htmlPreviews.snapshot({
        threadId: attempt.parentThreadId,
        turnId: attempt.turnId,
        run: { sessionId: input.sessionId, safetyMode: input.getSafetyMode() ?? "restricted" },
        texts: reply.texts(),
      });
    }
    return {
      ...publisher,
      // The store adds a thread's own steers to its turn when it accepts them.
      input: (text: string) => {
        if (active.delegated) publisher.input(text);
      },
      textStart: (part: Parameters<NativeOutputPublisher["textStart"]>[0]) => {
        publisher.textStart(part);
        reply.start(part.partId, part.stepId);
      },
      textDelta: (partId: string, delta: string) => {
        publisher.textDelta(partId, delta);
        reply.append(partId, delta);
      },
      textEnd: (partId: string) => {
        publisher.textEnd(partId);
        // Paragraph mode publishes a part at its end, so a reused part ID starts a new message.
        if (mode === "paragraph") reply.end(partId);
      },
      stepEnd: (reason: Parameters<NativeOutputPublisher["stepEnd"]>[0]) => {
        publisher.stepEnd(reason);
        reply.endStep();
      },
      reset: (nextAttemptId: string, stepId?: string, textOnly?: true) => {
        publisher.reset(nextAttemptId, stepId, textOnly);
        reply.reset(nextAttemptId, stepId);
      },
      terminal: async (state: Parameters<NativeOutputPublisher["terminal"]>[0]) => {
        if (activeOutputs.get(input.requestId) === active) activeOutputs.delete(input.requestId);
        await snapshotPreviews(state);
        return publisher.terminal(state);
      },
    };
  }

  function startIngress() {
    return Result.gen(function* () {
      const publicAddress = nativeConfig.enabled ? yield* gateway.start() : undefined;
      const operatorAddress = operatorGateway ? yield* operatorGateway.start() : undefined;
      const address = publicAddress ?? operatorAddress ?? { url: nativeConfig.publicUrl };
      unsubscribe = store.subscribeChanges(kick);
      stopModelCatalog = modelCatalogCache.subscribe(() => catalogs.modelsRefreshed());
      push.start();
      if (operator) operatorTimer = setInterval(tickOperator, 1000);
      return Result.ok(address);
    });
  }

  async function stopIngress() {
    stopping = true;
    await titles.stop();
    stopAgentIdentity();
    stopModelCatalog?.();
    stopModelCatalog = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    stopScheduleFlags?.();
    clearInterval(operatorTimer);
    await operatorMaintenance;
    await operatorGateway?.stop();
    await gateway.stop();
    await push.stop();
    const uploads = await resources.stop();
    const publications = await execution.drainPublications();
    nativeRuntimeResultToHost(Result.all([uploads, publications]));
  }
  async function stopOutput() {
    outputStopping = true;
    outputRetries.cancel();
    secretRequests.stop();
    const active = output;
    output = undefined;
    const workflowActive = workflowOutput;
    workflowOutput = undefined;
    const sendActive = sendOutput;
    sendOutput = undefined;
    const stopped = await Promise.all([active?.stop(), workflowActive?.stop(), sendActive?.stop()]);
    for (const result of stopped) if (result) nativeRuntimeResultToHost(result);
  }
  async function updateCatalog() {
    skills = (
      await discoverSkills({ workspaceRoot: options.workspaceRoot, dataDir: options.dataDir })
    ).skills;
    catalogs.update({
      config: options.getConfig(),
      skills,
      commands: options.customCommands.list().map((entry) => entry.def),
    });
  }
  async function maintain() {
    return Result.gen(async function* () {
      const recovered = await execution.recoverMutations();
      // Retries an input whose publication failed before its delivery was stored.
      yield* Result.await(execution.kick());
      yield* recovered;
      // A tail reader can fall behind the last event that Redis has trimmed.
      yield* workflows.seedActive();
      yield* subagents.reconcileUnsettled();
      const config = options.getConfig();
      const maxAge = (yield* store.getDeployment()).settings.storageRetentionMaxAgeMs;
      if (maxAge !== null) {
        const expired = yield* store.listExpiredThreadIds(Date.now() - maxAge, 10);
        for (const threadId of expired) {
          const deleted = await execution.deleteThread(config.surface.native.auth.ownerId, {
            threadId,
            commandId: `retention:${threadId}`,
          });
          deleted.match({
            ok: () => undefined,
            err: (error) => options.warn("Native thread retention deferred", error),
          });
        }
      }
      yield* flushSurfaceSends();
      yield* resources.reconcileReferences();
      yield* surface.pruneDeleted();
      yield* store.pruneReplay();

      return Result.ok(undefined);
    });
  }
  function listDirectSessionIds() {
    return store.listDirectThreadIds().map((ids) => ids.map(nativeSessionId));
  }
  function scopedResources(request: NativeRunnerRequest) {
    return resources.scopedAccess(parseNativeRequestEnvelope(request)?.starterUserId ?? "");
  }
  function scopedThreads(request: NativeRunnerRequest) {
    return search.forThread(parseNativeRequestEnvelope(request)?.threadId ?? "");
  }
  function wakeLookupFailure(error: NativeStoreError): ResultType<JobWakeDelivery, Error> {
    if (error._tag !== "NativeStoreFailure") return Result.err(error);
    if (error.code === "not-found" || error.code === "forbidden") return Result.ok("abandon");
    return Result.err(error);
  }
  function isThreadClosed(threadId: string): boolean {
    return store.getThreadRecord(threadId).match({
      ok: (thread) => thread.deleted || thread.archived,
      err: (error) => error._tag === "NativeStoreFailure" && error.code === "not-found",
    });
  }
  /** A thread runs with the tool access of its starter, and `userId` must still be able to use it. */
  function canRunCommands(input: { threadId: string; userId: string | null }): boolean | undefined {
    return store
      .getThreadRecord(input.threadId)
      .andThen((thread) =>
        store
          .authorizeThread(input.userId ?? thread.starterId, thread.id, true)
          .andThen(() => store.getUser(thread.starterId)),
      )
      .match({
        ok: (starter) => starter.toolMode === "full",
        err: (error) =>
          error._tag === "NativeStoreFailure" &&
          (error.code === "not-found" || error.code === "forbidden")
            ? false
            : undefined,
      });
  }
  /**
   * The turn stays hidden unless the agent writes a reply. A scheduled run then also shows its
   * card.
   */
  function deliverJobWake(input: {
    readonly wakeId: string;
    readonly threadId: string;
    readonly userId: string | null;
    readonly text: string;
    readonly scheduledRun?: ScheduledRunCard;
    readonly scheduledWake?: ScheduledWake;
  }): ResultType<JobWakeDelivery, Error> {
    const found = store.getThreadRecord(input.threadId);
    if (found.isErr()) return wakeLookupFailure(found.error);
    const thread = found.value;
    if (thread.deleted || thread.archived) return Result.ok("abandon");
    if (thread.mutationPending) return Result.ok("unavailable");
    const actorId = input.userId ?? thread.starterId;
    const authorized = store.authorizeThread(actorId, thread.id, true);
    if (authorized.isErr()) return wakeLookupFailure(authorized.error);
    const commandId = `${NATIVE_JOB_WAKE_COMMAND_PREFIX}${input.wakeId}`;
    // The thread can have changed since, which would make the same wake look like another command.
    const known = store.hasCommand(actorId, commandId);
    if (known.isErr()) return Result.err(known.error);
    if (known.value) {
      kick(thread.id);
      return Result.ok("accepted");
    }
    const model = resolveModel(thread.modelId).unwrapOr(null);
    if (!model) return Result.ok("unavailable");
    return store
      .acceptSurfaceInput(
        actorId,
        {
          threadId: thread.id,
          commandId,
          historyGeneration: thread.historyGeneration,
          text: input.text,
          attachmentIds: [],
          skillIds: [],
          // A scheduled run has a time to keep, so it joins a run that is at work.
          mode: input.scheduledRun ? "steer" : "followup",
        },
        "lilac",
        undefined,
        model,
        input.scheduledRun,
        input.scheduledWake,
      )
      .map((): JobWakeDelivery => {
        kick(thread.id);
        return "accepted";
      });
  }

  /** Native acceptance creates a command receipt before the input gets its own delivery ID. */
  function hasJobWake(input: {
    readonly wakeId: string;
    readonly threadId: string;
    readonly userId: string | null;
  }): ResultType<boolean, Error> {
    const commandId = `${NATIVE_JOB_WAKE_COMMAND_PREFIX}${input.wakeId}`;
    if (input.userId !== null) return store.hasCommand(input.userId, commandId);
    return store
      .getThreadRecord(input.threadId)
      .andThen((thread) => store.hasCommand(thread.starterId, commandId));
  }

  /** The wake of a closed thread is not waited for, so that the next one learns of the closure. */
  function isJobWakeUnfinished(input: {
    readonly wakeId: string;
    readonly threadId: string;
  }): ResultType<boolean, Error> {
    if (isThreadClosed(input.threadId)) return Result.ok(false);
    const commandId = `${NATIVE_JOB_WAKE_COMMAND_PREFIX}${input.wakeId}`;
    return store
      .listPendingInputs(input.threadId)
      .map((inputs) => inputs.some((pending) => pending.commandId === commandId));
  }

  return Result.ok({
    deliverJobWake,
    hasJobWake,
    isJobWakeUnfinished,
    isThreadClosed,
    canRunCommands,
    descriptor,
    adapter,
    execution,
    resources,
    search,
    nativeAdapterForContext,
    resourceAccessForContext,
    attachmentOutput,
    requestSecret: secretRequests.request,
    createOutput,
    scopedResources,
    scopedThreads,
    hydrateConversationAttachments: (
      ref: Parameters<typeof hydrateNativeConversationAttachments>[1],
      remainingBytes: number,
    ) => hydrateNativeConversationAttachments({ store, surface, resources }, ref, remainingBytes),
    flushSurfaceSends,
    startOutput,
    startIngress,
    stopIngress,
    stopOutput,
    recoverOperator,
    maintain,
    listDirectSessionIds,
    updateCatalog,
  });
}

export type NativeRuntime = NonNullable<
  ReturnType<typeof createNativeRuntime> extends Promise<ResultType<infer Value, Error>>
    ? Value
    : never
>;
