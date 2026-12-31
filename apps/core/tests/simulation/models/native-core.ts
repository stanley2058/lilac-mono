import type {
  NativeRuntime,
  NativeRuntimeOptions,
} from "@stanley2058/lilac-surface-native/runtime";
import type { CoreConfig, ResolvedModelPlan } from "@stanley2058/lilac-utils";
import { Database } from "bun:sqlite";
import path from "node:path";
import type { SimulatedProcess } from "../engine/process";
import type { Generation, Simulation } from "../engine/simulation";
import { SimulationStopped } from "../engine/simulation";
import { DATABASES, OWNER, type NativeProduction } from "../native-production";
import type { Production } from "../production";
import type { SimulatedBlobs } from "./blob-store";
import type { Authority } from "./core-authority";
import type { DeliveryLedger } from "./native-ledger";
import { NativeRunner } from "./native-runner";
import { connectSimulatedBus } from "./raw-bus";
import type { SimulatedRedis } from "./redis";
import type { SimulatedWebServer } from "./web-server";

export const INSTALLATION = "simulated";
export const MODEL = "openai/native-fixture";
/** `CORE_REQUEST_DELIVERY_MAINTENANCE_INTERVAL_MS` in create-core-runtime.ts */
const MAINTENANCE_MS = 60_000;

export function nativeConfig(
  { utils }: NativeProduction,
  provider: "local" | "clerk" = "local",
): CoreConfig {
  const config = utils.parseCoreConfigV2ToUniversal({});
  config.models.main = { model: MODEL };
  config.models.capability = { forceUnknownProviders: ["openai"], overrides: {} };
  return withNativeSurface(config, provider);
}

/** Turns the native surface on. */
export function withNativeSurface(
  config: CoreConfig,
  provider: "local" | "clerk" = "local",
): CoreConfig {
  config.conversation.thread.summarization.enabled = false;
  const { native } = config.surface;
  native.enabled = true;
  native.installationId = INSTALLATION;
  native.host = "127.0.0.1";
  native.port = 0;
  native.publicUrl = "http://lilac.simulated";
  native.allowedOrigins = ["http://lilac.simulated"];
  native.auth.provider = provider;
  native.auth.ownerId = OWNER;
  return config;
}

/** What Core has besides, and what no client of a scenario asks for. */
export function absentParts(Result: Production["Result"]) {
  return {
    configFiles: {} as NativeRuntimeOptions["configFiles"],
    mcpRegistry: {
      reload: () => Promise.resolve(Result.ok([])),
      list: () => [],
      getCatalogServers: () => [],
      getTools: () => [],
    },
  } satisfies Partial<NativeRuntimeOptions>;
}

const PLAN: ResolvedModelPlan = {
  head: {
    spec: MODEL,
    provider: "openai",
    modelId: "native-fixture",
  } as ResolvedModelPlan["head"],
  fallbacks: [],
};

export type CoreInput = {
  readonly simulation: Simulation;
  readonly process: () => SimulatedProcess;
  readonly production: Production;
  readonly native: NativeProduction;
  readonly config: CoreConfig;
  readonly directory: string;
  readonly redis: SimulatedRedis;
  readonly resend: boolean | "always";
  readonly web: SimulatedWebServer;
  readonly ledger: DeliveryLedger;
  readonly answers: "short" | "long";
  readonly blobs: SimulatedBlobs;
  readonly authority: Authority;
  /** Core also maintains the files of its conversations. */
  readonly maintainsFiles: boolean;
};

/** One life of Core with production's native surface, started with the steps of `native-surface-start.ts`. */
export function bootCore(input: CoreInput, generation: Generation): void {
  const exit = (error: unknown): void => {
    if (error instanceof SimulationStopped || !generation.alive) return;
    const reason = error instanceof Error ? error.message : String(error);
    // The code that reports it runs on to the end of its turn.
    generation.after("exit", 0, () => input.process().exit(reason));
  };
  generation.task("startup", async () => {
    try {
      await startCore(input, generation, exit);
      generation.note("serves");
    } catch (error) {
      if (error instanceof SimulationStopped) throw error;
      exit(error);
    }
  });
}

