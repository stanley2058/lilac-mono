import type { LanguageModel } from "ai";
import { Result, TaggedError, type Result as ResultType } from "better-result";

import {
  providers,
  routeOpenAICompatibleModel,
  type OpenAICompatibleServers,
  type Providers,
  withToolMediaInUserMessages,
} from "./model-provider";
import type {
  ConfiguredModelChainEntry,
  ConfiguredModelRef,
  CoreConfig,
  JSONObject,
  JSONValue,
  ModelReasoningEffort,
} from "./core-config";
import { createLogger } from "./logging";
import { isRecord } from "./runtime-utils";
import { parseModelSpecifierResult } from "./model-capability";
import {
  formatModelProviderOptionWarning,
  normalizeConfiguredModelProviderOptions,
  validateModelProviderOptions,
} from "./model-provider-option-validation";

import { modelRuleDefaults, mergeModelOptions } from "./model-rules";

const logger = createLogger({ module: "utils:model-slot" });
const warnedProviderOptions = new Set<string>();

export type ModelSlot = "main" | "fast";

export type ResolvedModelSlot = {
  slot: ModelSlot;
  alias?: string;
  /** `provider/model` format. */
  spec: string;
  provider: string;
  modelId: string;
  model: LanguageModel;
  /** May include multiple provider namespaces. */
  providerOptions?: { [x: string]: JSONObject };
  reasoning?: ModelReasoningEffort;
  /** Responses API commentary phase, for OpenAI/Codex providers. */
  responseCommentary?: boolean;
  openaiServerCompaction?: true;
  /** Cache override encoded as a legacy opt-in or an opt-out. Omission uses the route default. */
  anthropicPromptCache?: boolean;
  /** Durable workflow candidates may retain the display policy from their dispatch. */
  reasoningDisplay?: CoreConfig["agent"]["reasoningDisplay"];
};

export type ResolvedModelRef = Omit<ResolvedModelSlot, "slot">;

export type ResolvedModelPlan = {
  head: ResolvedModelRef;
  fallbacks: readonly ResolvedModelRef[];
};

export class ModelResolutionFailed extends TaggedError("ModelResolutionFailed")<{
  readonly issue:
    | "invalid-spec"
    | "durable-mismatch"
    | "unsupported-compaction-provider"
    | "unknown-alias"
    | "invalid-alias-target"
    | "unknown-provider"
    | "provider-not-configured"
    | "invalid-server-compaction-option";
  readonly source: string;
  readonly message: string;
}> {}

export type DurableJsonValue =
  | null
  | string
  | number
  | boolean
  | DurableJsonObject
  | DurableJsonArray;
export interface DurableJsonObject {
  [key: string]: DurableJsonValue;
}
export interface DurableJsonArray extends Array<DurableJsonValue> {}

type DurableResolvedModelRequestBase = {
  alias?: string;
  spec: string;
  provider: string;
  modelId: string;
  providerOptions?: Record<string, DurableJsonObject>;
  reasoning?: ModelReasoningEffort;
  responseCommentary?: boolean;
  openaiServerCompaction?: true;
  anthropicPromptCache?: boolean;
  reasoningDisplay: CoreConfig["agent"]["reasoningDisplay"];
};

export type DurableResolvedModelRequest = DurableResolvedModelRequestBase & {
  /** Optional for compatibility with policies persisted before model fallback support. */
  fallbacks?: DurableResolvedModelRequestBase[];
};

export function toDurableResolvedModelRequest(
  resolved: ResolvedModelRef,
  reasoningDisplay: CoreConfig["agent"]["reasoningDisplay"],
): DurableResolvedModelRequest {
  const compactJsonObject = (value: JSONObject): DurableJsonObject =>
    Object.fromEntries(
      Object.entries(value).flatMap(([key, child]) =>
        child === undefined ? [] : [[key, compactJsonValue(child)]],
      ),
    );
  const compactJsonValue = (value: JSONValue): DurableJsonValue => {
    if (value === null || typeof value !== "object") return value;
    if (isRecord(value)) return compactJsonObject(value);
    return value.map(compactJsonValue);
  };
  const providerOptions = resolved.providerOptions
    ? Object.fromEntries(
        Object.entries(resolved.providerOptions).map(([key, value]) => [
          key,
          compactJsonObject(value),
        ]),
      )
    : undefined;
  return {
    ...(resolved.alias ? { alias: resolved.alias } : {}),
    spec: resolved.spec,
    provider: resolved.provider,
    modelId: resolved.modelId,
    ...(providerOptions ? { providerOptions } : {}),
    ...(resolved.reasoning ? { reasoning: resolved.reasoning } : {}),
    ...(resolved.responseCommentary ? { responseCommentary: true } : {}),
    ...(resolved.openaiServerCompaction ? { openaiServerCompaction: true } : {}),
    ...(resolved.anthropicPromptCache !== undefined
      ? { anthropicPromptCache: resolved.anthropicPromptCache }
      : {}),
    reasoningDisplay: resolved.reasoningDisplay ?? reasoningDisplay,
  };
}

