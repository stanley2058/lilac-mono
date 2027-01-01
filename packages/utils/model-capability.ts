import type { LanguageModelUsage } from "ai";
import { Result, TaggedError, type Result as ResultType } from "better-result";
import type {
  ModelCatalog,
  ModelCost,
  ModelLimits,
  ModelsDevProviderInfo,
  ModelsDevModel,
} from "./model-catalog-schema";
import { modelCatalogCache } from "./model-catalog-cache";
import { catalogSection, catalogUpstream } from "./model-catalog-curation";
import { claudeAliasTarget } from "./model-catalog-family";
export type { ModelCost, ModelLimits } from "./model-catalog-schema";

export type ModelSpecifier = string;

export type ModelModality = "text" | "image" | "audio" | "video" | "pdf";

export type ModelCapabilityInfo = {
  provider: string;
  model: string;
  name?: string;
  family?: string;
  env?: string[];
  npm?: string;
  doc?: string;
  attachment?: boolean;
  cost?: ModelCost;
  limit: ModelLimits;
  modalities?: {
    input: ModelModality[];
    output?: ModelModality[];
  };
};

export type ModelCapabilityOverride = {
  inherit?: ModelSpecifier;
  cost?: Omit<Partial<ModelCost>, "context_over_200k" | "tiers"> & {
    context_over_200k?: Partial<NonNullable<ModelCost["context_over_200k"]>>;
  };
  limit?: {
    context?: number;
    default?: number;
    output?: number;
  };
  attachment?: boolean;
  modalities?: {
    input?: ModelModality[];
    output?: ModelModality[];
  };
};

export type ModelCapabilityOverrides = Record<ModelSpecifier, ModelCapabilityOverride>;

export type ModelCapabilityOptions = {
  overrides?: ModelCapabilityOverrides;
  providerAliases?: Record<string, string>;
  forceUnknownProviders?: readonly string[];
  /** Defaults to the shared models.dev cache. */
  catalog?: ModelCatalog;
};

const DEFAULT_PROVIDER_ALIASES = {
  // Our internal provider id for OpenAI Codex OAuth; models.dev uses "openai".
  codex: "openai",
  // Claude Agent SDK models use Anthropic's model catalog and limits.
  "claude-code": "anthropic",
} as const satisfies Record<string, string>;

type RegistryLookupResult = {
  providerEntry: ModelsDevProviderInfo;
  modelEntry: ModelsDevModel;
};

export type ParsedModelSpecifier = {
  provider: string;
  model: string;
};

export class ModelSpecifierInvalid extends TaggedError("ModelSpecifierInvalid")<{
  readonly message: string;
}> {}

export class ModelCapabilityResolutionFailed extends TaggedError(
  "ModelCapabilityResolutionFailed",
)<{
  readonly message: string;
}> {}

export type ModelCapabilityError = ModelSpecifierInvalid | ModelCapabilityResolutionFailed;

export function parseModelSpecifierResult(
  spec: string,
): ResultType<ParsedModelSpecifier, ModelSpecifierInvalid> {
  const slashIndex = spec.indexOf("/");
  if (slashIndex <= 0 || slashIndex === spec.length - 1) {
    return Result.err(
      new ModelSpecifierInvalid({
        message: `Invalid model specifier '${spec}'. Expected format provider/modelstring.`,
      }),
    );
  }

  return Result.ok({
    provider: spec.slice(0, slashIndex),
    model: spec.slice(slashIndex + 1),
  });
}

type ContextTierPrice = NonNullable<ModelCost["context_over_200k"]>;

/** Ascending. models.dev repeats its first tier as `context_over_200k`, whatever its real threshold. */
function contextPriceTiers(cost: ModelCost): Array<ContextTierPrice & { above: number }> {
  const tiers = (cost.tiers ?? []).filter((entry) => entry.tier.type === "context");
  if (tiers.length === 0)
    return cost.context_over_200k ? [{ ...cost.context_over_200k, above: 200_000 }] : [];
  return tiers
    .map(({ tier, ...prices }) => ({ ...prices, above: tier.size }))
    .toSorted((a, b) => a.above - b.above);
}

/** A `context_over_200k` override reprices the first tier and keeps that tier's own threshold. */
function patchedTiers(
  base: ModelCost | undefined,
  patch: ContextTierPrice | undefined,
): ModelCost["tiers"] {
  if (!base?.tiers || !patch) return base?.tiers;
  const [first, ...rest] = contextPriceTiers(base);
  return [{ ...patch, above: first?.above ?? 200_000 }, ...rest].map(({ above, ...prices }) => ({
    ...prices,
    tier: { type: "context", size: above },
  }));
}