async function startCore(
  input: CoreInput,
  generation: Generation,
  fatal: (error: unknown) => void,
): Promise<void> {
  const { production, native, config, directory, simulation, ledger } = input;
  const blobStore = await input.blobs.open(generation);
  const { Result, eventBus } = production;
  const { commands, nativeStore, resources, transcripts, workflows } = native;
  const database = new Database(path.join(directory, DATABASES.native));
  generation.onEnd(() => database.close());
  const store = new nativeStore.NativeStore(database);
  store.initialize().unwrap();
  const connection = connectSimulatedBus({
    generation,
    redis: input.redis,
    eventBus,
    resend: input.resend,
  });
  let runtime: NativeRuntime | undefined;
  const log = (message: string): void => generation.note(`logs ${message}`);
  const ended = new AbortController();
  generation.onEnd(() => ended.abort());
  const transportBus = eventBus.createLilacBus(
    connection.bus,
    native.bus.createCoreEventBusDeliveryOptions({
      redis: connection.redis,
      deadLetterEncryptionKey: new Uint8Array(32),
      evidenceBlobStore: blobStore,
      logger: { warn: log, error: log },
      reportFatalError: fatal,
    }),
  );
  const lilacBus = eventBus.repeatPublications(transportBus, ended.signal);
  const transcript = new transcripts.SqliteTranscriptStore(
    path.join(directory, DATABASES.transcripts),
  );
  const workflowStore = new workflows.DurableWorkflowStore(
    path.join(directory, DATABASES.workflows),
  );
  generation.onEnd(() => {
    transcript.close();
    workflowStore.close();
  });
  const runner = new NativeRunner({
    generation,
    simulation,
    ledger,
    production,
    answers: input.answers,
    runtime: () => runtime!,
    transcripts: transcript,
  });
  const customCommands = new commands.CustomCommandManager(directory);
  (await customCommands.init()).unwrap();
  const resourceAccess = new resources.CoreResourceService({
    store: transcript,
    blobStore,
    originAdapters: new resources.ResourceOriginAdapterRegistry([]),
  });
  const created = await native.runtime.createNativeRuntime({
    ...absentParts(Result),
    installation: {
      database,
      store,
      ...input.authority(generation, store, database),
    },
    ...(config.surface.native.auth.provider === "clerk" ? { publishableKey: "pk_simulated" } : {}),
    bus: runner.bus(lilacBus, eventBus.lilacEventTypes.CmdRequestMessage),
    blobs: blobStore,
    transcript,
    resourceAccess,
    getConfig: () => config,
    resolveRunModel: () => Result.ok(PLAN),
    dataDir: directory,
    workspaceRoot: directory,
    denyPaths: [],
    subscriptionPrefix: "core",
    customCommands,
    adapters: { registeredPlatforms: () => [], resolve: () => null },
    conversationThreads: () => undefined,
    runner: () => runner,
    workflows: workflowStore,
    deliveryState: (id) => Result.ok(ledger.state(id)),
    reportFatalError: fatal,
    warn: (message, error) => generation.note(`warns: ${message}: ${error.message}`),
  });
  runtime = created.unwrap();
  await native.order.startNativeOutput(runtime);
  await native.order.recoverNativeSurface(runtime);
  runner.resume();
  await native.order.resumeNativeExecution(runtime);
  input.web.host(generation);
  native.order.openNativeIngress(runtime);
  const served = runtime;
  maintainRegularly(generation, async () => {
    const outcomes: Array<Promise<Maintained>> = [served.maintain()];
    if (!input.maintainsFiles) return Promise.all(outcomes);
    await outcomes[0];
    const direct = served.listDirectSessionIds().match({ ok: (ids) => ids, err: () => [] });
    transcript.applyRetention(Date.now(), direct);
    outcomes.push(
      blobStore.maintain(),
      resourceAccess.maintain({ limit: 64 }),
      transcript.maintainCoreOwnedBlobs({ blobStore, limit: 64 }),
    );
    return Promise.all(outcomes);
  });
}

type Maintained = { match<T>(cases: { ok: () => T; err: (error: Error) => T }): T };

/** What Core's maintenance of the request delivery does for the native surface. */
function maintainRegularly(
  generation: Generation,
  maintain: () => Promise<readonly Maintained[]>,
): void {
  let running = false;
  setInterval(() => {
    if (running) return;
    running = true;
    void maintain().then((outcomes) => {
      running = false;
      for (const outcome of outcomes)
        outcome.match({
          ok: () => undefined,
          err: ({ message }) => generation.note(`does not maintain its data: ${message}`),
        });
    });
  }, MAINTENANCE_MS);
}
