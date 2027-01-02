import type { Generation, Simulation } from "../../engine/simulation";
import type { SimulatedBlobs } from "../../models/blob-store";
import { connectSimulatedBus } from "../../models/raw-bus";
import type { SimulatedRedis } from "../../models/redis";
import type { AcceptedWork, AgentLedger } from "../../models/workflow-agents";
import { WorkflowRunner } from "../../models/workflow-runner";
import type { Production, WorkflowProduction, WorkflowToolProduction } from "../../production";
import type { Hearing } from "./hearing";
import type { Core } from "./users";

/**
 * Starts Core's workflow engine, trigger scheduler, wait resolver and workflow tool with their SQLite store and
 * bus client, in the order that `create-core-runtime.ts` uses. The agent runner is a model.
 */
export async function startWorkflowCore(input: {
  readonly generation: Generation;
  readonly simulation: Simulation;
  readonly production: Production;
  readonly modules: WorkflowProduction & WorkflowToolProduction;
  readonly directory: string;
  readonly dbPath: string;
  readonly blobs: SimulatedBlobs;
  readonly redis: SimulatedRedis;
  readonly redisOutages: boolean;
  readonly maxActiveRuns: number;
  readonly ledger: AgentLedger;
  readonly notices: Map<string, string>;
  readonly hearing: Hearing;
  readonly checkRequest: (work: AcceptedWork, policy: object) => void;
  readonly fail: (error: unknown) => void;
}): Promise<Core> {
  const { generation, production, modules, ledger, fail } = input;
  const { eventBus } = production;
  const blobStore = await input.blobs.open(generation);
  const store = new modules.store.DurableWorkflowStore(input.dbPath);
  generation.onEnd(() => store.close());
  store.releaseClaimsOfEndedProcess?.();
  const connection = connectSimulatedBus({
    generation,
    redis: input.redis,
    eventBus,
    resend: input.redisOutages || "always",
  });
  const bus = eventBus.createLilacBus(connection.bus, {
    deadLetter: new eventBus.RedisEventDeadLetter({
      redis: connection.redis,
      encryptionKey: new Uint8Array(32),
    }),
  });
  await modules.artifacts.maintainWorkflowArtifactPublications({ blobStore, workflowStore: store });
  const own = { bus, store };
  const getMaxActiveRuns = (): number => input.maxActiveRuns;
  const waits = new modules.waits.WorkflowWaitResolver(own);
  const triggers = new modules.triggers.WorkflowTriggerScheduler({
    ...own,
    getMaxActiveRuns,
    reportFatalPanic: fail,
  });
  const engine = new modules.engine.WorkflowEngine({
    store,
    bus: input.hearing.attach(bus),
    dataDir: input.directory,
    blobStore,
    subscriptionId: "engine",
    recordDisruption(sessionId, key, text) {
      input.notices.set(`${sessionId}:${key}`, text);
      return production.Result.ok(undefined);
    },
    reportFatalError: fail,
  });
  const runner = new WorkflowRunner({
    ...own,
    generation,
    ledger,
    production,
    checkRequest: input.checkRequest,
    fatal: fail,
  });
  const tool = new modules.tool.ProgrammaticWorkflow({
    ...own,
    dataDir: input.directory,
    blobStore,
    getMaxActiveRuns,
  });
  await waits.start();
  await triggers.start();
  await runner.start();
  await engine.start();
  runner.activate();
  await tool.init();
  return {
    generation,
    bus,
    tool,
    blobStore,
    readyAt: input.simulation.now,
    async stop() {
      // Core goes on with the next step when one fails.
      await Promise.allSettled([waits.stop()]);
      await Promise.allSettled([triggers.stop()]);
      await engine.stop();
    },
  };
}
