import { z } from "zod";

import { MODEL_REASONING_EFFORTS } from "./core-config/types";
import {
  modelModalitiesSchema,
  type ModelCatalog,
  type ModelCost,
  type ModelsDevModel,
} from "./model-catalog-schema";

const price = z.number().nonnegative();
const tokens = z.number().int().positive();
const tokenPrices = z.object({
  input: price,
  output: price,
  cache_read: price.optional(),
  cache_write: price.optional(),
});
const modelSpec = z.string().regex(/^[^/]+\/./);
const curatedCostSchema = tokenPrices.extend({
  input_audio: price.optional(),
  output_audio: price.optional(),
  /** Prices for a whole request whose input is larger than `above` tokens. */
  tiers: z.array(tokenPrices.extend({ above: tokens })).optional(),
});
const curatedModelSchema = z.object({
  current: z.boolean().optional(),
  /** `provider/model` that supplies values found neither here nor on models.dev. */
  inherit: modelSpec.optional(),
  name: z.string().optional(),
  released: z.iso.date().optional(),
  /** `limit` is the model's window. `default` is the window Lilac compacts for. */
  context: z.object({ limit: tokens.optional(), default: tokens.optional() }).optional(),
  output: tokens.optional(),
  reasoning: z.array(z.enum(MODEL_REASONING_EFFORTS).exclude(["provider-default"])).optional(),
  modalities: modelModalitiesSchema.optional(),
  /** Replaces the whole price, so an old tier or cache price cannot survive a price change. */
  cost: curatedCostSchema.optional(),
});
const curatedCatalogSchema = z.object({
  /** Raised with every edit. An install uses its bundled copy when that one is newer. */
  revision: z.number().int().positive(),
  /** Unlisted models released after this day still show as current. */
  reviewed: z.iso.date(),
  /** By vendor, for models without a `context.default` of their own. Smaller windows ignore it. */
  defaultContexts: z.record(z.string(), tokens).optional(),
  models: z.record(z.string(), z.unknown()),
});

type CuratedCost = z.output<typeof curatedCostSchema>;
export type CuratedModel = z.output<typeof curatedModelSchema>;
export type CuratedCatalog = Omit<z.output<typeof curatedCatalogSchema>, "models"> & {
  models: Record<string, CuratedModel>;
};

/** Skips entries this version cannot read, so a newer file still updates the others. */
export function decodeCuratedCatalog(value: unknown): CuratedCatalog | undefined {
  const parsed = curatedCatalogSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const models = Object.entries(parsed.data.models).flatMap(([spec, entry]) => {
    const model = curatedModelSchema.safeParse(entry);
    return model.success && modelSpec.safeParse(spec).success ? [[spec, model.data] as const] : [];
  });
  return { ...parsed.data, models: Object.fromEntries(models) };
}

const HARNESS_UPSTREAMS = new Map([
  ["codex", "openai"],
  ["claude-code", "anthropic"],
]);
const RESELLERS = ["openrouter", "vercel"];
const RESELLER_VENDORS = new Map([
  ["x-ai", "xai"],
  ["spacexai", "xai"],
]);

/** Harness providers sell another provider's models, and models.dev lists those only once. */
export function catalogUpstream(provider: string): string {
  return HARNESS_UPSTREAMS.get(provider) ?? provider;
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
  return `${RESELLER_VENDORS.get(vendor) ?? vendor}/${specModel(id)}`;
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
