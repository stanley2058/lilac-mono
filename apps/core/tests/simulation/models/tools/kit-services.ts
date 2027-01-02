import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CoreConfig } from "@stanley2058/lilac-utils";
import type { CoreToolPluginRuntime } from "../../../../src/plugins";
import type { Production } from "../../production";
import type { CoreExtension, ExtendCore } from "../core-extension";
import type { KitName } from "./kit-names";
import { CONFIG_COMMENT, CONFIG_FILE, MODEL } from "./plan-config";
import { CATALOG_MODELS, CATALOG_SEARCH, SKILL } from "./plan-lookup";
import { SEARCH_HOST, VIDEO_HOST } from "./web-service";

/** What only some kits need of production. */
export type KitProduction = {
  readonly discovery: typeof import("@stanley2058/lilac-conversation-memory/discovery-service");
  readonly environment: typeof import("@stanley2058/lilac-utils").env;
};

export async function loadKitProduction({ root }: Production): Promise<KitProduction> {
  const core = path.join(root, "apps/core");
  const dependency = (name: string) => import(Bun.resolveSync(name, core));
  const catalog: typeof import("@stanley2058/lilac-utils/model-catalog-cache") = await dependency(
    "@stanley2058/lilac-utils/model-catalog-cache",
  );
  await keepCatalogInMemory(catalog.modelCatalogCache);
  return {
    discovery: await dependency("@stanley2058/lilac-conversation-memory/discovery-service"),
    environment: (await dependency("@stanley2058/lilac-utils")).env,
  };
}

/** Production keeps one catalog for the whole process in its data directory, which here ends with its case. */
async function keepCatalogInMemory(
  cache: typeof import("@stanley2058/lilac-utils/model-catalog-cache").modelCatalogCache,
): Promise<void> {
  const models = Object.fromEntries(
    Array.from({ length: CATALOG_MODELS }, (_, index) => {
      const id = `${CATALOG_SEARCH}${index + 1}`;
      const modalities = { input: ["text" as const], output: ["text" as const] };
      return [id, { id, name: id, modalities, limit: { context: 1_000, output: 100 } }];
    }),
  );
  const openai = { id: "openai", npm: "simulated", name: "OpenAI", models };
  // Another test of this process can have opened it already, with the models of production.
  const fresh = { options: { snapshot: { openai }, cachePath: ":memory:" }, store: undefined };
  Object.assign(cache, fresh, { curated: undefined });
  await cache.read();
}

/** The files that production reads for a kit whose case gives Core its configuration in another way. */
const SETTINGS: Partial<Record<KitName, string>> = {
  config: `${CONFIG_COMMENT}\nconfigVersion: 3\nmodels:\n  main:\n    model: ${MODEL}\n`,
  web: "configVersion: 3\ntools:\n  web:\n    extract:\n      providers: [firecrawl]\n",
};

/**
 * Production finds its web services over its environment, which belongs to the whole process. The keys of the host
 * must not choose them. A case calls the result to give everything back.
 */
function takeWebServices({ environment }: KitProduction): () => void {
  const { web } = environment.tools;
  const { xai } = environment.providers;
  const before = { web: { ...web }, xai: { ...xai } };
  Object.assign(web, {
    firecrawl: { apiKey: "simulated", apiBaseUrl: `http://${SEARCH_HOST}` },
    exa: {},
    tavilyApiKey: undefined,
  });
  Object.assign(xai, { apiKey: "simulated", baseUrl: `http://${VIDEO_HOST}/v1` });
  return () => {
    Object.assign(web, before.web);
    Object.assign(xai, before.xai);
  };
}

/** What the tools of a kit find beside the files that the agent works on. The result takes back what outlives the case. */
export function prepareKit(kit: KitName, directory: string, production: KitProduction): () => void {
  const settings = SETTINGS[kit];
  if (settings) writeFileSync(path.join(directory, CONFIG_FILE), settings);
  if (kit === "web") return takeWebServices(production);
  if (kit !== "lookup") return () => {};
  const skill = path.join(directory, "skills", SKILL);
  mkdirSync(skill, { recursive: true });
  const text = `---\nname: ${SKILL}\ndescription: Counts things.\n---\n\nCount them one by one.\n`;
  writeFileSync(path.join(skill, "SKILL.md"), text);
  return () => {};
}

/** `model_catalog` needs the third version of the configuration. The keys of the host must not choose its models. */
function withCatalog(config: CoreConfig): CoreConfig {
  const catalog = { providers: { openai: "enabled" as const } };
  return { ...config, configVersion: 3, models: { ...config.models, catalog } };
}

/** What the tools of a kit need of Core, as `create-core-runtime.ts` gives it to them. */
export function openKitServices(
  kit: KitName,
  { directory, searchStore, transcripts, config, closing }: Parameters<ExtendCore>[0],
  production: KitProduction,
): {
  readonly runtime: Partial<CoreToolPluginRuntime>;
  readonly releases: CoreExtension["releases"];
} {
  if (kit !== "lookup") return { runtime: {}, releases: {} };
  const discovery = new production.discovery.DiscoveryService({
    dbPath: path.join(directory, "discovery.db"),
    dataDir: directory,
    discordSearchStore: searchStore,
    transcriptStore: transcripts,
    getConfig: async () => config,
  });
  return {
    runtime: { discovery, config: withCatalog(config) },
    releases: { "discoveryService.close": closing(discovery) },
  };
}