export function toDurableResolvedModelPlan(
  plan: ResolvedModelPlan,
  reasoningDisplay: CoreConfig["agent"]["reasoningDisplay"],
): DurableResolvedModelRequest {
  return {
    ...toDurableResolvedModelRequest(plan.head, reasoningDisplay),
    fallbacks: plan.fallbacks.map((fallback) =>
      toDurableResolvedModelRequest(fallback, reasoningDisplay),
    ),
  };
}

export function fromDurableResolvedModelRequestResult(
  request: DurableResolvedModelRequest,
  openAICompatibleServers?: OpenAICompatibleServers,
): ResultType<ResolvedModelRef, ModelResolutionFailed> {
  const parsed = parseModelSpecifierResult(request.spec);
  if (parsed.isErr()) {
    return Result.err(
      new ModelResolutionFailed({
        issue: "invalid-spec",
        source: "durable model request",
        message: parsed.error.message,
      }),
    );
  }
  if (parsed.value.provider !== request.provider || parsed.value.model !== request.modelId) {
    return Result.err(
      new ModelResolutionFailed({
        issue: "durable-mismatch",
        source: "durable model request",
        message: "Durable model request does not match its canonical model spec",
      }),
    );
  }
  if (
    request.openaiServerCompaction &&
    request.provider !== "openai" &&
    request.provider !== "codex"
  ) {
    return Result.err(
      new ModelResolutionFailed({
        issue: "unsupported-compaction-provider",
        source: "durable model request",
        message: "Durable OpenAI server compaction is supported only by openai and codex providers",
      }),
    );
  }
  const model = createProviderModelResult(
    request.provider,
    request.modelId,
    "durable model request",
    `Provider '${request.provider}' is not configured for durable dispatch`,
    openAICompatibleServers,
  );
  if (model.isErr()) return Result.err(model.error);
  const providerOptions =
    request.provider === "codex"
      ? withCodexRequestOptions(request.providerOptions)
      : request.providerOptions;
  return Result.ok({
    ...(request.alias ? { alias: request.alias } : {}),
    spec: request.spec,
    provider: request.provider,
    modelId: request.modelId,
    model: model.value,
    ...(providerOptions ? { providerOptions } : {}),
    ...(request.reasoning ? { reasoning: request.reasoning } : {}),
    ...(request.responseCommentary ? { responseCommentary: true } : {}),
    ...(request.openaiServerCompaction ? { openaiServerCompaction: true } : {}),
    ...(request.anthropicPromptCache !== undefined
      ? { anthropicPromptCache: request.anthropicPromptCache }
      : {}),
    reasoningDisplay: request.reasoningDisplay,
  });
}

export function fromDurableResolvedModelPlanResult(
  request: DurableResolvedModelRequest,
  openAICompatibleServers?: OpenAICompatibleServers,
): ResultType<ResolvedModelPlan, ModelResolutionFailed> {
  const head = fromDurableResolvedModelRequestResult(request, openAICompatibleServers);
  if (head.isErr()) return Result.err(head.error);
  const fallbacks: ResolvedModelRef[] = [];
  for (const fallback of request.fallbacks ?? []) {
    const resolved = fromDurableResolvedModelRequestResult(fallback, openAICompatibleServers);
    if (resolved.isErr()) return Result.err(resolved.error);
    fallbacks.push(resolved.value);
  }
  return Result.ok({ head: head.value, fallbacks });
}

function cloneJson(value: JSONValue): JSONValue {
  if (Array.isArray(value)) return value.map(cloneJson);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, JSONValue | undefined>;
    const next: Record<string, JSONValue | undefined> = {};
    for (const [k, v] of Object.entries(source)) {
      next[k] = v === undefined ? undefined : cloneJson(v as JSONValue);
    }
    return next;
  }
  return value;
}

