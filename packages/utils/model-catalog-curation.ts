import type { ModelReasoningEffort } from "./core-config/types";
import type { ModelCatalog, ModelCost, ModelsDevModel } from "./model-catalog-schema";

export type CuratedCost = Omit<ModelCost, "context_over_200k" | "tiers"> & {
  /** Prices for a whole request whose input is larger than `above` tokens. */
  tiers?: Array<
    { above: number } & Pick<ModelCost, "input" | "output" | "cache_read" | "cache_write">
  >;
};

export type CuratedModel = {
  current?: boolean;
  /** `provider/model` that supplies values found neither here nor on models.dev. */
  inherit?: string;
  name?: string;
  released?: string;
  /** `limit` is the model's window. `default` is the window Lilac compacts for. */
  context?: { limit?: number; default?: number };
  output?: number;
  reasoning?: Array<Exclude<ModelReasoningEffort, "provider-default">>;
  modalities?: ModelsDevModel["modalities"];
  /** Replaces the whole price, so an old tier or cache price cannot survive a price change. */
  cost?: CuratedCost;
};

export type CuratedCatalog = {
  /** Unlisted models released after this day still show as current. */
  reviewed: string;
  /** By vendor, for models without a `context.default` of their own. Smaller windows ignore it. */
  defaultContexts?: Record<string, number>;
  models: Record<string, CuratedModel>;
};

const HARNESS_UPSTREAMS: Record<string, string> = { codex: "openai", "claude-code": "anthropic" };
const RESELLERS = ["openrouter", "vercel"];
const RESELLER_VENDORS: Record<string, string> = { "x-ai": "xai", spacexai: "xai" };

/** Harness providers sell another provider's models, and models.dev lists those only once. */
export function catalogUpstream(provider: string): string {
  return HARNESS_UPSTREAMS[provider] ?? provider;
}

/** The harness's own section in a curated catalog, or its upstream's in a plain models.dev one. */
export function catalogSection(catalog: ModelCatalog, provider: string): string {
  return catalog.provider(provider) ? provider : catalogUpstream(provider);
}

export function specProvider(spec: string): string {
  return spec.slice(0, spec.indexOf("/"));
}

export function specModel(spec: string): string {
  return spec.slice(spec.indexOf("/") + 1);
}

/** Resellers write `claude-opus-5.6` where the vendor writes `claude-opus-5-6`. */
export function versionKey(spec: string): string {
  return spec.replace(/(\d)\.(?=\d)/g, "$1-");
}

/** The curated key of a model, whichever provider serves it. */
export function vendorSpec(provider: string, id: string): string {
  if (!RESELLERS.includes(provider)) return `${catalogUpstream(provider)}/${id}`;
  const vendor = specProvider(id).replace(/^~/, "");
  return `${RESELLER_VENDORS[vendor] ?? vendor}/${specModel(id)}`;
}

function curatedCost(cost: CuratedCost): ModelCost {
  const { tiers, ...base } = cost;
  if (!tiers) return base;
  return {
    ...base,
    tiers: tiers.map(({ above, ...prices }) => ({
      ...prices,
      tier: { type: "context", size: above },
    })),
  };
}

function inheritable(model: ModelsDevModel | undefined): Partial<ModelsDevModel> {
  if (!model) return {};
  const {
    id: _id,
    name: _name,
    family: _family,
    status: _status,
    release_date: _released,
    last_updated: _updated,
    legacy: _legacy,
    ...values
  } = model;
  return values;
}

