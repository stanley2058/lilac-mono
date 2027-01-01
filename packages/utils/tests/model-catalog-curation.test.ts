import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseCoreConfigV3ToUniversal } from "../core-config/v3";
import { ModelCapability } from "../model-capability";
import { projectModelCatalog } from "../model-catalog";
import { curatedCatalog } from "../model-catalog-curated";
import {
  curateModelCatalog,
  specModel,
  specProvider,
  type CuratedCatalog,
} from "../model-catalog-curation";
import { ModelCatalogCache } from "../model-catalog-cache";
import {
  decodeModelsDevRegistry,
  type ModelsDevModel,
  type ModelsDevRegistry,
} from "../model-catalog-schema";
import bundledSnapshot from "../model-catalog-snapshot.json.txt" with { type: "text" };
import { registryModelCatalog } from "./helpers/registry-model-catalog";

function model(id: string, values: Partial<ModelsDevModel> = {}): ModelsDevModel {
  return {
    id,
    name: id,
    release_date: "2026-11-01",
    limit: { context: 1_000_000, output: 64_000 },
    modalities: { input: ["text"], output: ["text"] },
    ...values,
  };
}

function registry(models: Record<string, ModelsDevModel[]>): ModelsDevRegistry {
  return Object.fromEntries(
    Object.entries(models).map(([id, entries]) => [
      id,
      {
        id,
        name: id,
        npm: "test",
        models: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
      },
    ]),
  );
}

function curate(
  models: Record<string, ModelsDevModel[]>,
  curated: CuratedCatalog["models"],
  bundled?: Parameters<typeof curateModelCatalog>[2],
) {
  return curateModelCatalog(
    registryModelCatalog(registry(models)),
    { reviewed: "2027-01-01", models: curated },
    bundled,
  );
}

function legacyById(catalog: ReturnType<typeof curate>, provider: string) {
  const config = parseCoreConfigV3ToUniversal({
    configVersion: 3,
    models: { catalog: { providers: { [provider]: "enabled" } } },
  });
  return Object.fromEntries(
    projectModelCatalog(config, catalog)
      .filter((entry) => entry.provider === provider)
      .map((entry) => [entry.model, entry.legacy]),
  );
}

const GEMINI = [
  model("gemini-helium", { family: "gemini", release_date: "2026-12-18" }),
  model("gemini-4-neon", { family: "gemini" }),
  model("gemini-4-hydrogen", { family: "gemini" }),
  model("gemini-5-xenon", { family: "gemini", release_date: "2027-02-01" }),
];

test("listed models are current and older unlisted ones are legacy, whatever their family", () => {
  const catalog = curate(
    {
      google: GEMINI,
      openrouter: [
        ...GEMINI.map((entry) => ({ ...entry, id: `google/${entry.id}` })),
        model("meta/llama-9", { release_date: "2026-12-01" }),
      ],
    },
    { "google/gemini-helium": { current: true }, "google/gemini-4-neon": { current: true } },
  );
  expect(legacyById(catalog, "google")).toEqual({
    "gemini-helium": false,
    "gemini-4-neon": false,
    "gemini-4-hydrogen": true,
    "gemini-5-xenon": false,
  });
  expect(legacyById(catalog, "openrouter")).toMatchObject({
    "google/gemini-helium": false,
    "google/gemini-4-neon": false,
    "google/gemini-4-hydrogen": true,
    "google/gemini-5-xenon": false,
    "meta/llama-9": false,
  });
});

test("a model missing from models.dev borrows its predecessor's values, but not its identity", () => {
  const predecessor = model("claude-opus-5", {
    status: "deprecated",
    cost: { input: 5, output: 25 },
    reasoning_options: [{ type: "effort", values: ["low", "high"] }],
  });
  const curated = {
    "anthropic/claude-opus-6": { current: true, inherit: "anthropic/claude-opus-5" },
  };
  const launched = curate({ anthropic: [predecessor] }, curated).model(
    "claude-code",
    "claude-opus-6",
  );
  expect(launched).toMatchObject({
    id: "claude-opus-6",
    name: "claude-opus-6",
    legacy: false,
    cost: { input: 5, output: 25 },
    limit: { context: 1_000_000, output: 64_000 },
    reasoning_options: [{ type: "effort", values: ["low", "high"] }],
  });
  expect(launched?.status).toBeUndefined();
  expect(launched?.release_date).toBeUndefined();

  const listed = curate(
    { anthropic: [predecessor, model("claude-opus-6", { cost: { input: 4, output: 20 } })] },
    curated,
  ).model("anthropic", "claude-opus-6");
  expect(listed).toMatchObject({ cost: { input: 4, output: 20 }, legacy: false });
});