function deepMergeJson(base: JSONValue, override: JSONValue): JSONValue {
  if (Array.isArray(base) || Array.isArray(override)) {
    return cloneJson(override);
  }

  if (
    base !== null &&
    typeof base === "object" &&
    override !== null &&
    typeof override === "object"
  ) {
    const baseRecord = base as Record<string, JSONValue | undefined>;
    const overrideRecord = override as Record<string, JSONValue | undefined>;
    const out: Record<string, JSONValue | undefined> = {};

    const baseEntries = Object.entries(baseRecord);
    for (const [k, v] of baseEntries) {
      out[k] = v === undefined ? undefined : cloneJson(v as JSONValue);
    }

    for (const [k, vOverride] of Object.entries(overrideRecord)) {
      if (vOverride === undefined) continue;

      const vBase = baseRecord[k];
      if (vBase === undefined) {
        out[k] = cloneJson(vOverride as JSONValue);
        continue;
      }

      out[k] = deepMergeJson(vBase as JSONValue, vOverride as JSONValue);
    }

    return out;
  }

  return cloneJson(override);
}

function deepMergeObjects(base?: JSONObject, override?: JSONObject): JSONObject | undefined {
  if (!base && !override) return undefined;
  if (!base) return cloneJson(override ?? {}) as JSONObject;
  if (!override) return cloneJson(base) as JSONObject;
  return deepMergeJson(base, override) as JSONObject;
}

function withOpenAIParallelToolCallsDefault(
  provider: string,
  providerOptions?: { [x: string]: JSONObject },
): { [x: string]: JSONObject } | undefined {
  if (provider !== "openai" && provider !== "codex") return providerOptions;

  const openaiOptions = providerOptions?.openai;
  if (
    openaiOptions !== null &&
    openaiOptions !== undefined &&
    typeof openaiOptions === "object" &&
    "parallelToolCalls" in openaiOptions
  ) {
    return providerOptions;
  }

  const base = providerOptions ?? {};

  return {
    ...base,
    openai: {
      ...(openaiOptions !== null && typeof openaiOptions === "object"
        ? (openaiOptions as JSONObject)
        : {}),
      parallelToolCalls: true,
    },
  };
}

function buildProviderOptionsResult(params: { provider: string; options?: JSONObject }): ResultType<
  {
    providerOptions?: { [x: string]: JSONObject };
    responseCommentary?: boolean;
    openaiServerCompaction?: true;
    anthropicPromptCache?: boolean;
  },
  ModelResolutionFailed
> {
  const options = params.options ?? {};

  const { anthropic_prompt_cache, openai_server_compaction, response_commentary } =
    options as JSONObject & {
      anthropic_prompt_cache?: JSONValue;
      openai_server_compaction?: JSONValue;
      response_commentary?: JSONValue;
    };
  const responseCommentary =
    response_commentary === true && (params.provider === "openai" || params.provider === "codex")
      ? true
      : undefined;

  let openaiServerCompaction: true | undefined;
  if (Object.hasOwn(options, "openai_server_compaction")) {
    if (openai_server_compaction !== true) {
      return Result.err(
        new ModelResolutionFailed({
          issue: "invalid-server-compaction-option",
          source: "model options",
          message: "Model option 'openai_server_compaction' must be literal boolean true",
        }),
      );
    }
    if (params.provider !== "openai" && params.provider !== "codex") {
      return Result.err(
        new ModelResolutionFailed({
          issue: "unsupported-compaction-provider",
          source: "model options",
          message:
            "Model option 'openai_server_compaction' is supported only by openai and codex providers",
        }),
      );
    }
    openaiServerCompaction = true;
  }

  let anthropicPromptCache: boolean | undefined;
  if (anthropic_prompt_cache === "legacy") anthropicPromptCache = true;
  if (anthropic_prompt_cache === false) anthropicPromptCache = false;

  const provider = params.provider;
  const providerOptions = normalizeConfiguredModelProviderOptions(provider, options);
  const requestOptions =
    provider === "codex" ? withCodexRequestOptions(providerOptions) : providerOptions;

  return Result.ok({
    providerOptions: withOpenAIParallelToolCallsDefault(provider, requestOptions),
    responseCommentary,
    openaiServerCompaction,
    anthropicPromptCache,
  });
}