/** Layers the curated listing over a models.dev catalog and adds the harness providers to it. */
export function curateModelCatalog(
  source: ModelCatalog,
  curated: CuratedCatalog,
  bundled: (provider: string, id: string) => ModelsDevModel | undefined = () => undefined,
): ModelCatalog {
  const entries = new Map(
    Object.entries(curated.models).map(([spec, entry]) => [versionKey(spec), entry]),
  );
  const curatedVendors = new Set(
    Object.entries(curated.models).flatMap(([spec, entry]) =>
      entry.current ? [catalogUpstream(specProvider(spec))] : [],
    ),
  );

  function unlistedLegacy(vendor: string, model: ModelsDevModel): boolean | undefined {
    if (!curatedVendors.has(vendor)) return undefined;
    if (model.status === "deprecated" || model.id.endsWith("-latest")) return true;
    return (model.release_date ?? "") <= curated.reviewed;
  }

  function resolve(
    provider: string,
    id: string,
    listed: ModelsDevModel | undefined,
    seen: readonly string[] = [],
  ): ModelsDevModel | undefined {
    const spec = `${provider}/${id}`;
    if (seen.includes(spec)) return undefined;
    const vendorId = vendorSpec(provider, id);
    const exact = entries.get(versionKey(spec));
    const shared = vendorId === spec ? undefined : entries.get(versionKey(vendorId));
    const own = listed ?? (exact || shared ? bundled(catalogUpstream(provider), id) : undefined);
    const resold = RESELLERS.includes(provider);
    if (!own && (resold || !(exact || shared))) return undefined;

    const inherit = exact?.inherit ?? shared?.inherit;
    const inherited = inherit
      ? resolve(
          specProvider(inherit),
          specModel(inherit),
          source.model(catalogUpstream(specProvider(inherit)), specModel(inherit)),
          [...seen, spec],
        )
      : undefined;
    const context =
      exact?.context?.limit ??
      shared?.context?.limit ??
      own?.limit.context ??
      inherited?.limit.context;
    if (context === undefined) return undefined;

    const vendor = specProvider(vendorId);
    const vendorDefault = curated.defaultContexts?.[vendor];
    const defaultContext =
      exact?.context?.default ??
      shared?.context?.default ??
      (vendorDefault && vendorDefault < context ? vendorDefault : undefined) ??
      inherited?.limit.default;
    const cost = exact?.cost ?? (resold ? undefined : shared?.cost);
    const reasoning = exact?.reasoning ?? shared?.reasoning;
    const released = exact?.released ?? shared?.released ?? own?.release_date;
    const model: ModelsDevModel = {
      ...inheritable(inherited),
      // A reseller sets its own prices, so a shared entry's predecessor cannot supply one.
      ...(resold && !exact?.inherit ? { cost: undefined } : {}),
      ...own,
      id: own?.id ?? id,
      name: exact?.name ?? shared?.name ?? own?.name ?? id,
      limit: {
        context,
        output:
          exact?.output ?? shared?.output ?? own?.limit.output ?? inherited?.limit.output ?? 0,
        ...(defaultContext === undefined ? {} : { default: defaultContext }),
      },
      modalities: exact?.modalities ??
        shared?.modalities ??
        own?.modalities ??
        inherited?.modalities ?? { input: ["text"], output: ["text"] },
      ...(released ? { release_date: released } : {}),
      ...(cost ? { cost: curatedCost(cost) } : {}),
      ...(reasoning ? { reasoning_options: [{ type: "effort", values: reasoning }] } : {}),
    };
    const current = exact?.current ?? shared?.current;
    const legacy = current === undefined ? unlistedLegacy(vendor, model) : !current;
    return legacy === undefined ? model : { ...model, legacy };
  }

  function models(provider: string): ModelsDevModel[] {
    const upstream = catalogUpstream(provider);
    const listed = source.models(upstream);
    const ids = new Set(listed.map((model) => model.id));
    const added = Object.keys(curated.models).filter(
      (spec) => [provider, upstream].includes(specProvider(spec)) && !ids.has(specModel(spec)),
    );
    return [
      ...listed.flatMap((model) => resolve(provider, model.id, model) ?? []),
      ...[...new Set(added.map(specModel))].flatMap((id) => resolve(provider, id, undefined) ?? []),
    ];
  }

  return {
    providerIds: () => source.providerIds(),
    provider: (id) => source.provider(catalogUpstream(id)),
    model: (provider, id) => resolve(provider, id, source.model(catalogUpstream(provider), id)),
    models,
    modelIds: (provider) => models(provider).map((model) => model.id),
  };
}