test("curated values win, and a harness adds its own on top of its upstream's", () => {
  const catalog = curate(
    {
      openai: [model("gpt-9", { cost: { input: 1, output: 2, cache_read: 0.1 } })],
      openrouter: [model("openai/gpt-9", { cost: { input: 3, output: 4 } })],
    },
    {
      "openai/gpt-9": {
        current: true,
        cost: { input: 8, output: 40, tiers: [{ above: 272_000, input: 16, output: 60 }] },
      },
      "codex/gpt-9": { context: { default: 272_000 } },
    },
  );
  const cost = {
    input: 8,
    output: 40,
    tiers: [{ input: 16, output: 60, tier: { type: "context", size: 272_000 } }],
  };
  expect(catalog.model("openai", "gpt-9")?.cost).toEqual(cost);
  expect(catalog.model("openai", "gpt-9")?.limit.default).toBeUndefined();
  expect(catalog.model("codex", "gpt-9")).toMatchObject({
    cost,
    legacy: false,
    limit: { context: 1_000_000, default: 272_000 },
  });
  expect(catalog.model("openrouter", "openai/gpt-9")?.cost).toEqual({ input: 3, output: 4 });
});

test("reseller version dots match the vendor's dashes", () => {
  const catalog = curate(
    {
      openrouter: [model("anthropic/claude-opus-5.6"), model("x-ai/grok-4.7")],
      vercel: [model("spacexai/grok-4.7")],
    },
    { "anthropic/claude-opus-5-6": { current: true }, "xai/grok-4.7": { current: true } },
  );
  expect(catalog.model("openrouter", "anthropic/claude-opus-5.6")?.legacy).toBe(false);
  expect(catalog.model("openrouter", "x-ai/grok-4.7")?.legacy).toBe(false);
  expect(catalog.model("vercel", "spacexai/grok-4.7")?.legacy).toBe(false);
});

test("a vendor's default window covers its unlisted models wherever they are sold", async () => {
  const small = { limit: { context: 200_000, output: 64_000 } };
  const catalog = curateModelCatalog(
    registryModelCatalog(
      registry({
        anthropic: [
          model("claude-opus-9", { family: "claude-opus" }),
          model("claude-haiku-3", small),
          model("claude-sonnet-9"),
        ],
        openrouter: [model("~anthropic/claude-sonnet-latest"), model("openai/gpt-9")],
        vercel: [model("anthropic/claude-opus-9-fast")],
      }),
    ),
    {
      reviewed: "2027-01-01",
      defaultContexts: { anthropic: 400_000 },
      models: {
        "anthropic/claude-sonnet-9": { context: { default: 600_000 } },
        "anthropic/claude-sonnet-10": { inherit: "anthropic/claude-sonnet-9" },
      },
    },
  );
  const capability = new ModelCapability({ catalog });
  const defaults = async (spec: string) => (await capability.resolve(spec)).limit.default;
  expect(await defaults("anthropic/claude-opus-9")).toBe(400_000);
  expect(await defaults("claude-code/opus")).toBe(400_000);
  expect(await defaults("openrouter/~anthropic/claude-sonnet-latest")).toBe(400_000);
  expect(await defaults("vercel/anthropic/claude-opus-9-fast")).toBe(400_000);
  expect(await defaults("anthropic/claude-sonnet-9")).toBe(600_000);
  expect(await defaults("anthropic/claude-sonnet-10")).toBe(400_000);
  expect(await defaults("anthropic/claude-haiku-3")).toBeUndefined();
  expect(await defaults("openrouter/openai/gpt-9")).toBeUndefined();
});