function withCodexRequestOptions(
  providerOptions?: Record<string, JSONObject>,
): Record<string, JSONObject> {
  const { instructions: _instructions, ...openai } = providerOptions?.openai ?? {};
  return {
    ...providerOptions,
    openai: { ...openai, systemMessageMode: "developer", store: false },
  };
}

function resolveModelSpecFromRawResult(
  cfg: CoreConfig,
  raw: string,
  source: string,
): ResultType<
  {
    spec: string;
    alias?: string;
    presetOptions?: JSONObject;
    presetReasoning?: ModelReasoningEffort;
  },
  ModelResolutionFailed
> {
  if (raw.includes("/")) {
    const defaults = modelRuleDefaults(cfg, raw);
    return Result.ok({
      spec: raw,
      presetOptions: defaults.options,
      presetReasoning: defaults.reasoning,
    });
  }

  const alias = raw;
  const preset = cfg.models.def?.[alias];
  if (!preset) {
    const available = Object.keys(cfg.models.def ?? {}).slice(0, 10);
    const hint =
      available.length > 0
        ? ` Available aliases (sample): ${available.join(", ")}`
        : " No aliases are configured under models.def.";
    return Result.err(
      new ModelResolutionFailed({
        issue: "unknown-alias",
        source,
        message: `Unknown model alias '${alias}' (${source}).${hint}`,
      }),
    );
  }

  if (!preset.model.includes("/")) {
    return Result.err(
      new ModelResolutionFailed({
        issue: "invalid-alias-target",
        source,
        message: `Invalid models.def.${alias}.model: expected provider/model format (got '${preset.model}')`,
      }),
    );
  }

  return Result.ok({
    spec: preset.model,
    alias,
    presetOptions: mergeModelOptions(modelRuleDefaults(cfg, preset.model).options, preset.options),
    presetReasoning: preset.reasoning ?? modelRuleDefaults(cfg, preset.model).reasoning,
  });
}

export function openAICompatibleServersOf(cfg: CoreConfig): OpenAICompatibleServers {
  return cfg.models.providers?.openaiCompatible ?? {};
}

function createProviderModelResult(
  provider: string,
  modelId: string,
  source: string,
  notConfiguredMessage: string,
  openAICompatibleServers?: OpenAICompatibleServers,
): ResultType<LanguageModel, ModelResolutionFailed> {
  if (provider === "openai-compatible") {
    return routeOpenAICompatibleModel(modelId, openAICompatibleServers)
      .map((route) =>
        withToolMediaInUserMessages("openai-compatible", route.provider(route.modelId)),
      )
      .mapError((error) =>
        error.reason === "no-model"
          ? new ModelResolutionFailed({ issue: "invalid-spec", source, message: error.message })
          : new ModelResolutionFailed({
              issue: "provider-not-configured",
              source,
              message: `${notConfiguredMessage}: ${error.message}`,
            }),
      );
  }
  if (provider === "groq" && providers.groq)
    return Result.ok(withToolMediaInUserMessages("groq", providers.groq(modelId)));
  const p = providers[provider as Providers];
  if (typeof p !== "function") {
    return Result.err(
      new ModelResolutionFailed({
        issue: "provider-not-configured",
        source,
        message: notConfiguredMessage,
      }),
    );
  }
  return Result.ok(p(modelId));
}

function resolveModelResult(params: {
  source: string;
  spec: string;
  alias?: string;
  options?: JSONObject;
  reasoning?: ModelReasoningEffort;
  openAICompatibleServers: OpenAICompatibleServers;
}): ResultType<ResolvedModelRef, ModelResolutionFailed> {
  const parsed = parseModelSpecifierResult(params.spec);
  if (parsed.isErr()) {
    return Result.err(
      new ModelResolutionFailed({
        issue: "invalid-spec",
        source: params.source,
        message: parsed.error.message,
      }),
    );
  }
  const { provider, model: modelId } = parsed.value;
  const builtOptions = buildProviderOptionsResult({
    provider,
    options: params.options,
  });
  if (builtOptions.isErr()) return Result.err(builtOptions.error);
  const { providerOptions, responseCommentary, openaiServerCompaction, anthropicPromptCache } =
    builtOptions.value;

  const hasProvider = Object.prototype.hasOwnProperty.call(providers, provider);
  if (!hasProvider) {
    return Result.err(
      new ModelResolutionFailed({
        issue: "unknown-provider",
        source: params.source,
        message: `Unknown provider '${provider}' (${params.source}='${params.alias ?? params.spec}')`,
      }),
    );
  }
  const model = createProviderModelResult(
    provider,
    modelId,
    params.source,
    `Provider '${provider}' is not configured (${params.source}='${params.alias ?? params.spec}')`,
    params.openAICompatibleServers,
  );
  if (model.isErr()) return Result.err(model.error);

  for (const warning of validateModelProviderOptions(providerOptions)) {
    const warningKey = `${params.source}:${warning.namespace}:${warning.option}`;
    if (warnedProviderOptions.has(warningKey)) continue;
    warnedProviderOptions.add(warningKey);

    logger.warn(formatModelProviderOptionWarning(warning, params.source));
  }

  return Result.ok({
    alias: params.alias,
    spec: params.spec,
    provider,
    modelId,
    model: model.value,
    providerOptions,
    reasoning: params.reasoning,
    responseCommentary,
    openaiServerCompaction,
    anthropicPromptCache,
  });
}

