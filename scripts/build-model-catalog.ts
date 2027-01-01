import { mkdir } from "node:fs/promises";

import { MODEL_REASONING_EFFORTS } from "../packages/utils/core-config/types";
import { curatedCatalog } from "../packages/utils/model-catalog-curated";
import {
  catalogUpstream,
  curateModelCatalog,
  specModel,
  specProvider,
  vendorSpec,
  versionKey,
} from "../packages/utils/model-catalog-curation";
import {
  decodeModelsDevRegistry,
  type ModelCatalog,
  type ModelsDevModel,
} from "../packages/utils/model-catalog-schema";
import {
  collectProviderListings,
  type ListedModel,
} from "../packages/utils/scripts/model-listings";

const response = await fetch("https://models.dev/api.json", {
  signal: AbortSignal.timeout(30_000),
});
if (!response.ok) throw new Error(`models.dev returned ${response.status}`);
const registry = decodeModelsDevRegistry(await response.json());
if (!registry) throw new Error("Invalid models.dev catalog");
await Bun.write(
  new URL("../packages/utils/model-catalog-snapshot.json.txt", import.meta.url),
  `${JSON.stringify(registry, null, 1)}\n`,
);

const modelsDev: ModelCatalog = {
  providerIds: () => Object.keys(registry),
  provider: (id) => registry[id],
  model: (provider, id) => registry[provider]?.models[id],
  models: (provider) => Object.values(registry[provider]?.models ?? {}),
  modelIds: (provider) => Object.keys(registry[provider]?.models ?? {}),
};
const catalog = curateModelCatalog(modelsDev, curatedCatalog);
const listings = await collectProviderListings();

// Account-specific listings can name unreleased models, so this file stays out of git.
const cacheDirectory = new URL("../.cache/", import.meta.url);
await mkdir(cacheDirectory, { recursive: true });
await Bun.write(
  new URL("model-listings.json", cacheDirectory),
  `${JSON.stringify(listings, null, 1)}\n`,
);

const curatedVendors = new Set(Object.keys(curatedCatalog.models).map(specProvider));

const curatedKeys = new Set(Object.keys(curatedCatalog.models).map(versionKey));

function isCurated(provider: string, id: string): boolean {
  return curatedKeys.has(modelKey(provider, id));
}

function modelKey(provider: string, id: string): string {
  return versionKey(vendorSpec(provider, id));
}

function isNew(provider: string, model: ListedModel): boolean {
  if (isCurated(provider, model.id)) return false;
  if (model.released) return model.released > curatedCatalog.reviewed;
  return !modelsDev.model(catalogUpstream(provider), model.id);
}

function describe(model: ListedModel): string {
  const price = model.price && `$${model.price.input}/$${model.price.output}`;
  return [model.released, model.context && `${model.context} context`, price]
    .filter(Boolean)
    .join(", ");
}

function supportedEfforts(values: ReadonlyArray<string | null>): string {
  return MODEL_REASONING_EFFORTS.filter((effort) => values.includes(effort)).join("/");
}

function differences(provider: string, listed: ListedModel, model: ModelsDevModel): string[] {
  // Codex lists the window it compacts for. The others list the full one.
  const window =
    provider === "codex" ? (model.limit.default ?? model.limit.context) : model.limit.context;
  const efforts = supportedEfforts(
    model.reasoning_options?.flatMap((option) => option.values ?? []) ?? [],
  );
  const listedEfforts = supportedEfforts(listed.reasoning ?? []);
  return [
    listed.context && listed.context !== window
      ? `context ${window}, listed ${listed.context}`
      : "",
    listed.output && listed.output !== model.limit.output
      ? `output ${model.limit.output}, listed ${listed.output}`
      : "",
    listed.price &&
    (listed.price.input !== model.cost?.input || listed.price.output !== model.cost?.output)
      ? `price $${model.cost?.input}/$${model.cost?.output}, listed $${listed.price.input}/$${listed.price.output}`
      : "",
    listed.reasoning && efforts !== listedEfforts
      ? `reasoning ${efforts || "unset"}, listed ${listedEfforts || "unset"}`
      : "",
  ].filter(Boolean);
}

