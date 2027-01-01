import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMemoryBlobStore } from "@stanley2058/lilac-blob-storage";
import {
  createLilacBus,
  EventDeliveryStopped,
  EventDeliveryTransportFailed,
  type EventDeliveryDoneError,
  type LilacBus,
  type RawBus,
} from "@stanley2058/lilac-event-bus";
import { parseCoreConfigV2ToUniversal } from "@stanley2058/lilac-utils";
import { Result, type Result as ResultType } from "better-result";
import { startHeartbeatServiceResult } from "../../src/heartbeat/heartbeat-service";
import type { SurfaceAdapter } from "@stanley2058/lilac-surface-contracts/adapter";
import { createDiscordRelayPolicy } from "@stanley2058/lilac-surface-discord/discord-runtime-descriptor";
import { bridgeBusToAdapter } from "../../src/surface/bridge/subscribe-from-bus";
import { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import { startWorkflowActionResolver } from "@stanley2058/lilac-workflow/workflow-action-resolver";
import { WorkflowLiveParentBridge } from "@stanley2058/lilac-workflow/workflow-live-parent-bridge";
import { WorkflowProgressProjector } from "@stanley2058/lilac-workflow/workflow-progress-projector";
import { createInMemoryDeliveryBus } from "../../../../packages/event-bus/tests/helpers/in-memory-delivery-bus";
import { migratedWorkflowDb } from "../../../../packages/workflow/tests/helpers/migrated-workflow-db";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function endableBus() {
  const ends = new Map<string, (error: EventDeliveryDoneError) => void>();
  const raw: RawBus = {
    ...createInMemoryDeliveryBus(),
    subscribe: async (topic) => {
      const done = Promise.withResolvers<ResultType<void, EventDeliveryDoneError>>();
      ends.set(topic, (error) => done.resolve(Result.err(error)));
      return Result.ok({
        done: done.promise,
        // A reader that stops in the middle of an event can report the stop as an error.
        stop: async () => {
          done.resolve(Result.err(new EventDeliveryStopped({ reason: "requested", message: "" })));
          return Result.ok(undefined);
        },
      });
    },
  };
  return { bus: createLilacBus(raw), ends };
}

async function workflowStore() {
  const directory = await mkdtemp(path.join(tmpdir(), "lilac-subscription-failure-"));
  const store = new DurableWorkflowStore(migratedWorkflowDb(path.join(directory, "workflow.db")));
  cleanups.push(
    () => rm(directory, { recursive: true, force: true }),
    () => store.close(),
  );
  return store;
}

type Start = (
  bus: LilacBus,
  reportFatalError: (error: Error) => void,
) => Promise<() => Promise<unknown>>;

const startRelay: Start = async (bus, reportFatalError) => {
  const adapter = {} as SurfaceAdapter;
  const relay = await bridgeBusToAdapter({
    adapter,
    blobStore: (await createMemoryBlobStore()).unwrap(),
    bus,
    platform: "discord",
    policy: createDiscordRelayPolicy(adapter),
    subscriptionId: "relay",
    reportFatalError,
  });
  return () => relay.stop();
};

const startProjector: Start = async (bus, reportFatalError) => {
  const projector = new WorkflowProgressProjector({
    bus,
    store: await workflowStore(),
    ports: new Map(),
    subscriptionId: "projector",
    reportFatalError,
  });
  await projector.start();
  return () => projector.stop();
};

const startActionResolver: Start = async (bus, reportFatalError) => {
  const resolver = await startWorkflowActionResolver({
    bus,
    store: await workflowStore(),
    subscriptionId: "actions",
    reportFatalError,
  });
  return () => resolver.stop();
};

const startLiveParentBridge: Start = async (bus, reportFatalError) => {
  const bridge = new WorkflowLiveParentBridge({
    bus,
    store: await workflowStore(),
    subscriptionId: "live-parents",
    unfinishedRequestIds: () => Result.ok([]),
    blobStore: (await createMemoryBlobStore()).unwrap(),
    reportFatalError,
  });
  await bridge.start();
  return () => bridge.stop();
};

const startHeartbeat: Start = async (bus, reportFatalError) => {
  const service = (
    await startHeartbeatServiceResult({
      bus,
      subscriptionId: "heartbeat",
      config: parseCoreConfigV2ToUniversal({}),
      schedules: { syncHeartbeatDiscovery: () => Result.ok(undefined) },
      hasFinishedWake: () => true,
      hasUnfinishedRequest: () => Result.ok(true),
      reportFatalError,
    })
  ).unwrap();
  return () => service.stopOutcome();
};

test.each([
  ["the relay", "cmd.request", startRelay],
  ["the relay", "cmd.surface", startRelay],
  ["the relay", "evt.request", startRelay],
  ["the workflow progress projector", "evt.workflow", startProjector],
  ["the workflow action resolver", "evt.adapter", startActionResolver],
  ["the live parent bridge", "evt.workflow", startLiveParentBridge],
  ["the heartbeat", "evt.request", startHeartbeat],
])(
  "%s reports a failed %s subscription as fatal, but not its own stop",
  async (_, topic, start) => {
    const failed = endableBus();
    const reported = Promise.withResolvers<Error>();
    const stopFailed = await start(failed.bus, reported.resolve);
    cleanups.push(stopFailed);
    const failure = new EventDeliveryTransportFailed({
      cause: new Error("closed"),
      operation: "read",
      message: "The subscription ended",
    });
    failed.ends.get(topic)!(failure);
    expect(await reported.promise).toBe(failure);

    const reports: Error[] = [];
    const stop = await start(endableBus().bus, (error) => reports.push(error));
    await stop();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(reports).toEqual([]);
  },
);