export function resolveModelRefResult(
  cfg: CoreConfig,
  ref: ConfiguredModelRef,
  source: string,
): ResultType<ResolvedModelRef, ModelResolutionFailed> {
  const base = resolveModelSpecFromRawResult(cfg, ref.model, source);
  if (base.isErr()) return Result.err(base.error);
  const baseValue = base.value;
  const mergedOptions = deepMergeObjects(baseValue.presetOptions, ref.options);
  const reasoning = ref.reasoning ?? baseValue.presetReasoning;
  return resolveModelResult({
    source,
    spec: baseValue.spec,
    alias: baseValue.alias,
    options: mergedOptions,
    reasoning,
    openAICompatibleServers: openAICompatibleServersOf(cfg),
  });
}

export function resolveModelChainResult(
  cfg: CoreConfig,
  entries: readonly ConfiguredModelChainEntry[],
  source: string,
  reasoningOverride?: ModelReasoningEffort,
): ResultType<ResolvedModelRef[], ModelResolutionFailed> {
  const resolved: ResolvedModelRef[] = [];
  for (const [index, entry] of entries.entries()) {
    const ref = typeof entry === "string" ? { model: entry } : entry;
    const model = resolveModelRefResult(
      cfg,
      reasoningOverride === undefined ? ref : { ...ref, reasoning: reasoningOverride },
      `${source}[${index}]`,
    );
    if (model.isErr()) return Result.err(model.error);
    resolved.push(model.value);
  }
  return Result.ok(resolved);
}

export function resolveModelPlanResult(
  cfg: CoreConfig,
  params: {
    head: ConfiguredModelRef;
    fallback?: readonly ConfiguredModelChainEntry[];
    headSource: string;
    fallbackSource: string;
    reasoningOverride?: ModelReasoningEffort;
  },
): ResultType<ResolvedModelPlan, ModelResolutionFailed> {
  const aliasFallback = params.head.model.includes("/")
    ? undefined
    : cfg.models.def[params.head.model]?.fallback;
  const fallback = params.fallback ?? aliasFallback ?? [];
  const fallbackSource =
    params.fallback === undefined && aliasFallback !== undefined
      ? `models.def.${params.head.model}.fallback`
      : params.fallbackSource;
  const head = resolveModelRefResult(
    cfg,
    params.reasoningOverride === undefined
      ? params.head
      : { ...params.head, reasoning: params.reasoningOverride },
    params.headSource,
  );
  if (head.isErr()) return Result.err(head.error);
  const fallbacks = resolveModelChainResult(
    cfg,
    fallback,
    fallbackSource,
    params.reasoningOverride,
  );
  if (fallbacks.isErr()) return Result.err(fallbacks.error);

  return Result.ok({ head: head.value, fallbacks: fallbacks.value });
}

export function withModelPlanReasoning(
  plan: ResolvedModelPlan,
  reasoning: ModelReasoningEffort,
): ResolvedModelPlan {
  return {
    head: { ...plan.head, reasoning },
    fallbacks: plan.fallbacks.map((fallback) => ({ ...fallback, reasoning })),
  };
}

export function resolveModelSlotResult(
  cfg: CoreConfig,
  slot: ModelSlot,
): ResultType<ResolvedModelSlot, ModelResolutionFailed> {
  return resolveModelRefResult(cfg, cfg.models[slot], `models.${slot}.model`).map((resolved) => ({
    slot,
    ...resolved,
  }));
}