export class ModelCapability {
  private readonly overrides: ModelCapabilityOverrides;
  private readonly providerAliases: Record<string, string>;
  private readonly forceUnknownProviders: ReadonlySet<string>;
  private readonly catalog: ModelCatalog | undefined;

  constructor(options?: ModelCapabilityOptions) {
    this.overrides = options?.overrides ?? {};
    this.providerAliases = {
      ...DEFAULT_PROVIDER_ALIASES,
      ...options?.providerAliases,
    };
    this.forceUnknownProviders = new Set(
      (options?.forceUnknownProviders ?? []).map((provider) => provider.trim().toLowerCase()),
    );
    this.catalog = options?.catalog;
  }

  private normalizeProvider(provider: string): string {
    return this.providerAliases[provider] ?? provider;
  }

  private parseNestedModelSpecifier(model: string): { provider: string; model: string } | null {
    return parseModelSpecifierResult(model).unwrapOr(null);
  }

  private modelLookupCandidates(model: string): string[] {
    const candidates = [model];

    // Some providers encode version separators differently (e.g. 4.6 vs 4-6).
    const dotToDash = model.replace(/(\d)\.(\d)/g, "$1-$2");
    if (dotToDash !== model) {
      candidates.push(dotToDash);
    }

    const dashToDot = model.replace(/(\d)-(\d)/g, "$1.$2");
    if (dashToDot !== model && dashToDot !== dotToDash) {
      candidates.push(dashToDot);
    }

    return candidates;
  }

  private lookupModelEntry(
    catalog: ModelCatalog,
    provider: string,
    model: string,
  ): ModelsDevModel | null {
    for (const candidate of this.modelLookupCandidates(model)) {
      const modelEntry = catalog.model(provider, candidate);
      if (modelEntry) return modelEntry;
    }

    return null;
  }

  private lookupWithFallback(params: {
    catalog: ModelCatalog;
    provider: string;
    model: string;
  }): RegistryLookupResult | null {
    const providerEntry = params.catalog.provider(params.provider);
    const directModelEntry = this.lookupModelEntry(params.catalog, params.provider, params.model);
    if (providerEntry && directModelEntry) {
      return {
        providerEntry,
        modelEntry: directModelEntry,
      };
    }

    if (params.provider !== "openrouter" && params.provider !== "vercel") {
      return null;
    }

    const nested = this.parseNestedModelSpecifier(params.model);
    if (!nested) return null;

    const fallbackProvider = this.normalizeProvider(nested.provider);
    const fallbackProviderEntry = params.catalog.provider(fallbackProvider);
    const fallbackModelEntry = this.lookupModelEntry(
      params.catalog,
      fallbackProvider,
      nested.model,
    );
    if (!fallbackProviderEntry || !fallbackModelEntry) {
      return null;
    }

    return {
      providerEntry: providerEntry ?? fallbackProviderEntry,
      modelEntry: fallbackModelEntry,
    };
  }

  private resolveModelCost(params: {
    catalog: ModelCatalog;
    provider: string;
    model: string;
    modelEntry: ModelsDevModel;
  }): ModelCost | undefined {
    const cost = params.modelEntry.cost;
    if (!cost) return undefined;
    if (contextPriceTiers(cost).length > 0) return cost;

    const normalizedProvider = this.normalizeProvider(params.provider);
    if (normalizedProvider !== "openrouter" && normalizedProvider !== "vercel") {
      return cost;
    }

    const nested = this.parseNestedModelSpecifier(params.model);
    if (!nested) return cost;

    const nestedProvider = this.normalizeProvider(nested.provider);
    const nestedModelEntry = this.lookupModelEntry(params.catalog, nestedProvider, nested.model);
    const nestedCost = nestedModelEntry?.cost;
    if (!nestedCost || contextPriceTiers(nestedCost).length === 0) return cost;
    // A reseller with its own base price does not follow the vendor's tiers.
    if (nestedCost.input !== cost.input || nestedCost.output !== cost.output) return cost;

    return {
      ...cost,
      context_over_200k: nestedCost.context_over_200k,
      tiers: nestedCost.tiers,
    };
  }

  private resolveCostForUsage(cost: ModelCost, usage: LanguageModelUsage): ModelCost {
    const inputContextTokens = this.resolveInputContextTokensForUsage(usage);
    const tieredCost = contextPriceTiers(cost).findLast((tier) => inputContextTokens > tier.above);
    if (!tieredCost) return cost;

    return {
      ...cost,
      input: tieredCost.input,
      output: tieredCost.output,
      cache_read: tieredCost.cache_read ?? cost.cache_read,
      cache_write: tieredCost.cache_write ?? cost.cache_write,
    };
  }

