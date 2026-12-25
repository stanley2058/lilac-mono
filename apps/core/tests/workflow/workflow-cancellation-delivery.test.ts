import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMemoryBlobStore } from "@stanley2058/lilac-blob-storage";
import {
  createLilacBus,
  lilacEventTypes,
  type LilacMessageForTopic,
  type RawBus,
} from "@stanley2058/lilac-event-bus";
import {
  RequestDeliveryCoordinator,
  SqliteRequestDeliveryStore,
  corePreparedRequestEnvelopeSchema,
  coreRequestDeliveryCodecs,
  createCoreRequestDeliveryAdmission,
  createDurableCoreRequestBus,
  createLilacBusRequestDeliveryPublisher,
  type CorePreparedRequestEnvelope,
} from "@stanley2058/lilac-request-delivery";
import { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import { WorkflowEngine } from "@stanley2058/lilac-workflow/workflow-engine";
import { WorkflowWaitResolver } from "@stanley2058/lilac-workflow/workflow-wait-resolver";
import { Result } from "better-result";
import { z } from "zod";

import {
  createRealCoreBusFixture,
  requireBusOk,
  withBusDeadline,
} from "../../../../packages/request-delivery/tests/helpers/real-core-bus";
import { migratedWorkflowDb } from "../../../../packages/workflow/tests/helpers/migrated-workflow-db";
import {
  operation,
  revision,
  run,
} from "../../../../packages/workflow/tests/helpers/workflow-records";
import { workflowStoreValue } from "../../../../packages/workflow/tests/workflow-store-test-helpers";

/**
 * Stopping a consumer waits for a blocking read of up to 500 ms to end. A longer read is disconnected
 * instead, so those keep their own wait.
 */
function shortenIdleReads(raw: RawBus): void {
  const subscribe = raw.subscribe.bind(raw);
  raw.subscribe = (topic, options, ...rest) => {
    const waitMs = options.batch?.maxWaitMs ?? 1_000;
    const batch = { ...options.batch, maxWaitMs: waitMs > 500 ? waitMs : 10 };
    return subscribe(topic, { ...options, batch }, ...rest);
  };
}

function cancellationDeliveryFixture(requestIds = ["request-a"]) {
  const directory = mkdtempSync(join(tmpdir(), "workflow-cancellation-delivery-"));
  const workflowPath = migratedWorkflowDb(join(directory, "workflow.sqlite"));
  const deliveryPath = join(directory, "delivery.sqlite");
  const seed = new DurableWorkflowStore(workflowPath);
  const db = new Database(workflowPath);
  workflowStoreValue(seed.createInvocation({ revision: revision(), run: run() }));
  seed.tryClaimRun({ runId: "run-1", claimerId: "worker", now: 20 });
  for (const requestId of requestIds) {
    seed.createOperation(operation("run-1", requestId), "worker");
    db.run(
      `INSERT INTO workflow_request_dispatches
       (request_id, run_id, operation_id, session_id, platform, policy_json, active, created_at, updated_at, dispatch_epoch)
       VALUES (?, 'run-1', ?, 'session', 'discord', '{}', 1, 20, 20, 'epoch')`,
      [requestId, requestId],
    );
  }
  expect(
    seed.terminalizeRun({
      runId: "run-1",
      from: "running",
      to: "failed",
      ownerId: "worker",
      now: 30,
      detail: "synthetic failure",
      result: null,
      resultArtifact: null,
    }),
  ).toBe(true);
  db.close();
  seed.close();

  const publications: CorePreparedRequestEnvelope[] = [];
  const claims: string[] = [];
  const failedRequests = new Set<string>();
  let failAt: "claim" | "publish" | "confirm" | undefined;
  const fail = (stage: typeof failAt) => {
    if (failAt === undefined || failAt !== stage) return;
    failAt = undefined;
    throw new Error(`Synthetic ${stage} transport failure`);
  };
  const raw: RawBus = {
    publish: async () => {
      throw new Error("Unexpected ordinary publication");
    },
    async acquireRequestPublicationClaim(requestDeliveryId) {
      claims.push(requestDeliveryId);
      fail("claim");
      return { status: "acquired", claim: { requestDeliveryId, token: crypto.randomUUID() } };
    },
    async publishClaimedRequest(message, options) {
      fail("publish");
      if (failedRequests.has(options.headers?.request_id ?? ""))
        throw new Error("Synthetic request failure");
      publications.push(
        corePreparedRequestEnvelopeSchema.parse({ headers: options.headers, data: message.data }),
      );
      const id = `${publications.length}-0`;
      return { status: "published", receipt: { id, cursor: id } };
    },
    async confirmRequestPublication() {
      fail("confirm");
      return "confirmed";
    },
    async abandonRequestPublicationClaim() {
      return "abandoned";
    },
    async subscribe() {
      const done = Promise.withResolvers<Result<void, never>>();
      return Result.ok({
        done: done.promise,
        stop: async () => {
          done.resolve(Result.ok(undefined));
          return Result.ok(undefined);
        },
      });
    },
    watermark: async () => null,
    fetch: async () => ({ messages: [] }),
    close: async () => {},
  };
  return {
    publications,
    claims,
    failedRequests,
    failOnce: (stage: typeof failAt) => {
      failAt = stage;
    },
    pending() {
      const store = new DurableWorkflowStore(workflowPath);
      try {
        return store.pendingCancellations();
      } finally {
        store.close();
      }
    },
    insertIntent(requestId: string, deliveryId: string) {
      const db = new Database(workflowPath);
      try {
        db.run("INSERT INTO workflow_cancellation_outbox VALUES (?, 'session', ?)", [
          requestId,
          deliveryId,
        ]);
      } finally {
        db.close();
      }
    },
    record(requestDeliveryId: string) {
      const store = new SqliteRequestDeliveryStore({
        dbPath: deliveryPath,
        codecs: coreRequestDeliveryCodecs,
      });
      try {
        return workflowStoreValue(store.load(requestDeliveryId));
      } finally {
        store.close();
      }
    },
    async drain() {
      const store = new DurableWorkflowStore(workflowPath);
      const delivery = new SqliteRequestDeliveryStore({
        dbPath: deliveryPath,
        codecs: coreRequestDeliveryCodecs,
      });
      const blobs = workflowStoreValue(await createMemoryBlobStore());
      const coordinator = new RequestDeliveryCoordinator({
        store: delivery,
        blobStore: blobs,
        admission: createCoreRequestDeliveryAdmission(blobs),
      });
      const transportBus = createLilacBus(raw);
      const bus = createDurableCoreRequestBus({
        transportBus,
        coordinator,
        publisher: createLilacBusRequestDeliveryPublisher(transportBus),
      });
      const engine = new WorkflowEngine({
        bus,
        store,
        blobStore: blobs,
        dataDir: directory,
        subscriptionId: "cancellation-test",
        pollMs: 60_000,
        now: () => 100,
      });
      try {
        await engine.start();
      } finally {
        await engine.stop();
        store.close();
        delivery.close();
        await blobs.close({ deadlineAtMs: Date.now() + 1_000 });
      }
    },
    close: () => rmSync(directory, { recursive: true, force: true }),
  };
}

describe("workflow cancellation durable delivery", () => {
  it("publishes an already-persisted trigger intent through the engine and deletes the original key", async () => {
    const f = cancellationDeliveryFixture();
    try {
      expect(f.pending()).toEqual([
        {
          requestId: "request-a",
          sessionId: "session",
          deliveryId: "workflow-cancel:request-a:epoch",
          dispatchEpoch: "epoch",
        },
      ]);
      await f.drain();
      expect(f.publications).toHaveLength(1);
      const envelope = f.publications[0]!;
      expect(z.uuid().safeParse(envelope.data.requestDeliveryId).success).toBe(true);
      expect(envelope.data.requestDeliveryId).toBe("a12dc6ce-c5c6-8e38-95b5-d4ffe3555dd3");
      expect(envelope.data).toEqual({
        requestDeliveryId: envelope.data.requestDeliveryId,
        queue: "interrupt",
        messages: [],
        raw: { cancel: true, cancelQueued: true, workflowDispatchEpoch: "epoch" },
      });
      expect(envelope.headers).toEqual({
        request_id: "request-a",
        session_id: "session",
        request_client: "unknown",
      });
      expect(f.pending()).toEqual([]);
      expect(f.record(envelope.data.requestDeliveryId).publication?.streamId).toBe("1-0");
    } finally {
      f.close();
    }
  });

  it("keeps distinct intents separate and completes only the successful original key", async () => {
    const f = cancellationDeliveryFixture(["request-a", "request-b"]);
    f.failedRequests.add("request-b");
    try {
      await f.drain();
      expect(f.publications).toHaveLength(1);
      expect(f.publications[0]?.headers.request_id).toBe("request-a");
      expect(new Set(f.claims).size).toBe(2);
      expect(f.pending()).toEqual([
        {
          requestId: "request-b",
          sessionId: "session",
          deliveryId: "workflow-cancel:request-b:epoch",
          dispatchEpoch: "epoch",
        },
      ]);
    } finally {
      f.close();
    }
  });

  it.each(["claim", "publish", "confirm"] as const)(
    "retains the intent after %s failure and resumes stably after engine/store restart",
    async (stage) => {
      const f = cancellationDeliveryFixture();
      f.failOnce(stage);
      try {
        await f.drain();
        expect(f.pending()).toHaveLength(1);
        const id = f.claims[0]!;
        expect(z.uuid().safeParse(id).success).toBe(true);
        expect(f.record(id).state).toBe("prepared");
        expect(f.publications).toHaveLength(stage === "confirm" ? 1 : 0);
        await f.drain();
        expect(f.claims).toEqual([id, id]);
        expect(f.pending()).toEqual([]);
        expect(f.publications).toHaveLength(1);
        expect(f.record(id).publication?.streamId).toBe("1-0");
      } finally {
        f.close();
      }
    },
  );

  it("preserves an existing UUID and distinguishes later epochs for the same request", async () => {
    const f = cancellationDeliveryFixture();
    const existingId = "00000000-0000-4000-8000-000000000001";
    try {
      f.insertIntent("existing-request", existingId);
      await f.drain();
      expect(
        f.publications.find((entry) => entry.headers.request_id === "existing-request")?.data
          .requestDeliveryId,
      ).toBe(existingId);
      const firstId = f.publications.find((entry) => entry.headers.request_id === "request-a")?.data
        .requestDeliveryId;
      expect(f.pending()).toEqual([]);
      expect(firstId).toBeDefined();
      f.insertIntent("request-a", "workflow-cancel:request-a:next-epoch");
      await f.drain();
      expect(f.publications).toHaveLength(3);
      expect(f.publications[2]?.data.requestDeliveryId).not.toBe(firstId);
      expect(f.pending()).toEqual([]);
    } finally {
      f.close();
    }
  });
});

it.concurrent("delivers persisted cancellation intents through Redis and deduplicates replay after store reopen", async () => {
  const f = await createRealCoreBusFixture();
  shortenIdleReads(f.raw);
  const workflowPath = migratedWorkflowDb(join(f.directory, "workflow.sqlite"));
  let store = new DurableWorkflowStore(workflowPath);
  const legacyId = "workflow-cancel:request-a:epoch";
  const existingId = crypto.randomUUID();
  const insert = () => {
    const db = new Database(workflowPath);
    try {
      db.run("INSERT INTO workflow_cancellation_outbox VALUES (?, 'session', ?)", [
        "request-a",
        legacyId,
      ]);
      db.run("INSERT INTO workflow_cancellation_outbox VALUES (?, 'session', ?)", [
        "request-b",
        existingId,
      ]);
    } finally {
      db.close();
    }
  };
  const messages: LilacMessageForTopic<"cmd.request">[] = [];
  const received = Promise.withResolvers<void>();
  const subscription = requireBusOk(
    await f.bus.subscribeTopic(
      "cmd.request",
      { mode: "fanout", subscriptionId: "workflow-cancellations" },
      async (message) => {
        messages.push(message);
        if (messages.length === 2) received.resolve();
        return Result.ok(undefined);
      },
      () => "commit",
    ),
  );
  const drain = async () => {
    const engine = new WorkflowEngine({
      bus: f.bus,
      store,
      blobStore: f.blobs,
      dataDir: f.directory,
      subscriptionId: "cancellation-real-bus",
      pollMs: 60_000,
    });
    try {
      await engine.start();
    } finally {
      await engine.stop();
    }
  };
  try {
    insert();
    await drain();
    await withBusDeadline(received.promise, "workflow cancellation delivery");
    expect(store.pendingCancellations()).toEqual([]);
    expect(messages.map((message) => message.type)).toEqual([
      lilacEventTypes.CmdRequestMessage,
      lilacEventTypes.CmdRequestMessage,
    ]);
    const first = messages.find((message) => message.headers?.request_id === "request-a")!;
    const second = messages.find((message) => message.headers?.request_id === "request-b")!;
    expect(first.data).toMatchObject({
      queue: "interrupt",
      messages: [],
      raw: { cancel: true, cancelQueued: true, workflowDispatchEpoch: "epoch" },
    });
    expect(z.uuid().safeParse(first.data.requestDeliveryId).success).toBe(true);
    expect(second.data).toMatchObject({
      requestDeliveryId: existingId,
      raw: { cancel: true, cancelQueued: true },
    });
    expect(first.headers).toMatchObject({ session_id: "session", request_client: "unknown" });
    expect(requireBusOk(f.store.load(first.data.requestDeliveryId)).publication?.streamId).toBe(
      first.id,
    );
    const watermark = await f.raw.watermark!("cmd.request");
    store.close();
    store = new DurableWorkflowStore(workflowPath);
    insert();
    await drain();
    expect(store.pendingCancellations()).toEqual([]);
    expect(await f.raw.watermark!("cmd.request")).toBe(watermark);
    expect(requireBusOk(f.store.load(first.data.requestDeliveryId)).publication?.streamId).toBe(
      first.id,
    );
    expect(requireBusOk(f.store.load(second.data.requestDeliveryId)).publication?.streamId).toBe(
      second.id,
    );
  } finally {
    requireBusOk(await subscription.stop());
    store.close();
    await f.close();
  }
}, 15_000);

for (const historicalVersion of [26, 27]) {
  it.concurrent(`recovers retained waits and active requests after workflow schema ${historicalVersion} upgrade`, async () => {
    const f = await createRealCoreBusFixture();
    shortenIdleReads(f.raw);
    const file = migratedWorkflowDb(join(f.directory, "old-workflow.sqlite"));
    let store = new DurableWorkflowStore(file);
    let resolver: WorkflowWaitResolver | undefined;
    let engine: WorkflowEngine | undefined;
    const db = new Database(file);
    try {
      workflowStoreValue(store.createInvocation({ revision: revision(), run: run() }));
      store.tryClaimRun({ runId: "run-1", claimerId: "older-worker", now: 20 });
      expect(store.createOperation(operation("run-1", "agent"), "older-worker")).toBe(true);
      expect(
        store.createOperationAndWait(
          { ...operation("run-1", "sleep"), kind: "wait" },
          {
            runId: "run-1",
            operationId: "sleep",
            state: "pending",
            match: { kind: "sleep" },
            matchKey: "sleep:30",
            dueAt: 30,
            deadlineAt: null,
            resolverCursor: null,
            result: null,
            resolvedBy: null,
            claimedBy: null,
            claimedAt: null,
            createdAt: 20,
            updatedAt: 20,
            resolvedAt: null,
          },
          "older-worker",
        ),
      ).toBe(true);
      db.run(`INSERT INTO workflow_request_dispatches
        (request_id, run_id, operation_id, session_id, platform, policy_json, active, created_at, updated_at, dispatch_epoch)
        VALUES ('retained-request', 'run-1', 'agent', 'retained-session', 'discord', '{}', 1, 20, 20, 'retained-epoch')`);
      const previousRun = workflowStoreValue(store.getRun("run-1"));
      const previousWait = workflowStoreValue(store.getWait("run-1", "sleep"));
      store.close();
      // Remove exactly the additive migrations after the supported blob baseline.
      db.run(`DROP INDEX idx_workflow_runs_origin_user;
        DELETE FROM workflow_schema_migrations WHERE version = 29;
        DROP TRIGGER workflow_operation_cancellation_intent;
        DROP TABLE workflow_cancellation_outbox;
        DROP INDEX idx_workflow_runs_claim;
        DROP INDEX idx_workflow_waits_deadline;
        DELETE FROM workflow_schema_migrations WHERE version = 28;`);
      if (historicalVersion === 26) {
        db.run(`DROP TABLE workflow_artifact_publications;
          DELETE FROM workflow_schema_migrations WHERE version = 27;`);
      }
      expect(
        db
          .query<{ version: number }, []>(
            "SELECT MAX(version) AS version FROM workflow_schema_migrations",
          )
          .get()?.version,
      ).toBe(historicalVersion);
      store = new DurableWorkflowStore(file);
      expect(store.listMigrations().at(-1)?.version).toBe(29);
      expect(workflowStoreValue(store.getRun("run-1"))).toEqual(previousRun);
      expect(workflowStoreValue(store.getWait("run-1", "sleep"))).toEqual(previousWait);
      const wakeup = Promise.withResolvers<void>();
      requireBusOk(
        await f.bus.subscribeTopic(
          "evt.workflow",
          {
            mode: "fanout",
            subscriptionId: "upgraded-wait-progress",
          },
          async (message) => {
            if (
              message.type === lilacEventTypes.EvtWorkflowProgressRequested &&
              message.data.runId === "run-1"
            )
              wakeup.resolve();
            return Result.ok(undefined);
          },
          () => "stop",
        ),
      );
      resolver = new WorkflowWaitResolver({
        bus: f.bus,
        store,
        subscriptionId: "upgraded-wait",
        now: () => 30,
        pollMs: 60_000,
      });
      await resolver.start();
      await resolver.reconcileTimers();
      await withBusDeadline(wakeup.promise, "retained workflow wait wakeup");
      expect(workflowStoreValue(store.getWait("run-1", "sleep"))?.state).toBe("resolved");
      await resolver.stop();
      resolver = undefined;
      const cancellation = Promise.withResolvers<LilacMessageForTopic<"cmd.request">>();
      requireBusOk(
        await f.bus.subscribeTopic(
          "cmd.request",
          {
            mode: "fanout",
            subscriptionId: "upgraded-cancellation",
          },
          async (message) => {
            cancellation.resolve(message);
            return Result.ok(undefined);
          },
          () => "stop",
        ),
      );
      expect(
        store.terminalizeRun({
          runId: "run-1",
          from: "running",
          to: "failed",
          ownerId: "older-worker",
          now: 31,
          detail: "cancel retained active request",
          result: null,
          resultArtifact: null,
        }),
      ).toBe(true);
      expect(store.pendingCancellations()).toEqual([
        {
          requestId: "retained-request",
          sessionId: "retained-session",
          deliveryId: "workflow-cancel:retained-request:retained-epoch",
          dispatchEpoch: "retained-epoch",
        },
      ]);
      engine = new WorkflowEngine({
        bus: f.bus,
        store,
        blobStore: f.blobs,
        dataDir: f.directory,
        subscriptionId: "upgraded-engine",
        now: () => 32,
        pollMs: 60_000,
      });
      await engine.start();
      const interrupt = await withBusDeadline(
        cancellation.promise,
        "upgraded cancellation delivery",
      );
      await f.waitForCommit(interrupt.id, "cmd.request");
      expect(interrupt.headers).toMatchObject({
        request_id: "retained-request",
        session_id: "retained-session",
      });
      expect(interrupt.data).toMatchObject({
        queue: "interrupt",
        raw: { cancel: true, cancelQueued: true },
      });
      expect(z.uuid().safeParse(interrupt.data.requestDeliveryId).success).toBe(true);
      expect(store.pendingCancellations()).toEqual([]);
      expect(
        requireBusOk(f.store.load(interrupt.data.requestDeliveryId)).publication?.streamId,
      ).toBe(interrupt.id);
    } finally {
      await engine?.stop();
      await resolver?.stop();
      store.close();
      db.close();
      await f.close();
    }
  }, 15_000);
}
