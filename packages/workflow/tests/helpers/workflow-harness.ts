import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { createLilacBus, type RawBus } from "@stanley2058/lilac-event-bus";

import { DurableWorkflowStore } from "../../src/durable-workflow-store";
import { WorkflowEngine } from "../../src/workflow-engine";
import { WorkflowWaitResolver } from "../../src/workflow-wait-resolver";
import {
  agentWorkflowSource,
  blobStore,
  CapturingRawBus,
  compileTestWorkflow,
} from "../workflow-engine-fixtures";
import { migratedWorkflowDb } from "./migrated-workflow-db";

type EngineOptions = ConstructorParameters<typeof WorkflowEngine>[0];
type ResolverOptions = ConstructorParameters<typeof WorkflowWaitResolver>[0];

export function openWorkflowHarness<TStore extends DurableWorkflowStore = DurableWorkflowStore>(
  options: { raw?: RawBus; Store?: new (path: string) => TStore } = {},
) {
  const dbPath = migratedWorkflowDb();
  const Store = options.Store ?? DurableWorkflowStore;
  const store = new Store(dbPath) as TStore;
  const stores: DurableWorkflowStore[] = [store];
  const bus = createLilacBus(options.raw ?? new CapturingRawBus());
  const running: { stop(): Promise<void> }[] = [];
  return {
    dbPath,
    store,
    bus,
    /** Opens the same database again, as a restarted process does. */
    reopenStore(): DurableWorkflowStore {
      const reopened = new DurableWorkflowStore(dbPath);
      stores.push(reopened);
      return reopened;
    },
    engine(overrides: Partial<EngineOptions> & Pick<EngineOptions, "subscriptionId">) {
      const engine = new WorkflowEngine({
        bus,
        store,
        blobStore,
        dataDir: dirname(dbPath),
        pollMs: 5,
        loadSnapshot: async () => agentWorkflowSource(),
        compileSource: compileTestWorkflow,
        ...overrides,
      });
      running.push(engine);
      return engine;
    },
    resolver(overrides: Partial<ResolverOptions> & Pick<ResolverOptions, "subscriptionId">) {
      const resolver = new WorkflowWaitResolver({ bus, store, ...overrides });
      running.push(resolver);
      return resolver;
    },
    async [Symbol.asyncDispose]() {
      for (const worker of running) await worker.stop();
      await bus.close();
      for (const opened of stores) opened.close();
      rmSync(dbPath, { force: true });
    },
  };
}