  private resolveInputContextTokensForUsage(usage: LanguageModelUsage): number {
    const inputTokens = usage.inputTokens ?? 0;
    const cacheReadTokens = usage.inputTokenDetails.cacheReadTokens ?? 0;
    const cacheWriteTokens = usage.inputTokenDetails.cacheWriteTokens ?? 0;
    const noCacheTokens = usage.inputTokenDetails.noCacheTokens;

    const hasSaneNoCacheTokens =
      typeof noCacheTokens === "number" &&
      Number.isFinite(noCacheTokens) &&
      noCacheTokens >= 0 &&
      noCacheTokens <= inputTokens;
    if (hasSaneNoCacheTokens) {
      return noCacheTokens + cacheReadTokens + cacheWriteTokens;
    }

    return inputTokens;
  }

  private cloneCost(cost: ModelCost | undefined): ModelCost | undefined {
    if (!cost) return undefined;
    return {
      input: cost.input,
      output: cost.output,
      cache_read: cost.cache_read,
      cache_write: cost.cache_write,
      input_audio: cost.input_audio,
      output_audio: cost.output_audio,
      context_over_200k: cost.context_over_200k
        ? {
            input: cost.context_over_200k.input,
            output: cost.context_over_200k.output,
            cache_read: cost.context_over_200k.cache_read,
            cache_write: cost.context_over_200k.cache_write,
          }
        : undefined,
      tiers: cost.tiers?.map((tier) => ({ ...tier, tier: { ...tier.tier } })),
    };
  }

  private cloneModalities(
    modalities: ModelCapabilityInfo["modalities"],
  ): ModelCapabilityInfo["modalities"] {
    if (!modalities) return undefined;
    return {
      input: [...modalities.input],
      output: modalities.output ? [...modalities.output] : undefined,
    };
  }

  private mergeCostPatchResult(params: {
    spec: string;
    baseCost: ModelCost | undefined;
    patch: ModelCapabilityOverride["cost"];
  }): ResultType<ModelCost | undefined, ModelCapabilityResolutionFailed> {
    if (!params.patch) {
      return Result.ok(this.cloneCost(params.baseCost));
    }

    const mergedInput = params.patch.input ?? params.baseCost?.input;
    const mergedOutput = params.patch.output ?? params.baseCost?.output;
    if (mergedInput === undefined || mergedOutput === undefined) {
      return Result.err(
        new ModelCapabilityResolutionFailed({
          message: `Invalid capability override '${params.spec}': cost patch requires cost.input and cost.output (directly, from upstream, or via inherit).`,
        }),
      );
    }

    const mergedTier = this.mergeContextOver200kCostPatchResult({
      spec: params.spec,
      base:
        params.baseCost && params.patch.context_over_200k
          ? contextPriceTiers(params.baseCost)[0]
          : params.baseCost?.context_over_200k,
      patch: params.patch.context_over_200k,
    });
    if (mergedTier.isErr()) return Result.err(mergedTier.error);

    return Result.ok({
      input: mergedInput,
      output: mergedOutput,
      cache_read: params.patch.cache_read ?? params.baseCost?.cache_read,
      cache_write: params.patch.cache_write ?? params.baseCost?.cache_write,
      input_audio: params.patch.input_audio ?? params.baseCost?.input_audio,
      output_audio: params.patch.output_audio ?? params.baseCost?.output_audio,
      context_over_200k: mergedTier.value,
      tiers: patchedTiers(params.baseCost, params.patch.context_over_200k && mergedTier.value),
    });
  }

  private mergeContextOver200kCostPatchResult(params: {
    spec: string;
    base: ModelCost["context_over_200k"];
    patch: Partial<NonNullable<ModelCost["context_over_200k"]>> | undefined;
  }): ResultType<ModelCost["context_over_200k"], ModelCapabilityResolutionFailed> {
    if (!params.patch) return Result.ok(params.base ? { ...params.base } : undefined);

    const input = params.patch.input ?? params.base?.input;
    const output = params.patch.output ?? params.base?.output;
    if (input === undefined || output === undefined) {
      return Result.err(
        new ModelCapabilityResolutionFailed({
          message: `Invalid capability override '${params.spec}': context_over_200k patch requires input and output (directly, from upstream, or via inherit).`,
        }),
      );
    }
    return Result.ok({
      input,
      output,
      cache_read: params.patch.cache_read ?? params.base?.cache_read,
      cache_write: params.patch.cache_write ?? params.base?.cache_write,
    });
  }