test("a shared entry does not give a reseller the predecessor's price", () => {
  const catalog = curate(
    {
      openai: [model("gpt-8", { cost: { input: 1, output: 2 }, reasoning: true })],
      openrouter: [model("openai/gpt-9")],
    },
    { "openai/gpt-9": { inherit: "openai/gpt-8" } },
  );
  expect(catalog.model("openai", "gpt-9")?.cost).toEqual({ input: 1, output: 2 });
  expect(catalog.model("openrouter", "openai/gpt-9")?.cost).toBeUndefined();
  expect(catalog.model("openrouter", "openai/gpt-9")?.reasoning).toBe(true);
});

test("a reseller borrows the vendor's price tiers only at the vendor's base price", async () => {
  const catalog = curate(
    {
      openai: [model("gpt-9")],
      openrouter: [model("openai/gpt-9", { cost: { input: 3, output: 4 } })],
      vercel: [model("openai/gpt-9", { cost: { input: 1, output: 2 } })],
    },
    {
      "openai/gpt-9": {
        cost: { input: 1, output: 2, tiers: [{ above: 272_000, input: 2, output: 3 }] },
      },
    },
  );
  const capability = new ModelCapability({ catalog });
  expect((await capability.resolve("openrouter/openai/gpt-9")).cost?.tiers).toBeUndefined();
  expect((await capability.resolve("vercel/openai/gpt-9")).cost?.tiers).toHaveLength(1);
});

test("a curated model missing from a stale store comes from the bundled snapshot", async () => {
  const catalog = curate(
    { openai: [model("gpt-8")] },
    { "openai/gpt-9": { current: true }, "codex/gpt-9": { context: { default: 500_000 } } },
    (provider, id) =>
      provider === "openai" && id === "gpt-9" ? model("gpt-9", { attachment: true }) : undefined,
  );
  const info = await new ModelCapability({ catalog }).resolve("codex/gpt-9");
  expect(info).toMatchObject({ attachment: true, limit: { context: 1_000_000, default: 500_000 } });
  expect(legacyById(catalog, "codex")).toEqual({ "gpt-8": true, "gpt-9": false });
});

test("entries without a known window, and inherit cycles, resolve to nothing", () => {
  const catalog = curate(
    { openai: [] },
    { "openai/a": { inherit: "openai/b" }, "openai/b": { inherit: "openai/a" } },
  );
  expect(catalog.model("openai", "a")).toBeUndefined();
  expect(catalog.models("openai")).toEqual([]);
});

test("a user override can restore the full window", async () => {
  const catalog = curate(
    { openai: [model("gpt-9")] },
    { "codex/gpt-9": { context: { default: 272_000 } } },
  );
  const config = parseCoreConfigV3ToUniversal({
    configVersion: 3,
    models: { capability: { overrides: { "codex/gpt-9": { limit: { default: 1_000_000 } } } } },
  });
  const capability = new ModelCapability({
    catalog,
    overrides: config.models.capability.overrides,
  });
  expect((await capability.resolve("codex/gpt-9")).limit).toEqual({
    context: 1_000_000,
    output: 64_000,
    default: 1_000_000,
  });
});

test("every shipped entry resolves from the bundled snapshot", () => {
  const snapshot = decodeModelsDevRegistry(JSON.parse(bundledSnapshot))!;
  const catalog = curateModelCatalog(registryModelCatalog(snapshot), curatedCatalog);
  for (const spec of Object.keys(curatedCatalog.models))
    expect(catalog.model(specProvider(spec), specModel(spec)), spec).toBeDefined();
});

test("the shared cache serves shipped models that its stored catalog predates", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "lilac-catalog-stale-"));
  const cachePath = path.join(dataDir, "cache", "models.dev.sqlite");
  new ModelCatalogCache({ cachePath, snapshot: registry({ openai: [model("gpt-8")] }) }).current();
  const module = new URL("../model-catalog-cache.ts", import.meta.url).pathname;
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { modelCatalogCache } = await import(${JSON.stringify(module)});
       const catalog = modelCatalogCache.current();
       console.log(catalog.modelIds("openai").includes("gpt-8"), catalog.model("codex", "gpt-6.3-astra")?.limit.default);`,
    ],
    { env: { ...process.env, DATA_DIR: dataDir }, stdout: "pipe", stderr: "inherit" },
  );
  expect((await new Response(child.stdout).text()).trim()).toBe("true 272000");
  await rm(dataDir, { recursive: true, force: true });
});