const added = new Map<string, string>();
const differing: string[] = [];
const skipped: string[] = [];
for (const provider of curatedVendors) {
  for (const entry of modelsDev.models(provider)) {
    if (isNew(provider, { id: entry.id, released: entry.release_date }))
      added.set(
        modelKey(provider, entry.id),
        `${provider}/${entry.id}  (models.dev: ${entry.release_date})`,
      );
  }
}
for (const listing of listings) {
  if ("skipped" in listing) {
    skipped.push(`${listing.provider}: ${listing.skipped}`);
    continue;
  }
  for (const model of listing.models) {
    const spec = vendorSpec(listing.provider, model.id);
    const key = versionKey(spec);
    if (!curatedVendors.has(specProvider(spec))) continue;
    if (isNew(listing.provider, model) && !added.has(key))
      added.set(key, `${spec}  (${listing.provider}: ${describe(model)})`);
    const resolved = catalog.model(listing.provider, model.id);
    if (!resolved || !(isCurated(listing.provider, model.id) || added.has(key))) continue;
    const found = differences(listing.provider, model, resolved);
    if (found.length > 0) differing.push(`${listing.provider}/${model.id}: ${found.join("; ")}`);
  }
}

/** The values that an entry's `inherit` sets, on every provider that serves the model. */
function inheritedFields(spec: string): string[] {
  const alone = curateModelCatalog(modelsDev, {
    ...curatedCatalog,
    models: {
      ...curatedCatalog.models,
      [spec]: { ...curatedCatalog.models[spec], inherit: undefined },
    },
  });
  const served = ["codex", "claude-code", "openrouter", "vercel"].flatMap((provider) =>
    catalog
      .modelIds(provider)
      .filter((id) => modelKey(provider, id) === versionKey(spec))
      .map((id) => `${provider}/${id}`),
  );
  return [...new Set([spec, ...served])].flatMap((target) => {
    const model = catalog.model(specProvider(target), specModel(target));
    const bare = alone.model(specProvider(target), specModel(target));
    const fields = Object.entries(model ?? {}).flatMap(([field, value]) =>
      Bun.deepEquals(value, bare?.[field as keyof ModelsDevModel]) ? [] : [field],
    );
    return fields.length > 0 ? [`${fields.join(", ")} on ${target}`] : [];
  });
}

const inherited: string[] = [];
const unusable: string[] = [];
for (const [spec, entry] of Object.entries(curatedCatalog.models)) {
  const model = catalog.model(specProvider(spec), specModel(spec));
  if (!model) unusable.push(`${spec}: needs context.limit or an inherit that models.dev knows`);
  if (!model || !entry.inherit) continue;
  const listed = modelsDev.model(catalogUpstream(specProvider(spec)), specModel(spec));
  const borrowed = inheritedFields(spec);
  inherited.push(
    listed
      ? `${spec}: models.dev lists it now, ${borrowed.length > 0 ? `but inherit still sets ${borrowed.join("; ")}` : "so inherit can go"}`
      : `${spec}: ${entry.cost ? "own" : "inherited"} price $${model.cost?.input}/$${model.cost?.output}, ${model.limit.context} context`,
  );
}

function section(title: string, lines: readonly string[]): void {
  if (lines.length > 0) console.log(`\n${title}\n${lines.map((line) => `  ${line}`).join("\n")}`);
}

console.log(
  `Snapshot updated. Curated listing revision ${curatedCatalog.revision}, last reviewed ${curatedCatalog.reviewed}.`,
);
section("New models to review", [...added.values()]);
section("Listed values that differ from Lilac's", differing);
section("Inherited values to check", inherited);
section("Curated models without usable data", unusable);
section("Skipped providers", skipped);
if (unusable.length > 0) process.exitCode = 1;
