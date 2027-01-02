import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import type { StoredResourceProviderTarget } from "@stanley2058/lilac-transcript/stored-message-materialization";
import type { ResolvedModelPlan, ModelCapabilityInfo } from "@stanley2058/lilac-utils";
import type { BuiltLevel1Toolset } from "../plugins";
import type { RunCorePrimaryLineage } from "@stanley2058/lilac-event-bus/run-primary-lineage";
import {
  buildExperimentalDownloadForAnthropicFallback,
  isAnthropicModelSpec,
  withStableAnthropicUpstreamOrder,
} from "./anthropic-fallback-media";
import { wrapLanguageModel, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import type {
  AiSdkPiAgentOptions,
  AiSdkPiAgent,
  TransformMessagesContext,
  HistoryProviderState,
} from "@stanley2058/lilac-agent";
import {
  AgentExternalHostFailed,
  attachAutoCompaction,
  classifyHistoryProviderFamily,
  compactWithOpenAIResponsesResult,
  hasMatchingOpenAIServerCompaction,
  hasOpenAIServerCompaction,
  materializeOpenAIServerCompaction,
} from "@stanley2058/lilac-agent";
import { signalExternalToolCallHost } from "@stanley2058/lilac-agent/agent-runtime-support";
import { AiSdkAgentAdapter } from "@stanley2058/lilac-agent/adapters/ai-sdk/adapter";
import { executeAiSdkModelCall } from "@stanley2058/lilac-agent/adapters/ai-sdk/model-call";
import { OpenAIResponsesAgentAdapter } from "@stanley2058/lilac-agent/adapters/openai-responses/adapter";
import { createResponsesTransport } from "@stanley2058/lilac-agent/adapters/openai-responses/transport";
import {
  CodexAgentAdapter,
  withCodexAudioInput,
} from "@stanley2058/lilac-agent/adapters/codex/adapter";
import {
  createResponsesDiagnostics,
  type ResponsesDiagnosticContext,
} from "@stanley2058/lilac-agent/adapters/openai-responses/diagnostics";
import { ClaudeCodeAgentAdapter } from "@stanley2058/lilac-claude-code-bridge";
import { env, type ResolvedModelRef, type CoreConfig } from "@stanley2058/lilac-utils";
import {
  codexAudioMediaType,
  createOpenAIResponsesSseModelProvider,
} from "@stanley2058/lilac-utils/model-provider";
import { resolveOpenAIResponsesConnectionOptions } from "@stanley2058/lilac-utils/openai-responses-connection";
import type { AgentRunProfile } from "../surface/bridge/bus-agent-runner/raw";
import type {
  TranscriptStore,
  TranscriptSnapshot,
} from "@stanley2058/lilac-transcript/transcript-store";
import {
  prepareCoreNamedHistoryView,
  shouldReplayCoreNamedHistory,
} from "./core-named-continuation";
import {
  prepareCorePrimaryHistoryView,
  shouldReplayCorePrimaryHistory,
} from "./core-primary-continuation";
import {
  applyCompleteLevel1Tools,
  resolveCoreClaudeCompactionSummaryModel,
  type CoreClaudeComposition,
} from "./claude-composition";
import {
  shouldEnableAnthropicPromptCache,
  toOpenAIPromptCacheKey,
  withDefaultAnthropicAutomaticPromptCache,
  withOpenAIPromptCacheKey,
  withOpenAIServerCompaction,
  withReasoningDisplayDefaultForAnthropicModels,
  withReasoningSummaryDefaultForOpenAIModels,
  withThoughtSummaryDefaultForGeminiModels,
  withProviderOptionsOnLastUserMessage,
  anthropicPromptCacheProviderOptions,
  type AnthropicPromptCacheTtl,
} from "./provider-options";

const openAIResponsesTransport = createResponsesTransport();

type AdapterOptions = Omit<AiSdkPiAgentOptions<ToolSet>, "adapterFactory">;
type CompactionOptions = Parameters<typeof attachAutoCompaction>[1];
export type CoreAgentBinding = {
  readonly resolved: ResolvedModelRef;
  readonly anthropicPromptCachingEnabled: boolean;
  readonly anthropicPromptCacheTtl: AnthropicPromptCacheTtl;
};
export function createCoreAgentAdapter(
  options: AdapterOptions,
  input: {
    readonly resolved: ResolvedModelRef;
    readonly anthropicPromptCacheTtl: AnthropicPromptCacheTtl;
    readonly claude: CoreClaudeComposition;
    readonly openai?: Parameters<typeof resolveOpenAIResponsesConnectionOptions>[0];
    readonly diagnosticContext?: ResponsesDiagnosticContext;
  },
) {
  const { resolved, claude } = input;
  const runtime = claude.namedRuntime ?? claude.primaryRuntime;
  if (resolved.provider === "claude-code") {
    return new ClaudeCodeAgentAdapter(options, {
      currentRun: () => claude.run ?? runtime?.currentRun() ?? null,
      prepareModelCall: runtime?.prepareModelCall,
      recordSuccessfulModelCall: runtime
        ? (messages) => runtime.recordSuccessfulModelCall(messages)
        : undefined,
      retireForRetry: runtime ? () => runtime.retireForRetry() : undefined,
    });
  }
  if (resolved.provider === "anthropic") {
    return new AiSdkAgentAdapter(options, (call) => {
      if (call.model !== resolved.model) return executeAiSdkModelCall(call);
      return executeAiSdkModelCall({
        ...call,
        providerOptions: withDefaultAnthropicAutomaticPromptCache({
          ...call,
          provider: resolved.provider,
          ttl: input.anthropicPromptCacheTtl,
          baseUrl: env.providers.anthropic.baseUrl,
          anthropicPromptCache: resolved.anthropicPromptCache,
        }),
      });
    });
  }
  if (resolved.provider === "codex" && options.model === resolved.model)
    return new CodexAgentAdapter(options, {
      model: resolved.modelId,
      transport: env.providers.codex.responsesTransport,
      diagnostics: createResponsesDiagnostics({
        ...input.diagnosticContext,
        provider: "codex",
        model: resolved.modelId,
      }),
    });
  const settings = input.openai ?? env.providers.openai;
  if (
    resolved.provider !== "openai" ||
    settings.responsesTransport === "sse" ||
    options.model !== resolved.model
  ) {
    const adapter = new AiSdkAgentAdapter(options);
    if (resolved.provider !== "openai" || options.model !== resolved.model) return adapter;
    const diagnostics = createResponsesDiagnostics({
      ...input.diagnosticContext,
      provider: "openai",
      model: resolved.modelId,
    });
    return {
      createExecution(context: Parameters<typeof adapter.createExecution>[0]) {
        diagnostics
          .withContext({ attemptId: context.attemptId })
          .log("responses adapter selected", {
            adapter: "ai-sdk",
            transport: "sse",
            steering: "boundary",
          });
        return adapter.createExecution(context);
      },
    };
  }
  const connection = resolveOpenAIResponsesConnectionOptions(settings);
  if (connection.isErr()) return signalCompositionHost(connection.error);
  return new OpenAIResponsesAgentAdapter({
    model: resolved.modelId,
    transport: settings.responsesTransport,
    nativeToolSearch: /^https:\/\/api\.openai\.com(?:\/|$)/u.test(connection.value.baseUrl),
    diagnostics: createResponsesDiagnostics({
      ...input.diagnosticContext,
      provider: "openai",
      model: resolved.modelId,
    }),
    connect: (signal, diagnostics) =>
      openAIResponsesTransport.connect(connection.value, signal, diagnostics),
    fallback: new AiSdkAgentAdapter({
      ...options,
      model: createOpenAIResponsesSseModelProvider().responses(resolved.modelId),
    }),
  });
}
function signalCompositionHost(error: Error): never {
  return signalExternalToolCallHost(
    new AgentExternalHostFailed({ cause: error, message: error.message }),
  );
}
export function createCoreAgentComposition(input: {
  readonly requireCurrentInput: () => void;
  readonly diagnosticContext?: ResponsesDiagnosticContext;
  readonly getBinding: () => CoreAgentBinding;
  readonly claude: CoreClaudeComposition;
  readonly getAgent: () => AiSdkPiAgent<ToolSet>;
  readonly runProfile: AgentRunProfile;
  readonly hasNamedContinuation: boolean;
  readonly getLineage: () => RunCorePrimaryLineage | undefined;
  readonly transcriptStore: TranscriptStore | undefined;
  readonly sourceMessages: readonly ModelMessage[];
  readonly sourceTranscript: TranscriptSnapshot | null;
  readonly sourceProviderState?: HistoryProviderState;
  readonly getCurrentTurnMessages: () => readonly ModelMessage[];
  readonly onReplayFallback: (error: Error) => void;
  readonly onUtilityModelFailure: Parameters<
    typeof resolveCoreClaudeCompactionSummaryModel
  >[0]["onFailure"];
}) {
  const runtime = input.claude.namedRuntime ?? input.claude.primaryRuntime;
  const externalToolRuntime = input.claude.run !== null || runtime !== null;
  const disabledReplayKeys = new Set<string>();
  let activeReplayKey: string | null = null;
  const configuredReplayKey = () => {
    const binding = input.getBinding();
    return binding.resolved.openaiServerCompaction
      ? `${binding.resolved.provider}:${binding.resolved.spec}`
      : undefined;
  };
  const prepareHistory = (
    messages: readonly ModelMessage[],
    context: TransformMessagesContext,
    fullBudget: boolean,
  ): readonly ModelMessage[] => {
    const configuredKey = configuredReplayKey();
    const replayKey =
      configuredKey && !disabledReplayKeys.has(configuredKey) ? configuredKey : undefined;
    activeReplayKey =
      configuredKey && hasMatchingOpenAIServerCompaction(messages, replayKey)
        ? (replayKey ?? null)
        : null;
    const materialized =
      configuredKey || hasOpenAIServerCompaction(messages)
        ? materializeOpenAIServerCompaction(messages, replayKey)
        : messages;
    const projected = projectHistory(materialized, context, fullBudget);
    if (
      configuredKey &&
      disabledReplayKeys.has(configuredKey) &&
      hasMatchingOpenAIServerCompaction(messages, configuredKey)
    ) {
      input.getAgent().replaceMessages(materializeOpenAIServerCompaction(messages, undefined), {
        reason: "compaction",
        preserveRecoveryCheckpoint: true,
      });
      disabledReplayKeys.delete(configuredKey);
    }
    return projected;
  };
  const projectHistory = (
    messages: readonly ModelMessage[],
    context: TransformMessagesContext,
    fullBudget: boolean,
  ): readonly ModelMessage[] => {
    if (input.claude.namedRuntime) return input.claude.namedRuntime.prepareHistoryView(messages);
    if (input.claude.primaryRuntime)
      return fullBudget
        ? input.claude.primaryRuntime.prepareFullBudgetView(messages, context.canonicalStartIndex)
        : input.claude.primaryRuntime.prepareHistoryView(messages);
    const binding = input.getBinding();
    const targetFamily = classifyHistoryProviderFamily({ type: binding.resolved.provider });
    if (input.runProfile === "primary") {
      const lineage = input.getLineage();
      return prepareCorePrimaryHistoryView({
        canonicalMessages: messages,
        lineage,
        sourceProviderState: input.sourceProviderState,
        replayHistoricalPrefix: shouldReplayCorePrimaryHistory({
          lineage,
          canonicalMessages: messages,
          canonicalStartIndex: context.canonicalStartIndex,
          historicalEnd: lineage?.currentCanonicalStart ?? 0,
          store: input.transcriptStore ?? {},
          targetFamily,
        }),
        targetFamily,
        canonicalStartIndex: context.canonicalStartIndex,
      });
    }
    if (!input.hasNamedContinuation) return messages;
    return prepareCoreNamedHistoryView({
      canonicalMessages: messages,
      sourceMessages: input.sourceMessages,
      currentTurnMessages: input.getCurrentTurnMessages(),
      replayHistoricalPrefix: shouldReplayCoreNamedHistory({
        sourceTranscript: input.sourceTranscript,
        targetFamily,
      }),
    });
  };
  const recoverProtocolFailure = (
    error: Error,
    context: Parameters<NonNullable<CompactionOptions["baseTurnErrorHandler"]>>[1],
  ): boolean => {
    if (
      !activeReplayKey ||
      context.phase !== "model-call" ||
      !context.retrySafety.canRetry ||
      context.abortSignal?.aborted
    )
      return false;
    disabledReplayKeys.add(activeReplayKey);
    activeReplayKey = null;
    input.onReplayFallback(error);
    return true;
  };
  const compactionModel = (model: LanguageModel): LanguageModel => {
    input.requireCurrentInput();
    if (typeof model === "string") return model;
    // The SDK can retry the same chunk or server request without re-entering preflight.
    return wrapLanguageModel({
      model,
      middleware: {
        specificationVersion: "v4",
        wrapStream: ({ doStream }) => {
          input.requireCurrentInput();
          return doStream();
        },
      },
    });
  };
  const compaction: Pick<
    CompactionOptions,
    | "summaryModel"
    | "thresholdInputSource"
    | "inputEstimateFloor"
    | "decorateRequestPayload"
    | "serverCompaction"
    | "serverCompactionEnabled"
  > = {
    summaryModel: () => {
      if (!externalToolRuntime) return compactionModel(input.getAgent().state.model);
      return compactionModel(
        resolveCoreClaudeCompactionSummaryModel({
          run: input.claude.run ?? runtime?.currentRun() ?? null,
          fallback: () => input.getBinding().resolved.model,
          onFailure: input.onUtilityModelFailure,
        }),
      );
    },
    thresholdInputSource: externalToolRuntime ? "transcript-estimate" : "usage",
    inputEstimateFloor: runtime ? (estimate) => runtime.inputEstimateFloor(estimate) : undefined,
    decorateRequestPayload: (payload) => {
      const requestPayload =
        payload.length === 0 && runtime
          ? [{ role: "user" as const, content: "Continue after the completed tool call." }]
          : [...payload];
      const binding = input.getBinding();
      return binding.anthropicPromptCachingEnabled
        ? withProviderOptionsOnLastUserMessage(
            requestPayload,
            anthropicPromptCacheProviderOptions(binding.anthropicPromptCacheTtl),
          )
        : requestPayload;
    },
    serverCompaction: async ({ messages, portableSummary, context, abortSignal }) => {
      const replayKey = configuredReplayKey();
      if (!replayKey)
        return signalCompositionHost(
          new Error("OpenAI server compaction is disabled for the active model"),
        );
      const agent = input.getAgent();
      const compacted = await compactWithOpenAIResponsesResult({
        model: compactionModel(agent.state.model),
        replayKey,
        portableSummary,
        messages,
        system: context?.system ?? agent.state.system,
        tools: context?.tools,
        providerOptions:
          input.getBinding().resolved.provider === "codex"
            ? withCodexAudioInput(messages, agent.state.providerOptions)
            : agent.state.providerOptions,
        reasoning: agent.state.reasoning,
        abortSignal,
      });
      if (compacted.isErr()) return signalCompositionHost(compacted.error);
      return compacted.value;
    },
    serverCompactionEnabled: () => {
      const key = configuredReplayKey();
      return key !== undefined && !disabledReplayKeys.has(key);
    },
  };
  const configureOptions = (
    options: AiSdkPiAgentOptions<ToolSet>,
    host: {
      hasModelFallback: boolean;
      refreshTools: NonNullable<AiSdkPiAgentOptions<ToolSet>["beforeStep"]>;
    },
  ): AiSdkPiAgentOptions<ToolSet> => ({
    ...options,
    model: input.claude.run?.agentModel ?? options.model,
    adapterFactory: (latest) =>
      createCoreAgentAdapter(latest, {
        resolved: input.getBinding().resolved,
        anthropicPromptCacheTtl: input.getBinding().anthropicPromptCacheTtl,
        claude: input.claude,
        diagnosticContext: input.diagnosticContext,
      }),
    ...(host.hasModelFallback || runtime ? { streamTextMaxRetries: 0 } : {}),
    beforeStep: externalToolRuntime ? undefined : host.refreshTools,
    sendToolsToModel: !externalToolRuntime,
  });
  const initializeTools = (agent: AiSdkPiAgent<ToolSet>, toolset: BuiltLevel1Toolset) => {
    if (externalToolRuntime) applyCompleteLevel1Tools(agent, toolset);
  };
  const retireForRetry = async () => {
    await runtime?.retireForRetry();
  };
  return {
    configureOptions,
    initializeTools,
    retireForRetry,
    prepareHistory,
    recoverProtocolFailure,
    compaction,
  };
}

export function prepareCoreProviderBinding(input: {
  readonly resolved: ResolvedModelRef;
  readonly reasoningDisplay: CoreConfig["agent"]["reasoningDisplay"];
  readonly systemPrompt: string;
  readonly sessionId: string;
  readonly anthropicPromptCacheTtl: AnthropicPromptCacheTtl;
  readonly blobStore: BlobStore;
}) {
  const { resolved, reasoningDisplay, systemPrompt, sessionId, blobStore } = input;
  const { anthropicPromptCacheTtl } = input;
  const anthropicModel = isAnthropicModelSpec(resolved.spec);
  const anthropicPromptCachingEnabled = shouldEnableAnthropicPromptCache({
    spec: resolved.spec,
    anthropicPromptCache: resolved.anthropicPromptCache,
  });

  const providerOptionsWithOpenAIReasoningSummary = withReasoningSummaryDefaultForOpenAIModels({
    reasoningDisplay,
    provider: resolved.provider,
    modelId: resolved.modelId,
    providerOptions: resolved.providerOptions,
  });
  const providerOptionsWithReasoningDisplay = withReasoningDisplayDefaultForAnthropicModels({
    reasoningDisplay,
    provider: resolved.provider,
    modelId: resolved.modelId,
    providerOptions: providerOptionsWithOpenAIReasoningSummary,
  });
  const providerOptionsWithGeminiThoughtSummary = withThoughtSummaryDefaultForGeminiModels({
    reasoningDisplay,
    provider: resolved.provider,
    modelId: resolved.modelId,
    providerOptions: providerOptionsWithReasoningDisplay,
  });
  const providerOptionsWithPromptCacheKey =
    resolved.provider === "openai" || resolved.provider === "codex"
      ? withOpenAIPromptCacheKey(
          providerOptionsWithGeminiThoughtSummary,
          toOpenAIPromptCacheKey(sessionId),
        )
      : providerOptionsWithGeminiThoughtSummary;
  const providerOptionsWithServerCompaction = resolved.openaiServerCompaction
    ? withOpenAIServerCompaction(providerOptionsWithPromptCacheKey)
    : providerOptionsWithPromptCacheKey;
  const providerOptionsForAgent = anthropicModel
    ? withStableAnthropicUpstreamOrder(resolved.provider, providerOptionsWithServerCompaction)
    : providerOptionsWithServerCompaction;

  const agentSystem = anthropicPromptCachingEnabled
    ? {
        role: "system" as const,
        content: systemPrompt,
        providerOptions: anthropicPromptCacheProviderOptions(anthropicPromptCacheTtl),
      }
    : systemPrompt;
  const experimentalDownload = buildExperimentalDownloadForAnthropicFallback({
    blobStore,
    spec: resolved.spec,
    provider: resolved.provider,
    providerOptions: providerOptionsForAgent,
  });
  return {
    anthropicPromptCachingEnabled,
    anthropicPromptCacheTtl,
    providerOptionsForAgent,
    agentSystem,
    experimentalDownload,
  };
}

export function supportsCoreModelFallback(
  resolved: ResolvedModelRef,
  fallbackCount: number,
): boolean {
  return resolved.provider !== "claude-code" && fallbackCount > 0;
}

export function resolveStoredResourceProviderTarget(input: {
  readonly provider: ResolvedModelRef["provider"];
  readonly capability: Pick<ModelCapabilityInfo, "attachment" | "modalities"> | null;
}): StoredResourceProviderTarget {
  if (input.provider === "claude-code") {
    return {
      family: "claude-code",
      supportsImage: true,
      supportsStaticGif: true,
      supportsPdf: false,
    };
  }
  const supportsAttachments = input.capability?.attachment === true;
  const inputModalities = input.capability?.modalities?.input ?? [];
  return {
    family: "ai-sdk",
    supportsImage: supportsAttachments && inputModalities.includes("image"),
    supportsStaticGif: ["codex", "openai", "anthropic", "openrouter"].includes(input.provider),
    // The Codex backend rejects PDF input files even when the model catalog lists PDF input.
    supportsPdf:
      input.provider !== "codex" && supportsAttachments && inputModalities.includes("pdf"),
    // The regular OpenAI Responses encoder rejects inline audio files.
    supportsAudio:
      input.provider !== "openai" && supportsAttachments && inputModalities.includes("audio"),
    ...(input.provider === "codex" ? { audioMediaType: codexAudioMediaType } : {}),
    supportsVideo: supportsAttachments && inputModalities.includes("video"),
  };
}

const UNKNOWN_MEDIA_CAPABILITY = {
  attachment: true,
  modalities: { input: ["text", "image", "pdf", "audio", "video"] },
} satisfies Pick<ModelCapabilityInfo, "attachment" | "modalities">;

/**
 * Without catalog capabilities, the model view keeps media and leaves rejections to the retry
 * path, but still applies limits a provider always has, such as Codex rejecting PDFs.
 */
export function resolveModelViewMediaTarget(input: {
  readonly provider: ResolvedModelRef["provider"];
  readonly capability: ModelCapabilityInfo | null;
}): StoredResourceProviderTarget {
  return resolveStoredResourceProviderTarget({
    provider: input.provider,
    capability: input.capability ?? UNKNOWN_MEDIA_CAPABILITY,
  });
}

export function selectNextNativeModelFallback(params: {
  plan: ResolvedModelPlan;
  activeIndex: number;
  onSkipClaudeCode?: (candidate: ResolvedModelRef, index: number) => void;
}): { candidate: ResolvedModelRef; index: number } | null {
  const candidates = [params.plan.head, ...params.plan.fallbacks];
  const current = candidates[params.activeIndex];
  if (!current) return null;
  const latchedFamily = classifyHistoryProviderFamily({
    type: params.plan.head.provider,
  });
  if (latchedFamily === "claude-code") return null;

  for (let index = params.activeIndex + 1; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (!candidate) continue;
    if (classifyHistoryProviderFamily({ type: candidate.provider }) !== latchedFamily) {
      params.onSkipClaudeCode?.(candidate, index);
      continue;
    }
    return { candidate, index };
  }
  return null;
}