  private mergeModalitiesPatchResult(params: {
    spec: string;
    baseModalities: ModelCapabilityInfo["modalities"];
    patch: ModelCapabilityOverride["modalities"] | undefined;
  }): ResultType<ModelCapabilityInfo["modalities"], ModelCapabilityResolutionFailed> {
    if (!params.patch) {
      return Result.ok(this.cloneModalities(params.baseModalities));
    }

    const mergedInput = params.patch.input ?? params.baseModalities?.input;
    const mergedOutput = params.patch.output ?? params.baseModalities?.output;

    if (!mergedInput) {
      return Result.err(
        new ModelCapabilityResolutionFailed({
          message: `Invalid capability override '${params.spec}': modalities.input is required when overriding modalities without inherit/base modalities.`,
        }),
      );
    }

    return Result.ok({
      input: [...mergedInput],
      output: mergedOutput ? [...mergedOutput] : undefined,
    });
  }

  private async resolveFromRegistryResult(
    spec: ModelSpecifier,
  ): Promise<ResultType<ModelCapabilityInfo, ModelCapabilityError>> {
    const parsed = parseModelSpecifierResult(spec);
    if (parsed.isErr()) return Result.err(parsed.error);
    const parsedSpec = parsed.value;
    const provider = this.normalizeProvider(parsedSpec.provider);
    if (
      this.forceUnknownProviders.has(parsedSpec.provider.trim().toLowerCase()) ||
      this.forceUnknownProviders.has(provider.toLowerCase())
    ) {
      return Result.err(
        new ModelCapabilityResolutionFailed({
          message: `Model capability lookup intentionally disabled for provider '${parsedSpec.provider}' (spec '${spec}').`,
        }),
      );
    }

    const catalog = this.catalog ?? (await modelCatalogCache.read());
    const lookedUp = this.lookupWithFallback({
      catalog,
      provider:
        provider === catalogUpstream(parsedSpec.provider)
          ? catalogSection(catalog, parsedSpec.provider)
          : provider,
      model:
        parsedSpec.provider === "claude-code"
          ? (claudeAliasTarget(catalog, parsedSpec.model) ?? parsedSpec.model)
          : parsedSpec.model,
    });

    if (!lookedUp) {
      const providerEntry = catalog.provider(provider);
      if (!providerEntry) {
        const available = catalog.providerIds().slice(0, 10);
        return Result.err(
          new ModelCapabilityResolutionFailed({
            message: `Unknown provider '${provider}' for spec '${spec}'. Add an override, or ensure models.dev contains it. Available providers (sample): ${available.join(", ")}`,
          }),
        );
      }

      const available = catalog.modelIds(provider).slice(0, 10);
      return Result.err(
        new ModelCapabilityResolutionFailed({
          message: `Unknown model '${parsedSpec.model}' for provider '${provider}' (spec '${spec}'). Add an override, or ensure models.dev contains it. Available models (sample): ${available.join(", ")}`,
        }),
      );
    }

    const { providerEntry, modelEntry } = lookedUp;
    const cost = this.resolveModelCost({
      catalog,
      provider: parsedSpec.provider,
      model: parsedSpec.model,
      modelEntry,
    });

    return Result.ok({
      provider: parsedSpec.provider,
      model: parsedSpec.model,
      name: modelEntry.name ?? providerEntry.name,
      family: modelEntry.family,
      env: providerEntry.env,
      npm: providerEntry.npm,
      doc: providerEntry.doc,
      attachment: modelEntry.attachment,
      cost,
      limit: modelEntry.limit,
      modalities: modelEntry.modalities,
    });
  }

  private async resolveWithOverridesResult(
    spec: ModelSpecifier,
    stack: readonly string[],
  ): Promise<ResultType<ModelCapabilityInfo, ModelCapabilityError>> {
    const parsed = parseModelSpecifierResult(spec);
    if (parsed.isErr()) return Result.err(parsed.error);
    const parsedSpec = parsed.value;
    const override = this.overrides[spec];
    if (!override) {
      return this.resolveFromRegistryResult(spec);
    }

    if (stack.includes(spec)) {
      const chain = [...stack, spec].join(" -> ");
      return Result.err(
        new ModelCapabilityResolutionFailed({
          message: `Model capability override cycle detected: ${chain}`,
        }),
      );
    }

    let base: ModelCapabilityInfo | null = null;
    if (!override.inherit) {
      const upstream = await this.resolveFromRegistryResult(spec);
      base = upstream.unwrapOr(null);
    }
    if (override.inherit) {
      const inherited = await this.resolveWithOverridesResult(override.inherit, [...stack, spec]);
      if (inherited.isErr()) return Result.err(inherited.error);
      base = inherited.value;
    }

    const mergedContext = override.limit?.context ?? base?.limit.context;
    if (mergedContext === undefined) {
      return Result.err(
        new ModelCapabilityResolutionFailed({
          message: `Invalid capability override '${spec}': limit.context is required (directly, from upstream, or via inherit).`,
        }),
      );
    }

    const defaultContext = override.limit?.default ?? base?.limit.default;

    const mergedCost = this.mergeCostPatchResult({
      spec,
      baseCost: base?.cost,
      patch: override.cost,
    });
    if (mergedCost.isErr()) return Result.err(mergedCost.error);
    const mergedModalities = this.mergeModalitiesPatchResult({
      spec,
      baseModalities: base?.modalities,
      patch: override.modalities,
    });
    if (mergedModalities.isErr()) return Result.err(mergedModalities.error);

    return Result.ok({
      provider: parsedSpec.provider,
      model: parsedSpec.model,
      name: base?.name,
      family: base?.family,
      env: base?.env,
      npm: base?.npm,
      doc: base?.doc,
      attachment: override.attachment ?? base?.attachment,
      cost: mergedCost.value,
      limit: {
        context: mergedContext,
        output: override.limit?.output ?? base?.limit.output ?? 0,
        ...(defaultContext === undefined ? {} : { default: defaultContext }),
      },
      modalities: mergedModalities.value,
    });
  }

  async resolveResult(
    spec: ModelSpecifier,
  ): Promise<ResultType<ModelCapabilityInfo, ModelCapabilityError>> {
    return await this.resolveWithOverridesResult(spec, []);
  }

  async resolve(spec: ModelSpecifier): Promise<ModelCapabilityInfo> {
    const result = await this.resolveResult(spec);
    if (result.isErr()) throw new Error(result.error.message);
    return result.value;
  }

  estimateCostUsd(
    info: Pick<ModelCapabilityInfo, "cost">,
    usage: LanguageModelUsage,
  ): number | undefined {
    if (!info.cost) return undefined;

    const resolvedCost = this.resolveCostForUsage(info.cost, usage);

    const inputTokens = usage.inputTokens ?? 0;
    const outputTokens = usage.outputTokens ?? 0;
    const cacheReadTokens = usage.inputTokenDetails.cacheReadTokens ?? 0;
    const cacheWriteTokens = usage.inputTokenDetails.cacheWriteTokens ?? 0;
    const noCacheTokens = usage.inputTokenDetails.noCacheTokens;
    const cacheReadPrice = resolvedCost.cache_read;
    const cacheWritePrice = resolvedCost.cache_write;

    const hasCacheReadPrice = cacheReadPrice !== undefined;
    const hasCacheWritePrice = cacheWritePrice !== undefined;

    const hasSaneNoCacheTokens =
      typeof noCacheTokens === "number" &&
      Number.isFinite(noCacheTokens) &&
      noCacheTokens >= 0 &&
      noCacheTokens <= inputTokens;

    let inputTokensAtBaseRate: number;
    if (hasSaneNoCacheTokens) {
      inputTokensAtBaseRate = noCacheTokens;
      if (!hasCacheReadPrice) {
        inputTokensAtBaseRate += cacheReadTokens;
      }
      if (!hasCacheWritePrice) {
        inputTokensAtBaseRate += cacheWriteTokens;
      }
    } else {
      inputTokensAtBaseRate = inputTokens;
      if (hasCacheReadPrice) {
        inputTokensAtBaseRate -= cacheReadTokens;
      }
      if (hasCacheWritePrice) {
        inputTokensAtBaseRate -= cacheWriteTokens;
      }
      inputTokensAtBaseRate = Math.max(0, inputTokensAtBaseRate);
    }

    let total = 0;
    total += (inputTokensAtBaseRate / 1_000_000) * resolvedCost.input;
    total += (outputTokens / 1_000_000) * resolvedCost.output;

    if (hasCacheReadPrice) {
      total += (cacheReadTokens / 1_000_000) * cacheReadPrice;
    }
    if (hasCacheWritePrice) {
      total += (cacheWriteTokens / 1_000_000) * cacheWritePrice;
    }

    return total;
  }
}
