import { workflowStoreValue } from "./workflow-store-test-helpers";
import { describe, expect, it, spyOn } from "bun:test";
import { rmSync } from "node:fs";
import fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { Result } from "better-result";
import { z } from "zod";
import {
  createLilacBus,
  EventPublishTransportFailed,
  lilacEventTypes,
  type LilacBus,
  type Message,
  type PublishOptions,
  type SubscriptionOptions,
} from "@stanley2058/lilac-event-bus";
import {
  startResultForTest,
  type TestRawMessageHandler,
} from "../../event-bus/tests/helpers/result-raw-bus";
import { DurableWorkflowStore } from "../src/durable-workflow-store";
import { WorkflowEngine } from "../src/workflow-engine";
import { sendPendingCancellations } from "../src/workflow-run-cancel";
import { canonicalJsonSha256 } from "../src/workflow-definition";
import { WORKFLOW_MANUAL_RECONCILIATION_DETAIL } from "../src/workflow-domain";
import { WorkflowWaitResolver } from "../src/workflow-wait-resolver";
import { readWorkflowValueArtifact } from "../src/workflow-artifact-store";
import { migratedWorkflowDb } from "./helpers/migrated-workflow-db";
import {
  parseWorkflowCallSiteManifest,
  blobStore,
  HandoffInterceptStore,
  HeartbeatTrackingWorkflowStore,
  CapturingRawBus,
  LiveCapturingRawBus,
  OutageRawBus,
  DeferredInterruptFailureRawBus,
  createApprovedRun,
  waitFor,
  persistedAgentInput,
  workflowSource,
  compileTestWorkflow,
  agentWorkflowSource,
  firstOperationId,
} from "./workflow-engine-fixtures";

describe("WorkflowEngine", () => {
  it("lets a replacement engine adopt a tombstoned receipt before redispatch", async () => {
    const dbPath = join(
      tmpdir(),
      `workflow-engine-replacement-receipt-${crypto.randomUUID()}.sqlite`,
    );
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const bus = createLilacBus(new CapturingRawBus());
    createApprovedRun(
      store,
      "run-1",
      {},
      { operation: 10000, result: 10000 },
      {
        kind: "live_parent",
        parentRequestId: "parent-replacement",
        parentSessionId: "parent-session",
        parentRequestClient: "discord",
        parentToolCallId: "parent-tool",
        childRequestId: "child-replacement",
        childSessionId: "child-session",
        profile: "explore",
        sessionName: "replacement-test",
        depth: 1,
        reasoning: null,
        fallbackToSurface: false,
        fallbackProgressTarget: null,
        deferredDelivery: true,
      },
    );
    let firstNow = 10;
    let receiptCommitted = false;
    const first = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "replacement-receipt-first",
      pollMs: 5,
      now: () => firstNow,
      loadSnapshot: async () => agentWorkflowSource(),
      compileSource: compileTestWorkflow,
      dispatchAgentRequest: async (request) => {
        const runOwnerId = workflowStoreValue(store.getRun(request.run.runId))?.claimedBy;
        if (!runOwnerId) throw new Error("Missing initial run owner");
        expect(
          store.claimWorkflowRequestPromptPublication({
            requestId: request.requestId,
            runId: request.run.runId,
            operationId: request.operation.operationId,
            runOwnerId,
            now: firstNow,
          }),
        ).toBe(true);
        expect(
          store.claimWorkflowRequest({
            requestId: request.requestId,
            dispatchEpoch: request.dispatchEpoch,
            ownerId: "runner-before-crash",
            now: firstNow,
          }),
        ).toBe(true);
        firstNow += 1;
        receiptCommitted = store.recordWorkflowRequestTerminal({
          requestId: request.requestId,
          runId: request.run.runId,
          operationId: request.operation.operationId,
          dispatchEpoch: request.dispatchEpoch,
          ownerId: "runner-before-crash",
          state: "resolved",
          output: "replacement receipt result",
          usage: { inputTokens: 7, outputTokens: 5, totalTokens: 12 },
          now: firstNow,
        });
        return await new Promise((resolve) => {
          request.signal.addEventListener(
            "abort",
            () =>
              resolve({ state: "cancelled", output: "", detail: "engine crashed", usage: null }),
            { once: true },
          );
        });
      },
    });
    let replacementDispatches = 0;
    const replacement = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "replacement-receipt-second",
      pollMs: 5,
      now: () => 100000,
      loadSnapshot: async () => agentWorkflowSource(),
      compileSource: compileTestWorkflow,
      dispatchAgentRequest: async () => {
        replacementDispatches += 1;
        throw new Error("Replacement engine must adopt the receipt before dispatch");
      },
    });
    try {
      await first.start();
      await waitFor(() => receiptCommitted);
      await first.stop();
      expect(workflowStoreValue(store.getRun("run-1"))?.state).toBe("running");
      expect(workflowStoreValue(store.listOperations("run-1"))[0]?.state).toBe("dispatched");
      await replacement.start();
      await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "succeeded");
      expect(replacementDispatches).toBe(0);
      expect(workflowStoreValue(store.getRun("run-1"))?.result).toBe("replacement receipt result");
      expect(workflowStoreValue(store.listOperations("run-1"))[0]).toMatchObject({
        state: "succeeded",
        output: "replacement receipt result",
        usage: { inputTokens: 7, outputTokens: 5, totalTokens: 12 },
      });
      expect([
        ...workflowStoreValue(
          store.listPendingLiveParentCompletions("parent-replacement", 100, true),
        ),
      ]).toMatchObject([{ runId: "run-1", result: "replacement receipt result" }]);
    } finally {
      await first.stop();
      await replacement.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  for (const raceWindow of ["handoff", "authorization"] as const) {
    it(`adopts a receipt committed during the ${raceWindow} dispatch window`, async () => {
      const dbPath = join(
        tmpdir(),
        `workflow-engine-${raceWindow}-receipt-${crypto.randomUUID()}.sqlite`,
      );
      const store = new HandoffInterceptStore(migratedWorkflowDb(dbPath));
      const bus = createLilacBus(new CapturingRawBus());
      createApprovedRun(
        store,
        "run-1",
        {},
        { operation: 10000, result: 10000 },
        { kind: "detached" },
      );
      let captured:
        | {
            requestId: string;
            runId: string;
            operationId: string;
            dispatchEpoch: string;
          }
        | undefined;
      const first = new WorkflowEngine({
        bus,
        store,
        blobStore,
        dataDir: dirname(dbPath),
        subscriptionId: `${raceWindow}-receipt-first`,
        pollMs: 5,
        now: () => 10,
        loadSnapshot: async () => agentWorkflowSource(),
        compileSource: compileTestWorkflow,
        dispatchAgentRequest: async (request) => {
          const runOwnerId = workflowStoreValue(store.getRun(request.run.runId))?.claimedBy;
          if (!runOwnerId) throw new Error("Missing initial run owner");
          expect(
            store.claimWorkflowRequestPromptPublication({
              requestId: request.requestId,
              runId: request.run.runId,
              operationId: request.operation.operationId,
              runOwnerId,
              now: 10,
            }),
          ).toBe(true);
          expect(
            store.claimWorkflowRequest({
              requestId: request.requestId,
              dispatchEpoch: request.dispatchEpoch,
              ownerId: "handoff-runner",
              now: 10,
            }),
          ).toBe(true);
          captured = {
            requestId: request.requestId,
            runId: request.run.runId,
            operationId: request.operation.operationId,
            dispatchEpoch: request.dispatchEpoch,
          };
          return await new Promise((resolve) => {
            request.signal.addEventListener(
              "abort",
              () => resolve({ state: "cancelled", output: "", detail: "stopped", usage: null }),
              { once: true },
            );
          });
        },
      });
      let replacementDispatches = 0;
      const commitReceipt = () => {
        if (!captured) throw new Error("Missing captured dispatch");
        expect(
          store.recordWorkflowRequestTerminal({
            ...captured,
            ownerId: "handoff-runner",
            state: "resolved",
            output: `${raceWindow} receipt result`,
            now: 70000,
          }),
        ).toBe(true);
      };
      const replacement = new WorkflowEngine({
        bus,
        store,
        blobStore,
        dataDir: dirname(dbPath),
        subscriptionId: `${raceWindow}-receipt-second`,
        pollMs: 5,
        now: () => 70000,
        loadSnapshot: async () => agentWorkflowSource(),
        compileSource: compileTestWorkflow,
        createDispatchEpoch:
          raceWindow === "authorization"
            ? () => {
                commitReceipt();
                return "replacement-dispatch-epoch";
              }
            : undefined,
        dispatchAgentRequest: async () => {
          replacementDispatches += 1;
          throw new Error("Replacement must adopt the raced receipt");
        },
      });
      try {
        await first.start();
        await waitFor(() => captured !== undefined);
        await first.stop();
        if (raceWindow === "handoff") store.beforeHandoff = commitReceipt;
        await replacement.start();
        await waitFor(() =>
          ["succeeded", "failed"].includes(workflowStoreValue(store.getRun("run-1"))?.state ?? ""),
        );
        expect(workflowStoreValue(store.getRun("run-1"))?.state).toBe("succeeded");
        expect(replacementDispatches).toBe(0);
        expect(workflowStoreValue(store.getRun("run-1"))?.result).toBe(
          `${raceWindow} receipt result`,
        );
      } finally {
        await first.stop();
        await replacement.stop();
        await bus.close();
        store.close();
        rmSync(dbPath, { force: true });
      }
    });
  }
  it.each([
    ["shows an adopted request as running when its live owner started it earlier", false],
    ["adopts a request that ends just before the engine listens for it", true],
  ])("%s", async (_name, endsEarly) => {
    const dbPath = join(tmpdir(), `workflow-engine-live-adoption-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    class EarlyEndRawBus extends LiveCapturingRawBus {
      beforeOutputSubscription: (() => Promise<void>) | null = null;
      override async openTestSubscription(
        topic: string,
        options: SubscriptionOptions,
        handler: TestRawMessageHandler,
      ) {
        if (topic.startsWith("out.req.")) await this.beforeOutputSubscription?.();
        return await super.openTestSubscription(topic, options, handler);
      }
    }
    const raw = new EarlyEndRawBus();
    const bus = createLilacBus(raw);
    createApprovedRun(store);
    const dispatched = Promise.withResolvers<{
      requestId: string;
      runId: string;
      operationId: string;
      dispatchEpoch: string;
      sessionId: string;
    }>();
    const options = {
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      pollMs: 5,
      loadSnapshot: async () => agentWorkflowSource(),
      compileSource: compileTestWorkflow,
    };
    const first = new WorkflowEngine({
      ...options,
      subscriptionId: "live-adoption-first",
      now: () => 10,
      dispatchAgentRequest: async (request) => {
        const runOwnerId = workflowStoreValue(store.getRun("run-1"))?.claimedBy;
        if (!runOwnerId) throw new Error("Missing initial run owner");
        expect(
          store.claimWorkflowRequestPromptPublication({
            requestId: request.requestId,
            runId: request.run.runId,
            operationId: request.operation.operationId,
            runOwnerId,
            now: 10,
          }),
        ).toBe(true);
        expect(
          store.claimWorkflowRequest({
            requestId: request.requestId,
            dispatchEpoch: request.dispatchEpoch,
            ownerId: "live-runner",
            now: 10,
          }),
        ).toBe(true);
        dispatched.resolve({
          requestId: request.requestId,
          runId: request.run.runId,
          operationId: request.operation.operationId,
          dispatchEpoch: request.dispatchEpoch,
          sessionId: request.sessionId,
        });
        return await new Promise((resolve) => {
          request.signal.addEventListener(
            "abort",
            () => resolve({ state: "cancelled", output: "", detail: "stopped", usage: null }),
            { once: true },
          );
        });
      },
    });
    const replacement = new WorkflowEngine({
      ...options,
      subscriptionId: "live-adoption-second",
      now: () => 70_000,
    });
    try {
      await first.start();
      const { sessionId, ...request } = await dispatched.promise;
      const end = async () => {
        expect(
          store.recordWorkflowRequestTerminal({
            ...request,
            ownerId: "live-runner",
            state: "resolved",
            output: "adopted result",
            now: 70_001,
          }),
        ).toBe(true);
        const published = await bus.publish(
          lilacEventTypes.EvtRequestLifecycleChanged,
          { state: "resolved", ts: 70_001 },
          {
            headers: {
              request_id: request.requestId,
              session_id: sessionId,
              request_client: "unknown",
              workflow_dispatch_epoch: request.dispatchEpoch,
            },
          },
        );
        expect(published.isOk()).toBe(true);
      };
      await first.stop();
      expect(store.refreshWorkflowRequestClaim(request.requestId, "live-runner", 70_000)).toBe(
        true,
      );
      if (endsEarly) raw.beforeOutputSubscription = end;
      await replacement.start();
      if (!endsEarly) {
        await waitFor(
          () => workflowStoreValue(store.listOperations("run-1"))[0]?.state === "running",
        );
        await end();
      }
      await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "succeeded");
      expect(workflowStoreValue(store.getRun("run-1"))?.result).toBe("adopted result");
      expect(raw.messages.map((message) => message.data)).not.toContainEqual(
        expect.objectContaining({ queue: "prompt" }),
      );
    } finally {
      await first.stop();
      await replacement.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("keeps the exact dispatch alive when its receipt commits immediately after pause", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-pause-receipt-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const bus = createLilacBus(new CapturingRawBus());
    createApprovedRun(store);
    let now = 10;
    let dispatches = 0;
    let captured:
      | {
          requestId: string;
          runId: string;
          operationId: string;
          dispatchEpoch: string;
        }
      | undefined;
    const capturedByRun = new Map<
      string,
      {
        requestId: string;
        runId: string;
        operationId: string;
        dispatchEpoch: string;
      }
    >();
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "pause-receipt",
      pollMs: 5,
      now: () => now,
      loadSnapshot: async () => agentWorkflowSource(),
      compileSource: compileTestWorkflow,
      dispatchAgentRequest: async (request) => {
        dispatches += 1;
        const runOwnerId = workflowStoreValue(store.getRun(request.run.runId))?.claimedBy;
        if (!runOwnerId) throw new Error("Missing run owner");
        expect(
          store.claimWorkflowRequestPromptPublication({
            requestId: request.requestId,
            runId: request.run.runId,
            operationId: request.operation.operationId,
            runOwnerId,
            now,
          }),
        ).toBe(true);
        expect(
          store.claimWorkflowRequest({
            requestId: request.requestId,
            dispatchEpoch: request.dispatchEpoch,
            ownerId: "pause-runner",
            now,
          }),
        ).toBe(true);
        captured = {
          requestId: request.requestId,
          runId: request.run.runId,
          operationId: request.operation.operationId,
          dispatchEpoch: request.dispatchEpoch,
        };
        capturedByRun.set(request.run.runId, captured);
        return await new Promise((resolve) => {
          request.signal.addEventListener(
            "abort",
            () => resolve({ state: "cancelled", output: "", detail: "paused", usage: null }),
            { once: true },
          );
        });
      },
    });
    try {
      await engine.start();
      await waitFor(() => captured !== undefined);
      now += 1;
      expect(store.pauseRunAndChildren({ runId: "run-1", now, detail: "pause race" })?.state).toBe(
        "paused",
      );
      if (!captured) throw new Error("Missing captured pause dispatch");
      expect(
        store.recordWorkflowRequestTerminal({
          ...captured,
          ownerId: "pause-runner",
          state: "resolved",
          output: "receipt survived pause",
          usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
          now,
        }),
      ).toBe(true);
      await waitFor(
        () => workflowStoreValue(store.listOperations("run-1"))[0]?.state === "dispatched",
      );
      expect(workflowStoreValue(store.listOperations("run-1"))[0]).toMatchObject({
        attempt: 0,
        requestId: captured.requestId,
      });
      now += 1;
      expect(store.transitionRun({ runId: "run-1", from: "paused", to: "queued", now })).toBe(true);
      await waitFor(() =>
        ["succeeded", "failed"].includes(workflowStoreValue(store.getRun("run-1"))?.state ?? ""),
      );
      expect(workflowStoreValue(store.getRun("run-1"))?.state).toBe("succeeded");
      expect(dispatches).toBe(1);
      expect(workflowStoreValue(store.getRun("run-1"))?.result).toBe("receipt survived pause");
      expect(workflowStoreValue(store.listOperations("run-1"))[0]).toMatchObject({
        state: "succeeded",
        output: "receipt survived pause",
        usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
      });
      createApprovedRun(store, "run-cancelled-receipt");
      await waitFor(() => capturedByRun.has("run-cancelled-receipt"));
      now += 1;
      expect(
        store.pauseRunAndChildren({
          runId: "run-cancelled-receipt",
          now,
          detail: "pause after side effect",
        })?.state,
      ).toBe("paused");
      const cancelledCapture = capturedByRun.get("run-cancelled-receipt");
      if (!cancelledCapture) throw new Error("Missing cancelled pause dispatch");
      expect(
        store.recordWorkflowRequestTerminal({
          ...cancelledCapture,
          ownerId: "pause-runner",
          state: "cancelled",
          detail: "interrupt raced completed side effect",
          now,
        }),
      ).toBe(true);
      now += 1;
      expect(
        store.transitionRun({
          runId: "run-cancelled-receipt",
          from: "paused",
          to: "queued",
          now,
        }),
      ).toBe(false);
      expect(workflowStoreValue(store.getRun("run-cancelled-receipt"))).toMatchObject({
        state: "paused",
        terminalDetail: WORKFLOW_MANUAL_RECONCILIATION_DETAIL,
      });
      expect(workflowStoreValue(store.listOperations("run-cancelled-receipt"))[0]).toMatchObject({
        state: "blocked",
        attempt: 0,
        requestId: cancelledCapture.requestId,
        error: WORKFLOW_MANUAL_RECONCILIATION_DETAIL,
      });
      // test-wait-justification: crosses several engine poll intervals to prove terminal receipts prevent redispatch
      await Bun.sleep(25);
      expect(dispatches).toBe(2);
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("stops only the local sandbox after lease loss without interrupting successor requests", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-lease-loss-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const raw = new CapturingRawBus();
    const bus = createLilacBus(raw);
    let now = 3;
    createApprovedRun(store);
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "lease-loss-local-only",
      pollMs: 5,
      now: () => now,
      loadSnapshot: async () => agentWorkflowSource(),
      compileSource: compileTestWorkflow,
      dispatchAgentRequest: async ({ signal }) =>
        await new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => resolve({ state: "cancelled", output: "", detail: "lease lost", usage: null }),
            { once: true },
          );
        }),
    });
    try {
      await engine.start();
      await waitFor(
        () =>
          workflowStoreValue(store.listOperations("run-1", { state: "dispatched" })).length === 1,
      );
      expect(
        store.tryClaimRun({
          runId: "run-1",
          claimerId: "successor",
          now: 100,
          staleAfterMs: 50,
        })?.claimedBy,
      ).toBe("successor");
      now = 101;
      await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.claimedBy === "successor");
      // test-wait-justification: crosses several engine poll intervals to detect an incorrect successor interrupt
      await Bun.sleep(25);
      expect(
        raw.messages.some(
          (message) =>
            message.type === lilacEventTypes.CmdRequestMessage &&
            typeof message.data === "object" &&
            message.data !== null &&
            "queue" in message.data &&
            message.data.queue === "interrupt",
        ),
      ).toBe(false);
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("journals deterministic operations and captures usage and output", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const raw = new CapturingRawBus();
    const bus = createLilacBus(raw);
    let dispatches = 0;
    createApprovedRun(store);
    createApprovedRun(store, "run-2");
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "test-workflow-engine",
      pollMs: 5,
      loadSnapshot: async () =>
        workflowSource(
          "phase, agent",
          `return await phase("audit", async () => {
            const first = await agent("inspect", { profile: "explore", label: "Inspect" });
            return { first, cached: first };
          });`,
        ),
      compileSource: compileTestWorkflow,
      dispatchAgentRequest: async ({ requestId }) => {
        dispatches += 1;
        expect(requestId).toMatch(/^wfr:[a-f0-9]{20}:[a-f0-9]{20}:0$/u);
        return {
          state: "resolved",
          output: "agent output",
          detail: null,
          usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
        };
      },
    });
    try {
      await engine.start();
      await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "succeeded");
      await waitFor(() => workflowStoreValue(store.getRun("run-2"))?.state === "succeeded");
      expect(dispatches).toBe(2);
      expect(workflowStoreValue(store.getRun("run-1"))?.result).toEqual({
        first: "agent output",
        cached: "agent output",
      });
      const operations = workflowStoreValue(store.listOperations("run-1", { limit: 100 }));
      const secondOperations = workflowStoreValue(store.listOperations("run-2", { limit: 100 }));
      expect(operations.map((operation) => operation.kind)).toEqual(["phase", "agent"]);
      expect(operations[1]).toMatchObject({
        operationId: expect.stringMatching(/^wfop:/u),
        state: "succeeded",
        output: "agent output",
        usage: { totalTokens: 14 },
      });
      expect(secondOperations.map((operation) => operation.operationId)).toEqual(
        operations.map((operation) => operation.operationId),
      );
      expect(secondOperations[1]?.requestId).not.toBe(operations[1]?.requestId);
      expect(raw.messages.some((message) => message.type === "evt.workflow.usage.changed")).toBe(
        true,
      );
      expect(raw.messages.some((message) => message.type === "evt.workflow.result.ready")).toBe(
        true,
      );
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it.each([false, true])(
    "rechecks running leases after a fast restart, with live-owner refresh=%s",
    async (refreshOwner) => {
      const dbPath = join(tmpdir(), `workflow-fast-restart-${crypto.randomUUID()}.sqlite`);
      const store = new HeartbeatTrackingWorkflowStore(migratedWorkflowDb(dbPath));
      const bus = createLilacBus(new LiveCapturingRawBus());
      createApprovedRun(store);
      store.tryClaimRun({ runId: "run-1", claimerId: "previous-owner", now: 100 });
      let now = 200;
      let dispatches = 0;
      const engine = new WorkflowEngine({
        bus,
        store,
        blobStore,
        dataDir: dirname(dbPath),
        subscriptionId: "fast-restart",
        now: () => now,
        pollMs: 1000000,
        loadSnapshot: async () => agentWorkflowSource(),
        compileSource: compileTestWorkflow,
        dispatchAgentRequest: async () => {
          dispatches += 1;
          return { state: "resolved", output: "recovered", detail: null, usage: null };
        },
      });
      const tick = async () => {
        const scanned = store.observeNextQueuedScan();
        await startResultForTest(
          bus.publish(lilacEventTypes.EvtWorkflowProgressRequested, {
            runId: "run-1",
            revisionId: "revision-1",
            reason: "operation_changed",
            ts: now,
          }),
        );
        await scanned;
      };
      try {
        await engine.start();
        expect(dispatches).toBe(0);
        now = 60099;
        await tick();
        expect(workflowStoreValue(store.getRun("run-1"))?.claimedBy).toBe("previous-owner");
        if (refreshOwner) {
          expect(store.refreshRunClaim("run-1", "previous-owner", now)).toBe(true);
          now = 60100;
          await tick();
          expect(dispatches).toBe(0);
          expect(workflowStoreValue(store.getRun("run-1"))?.claimedBy).toBe("previous-owner");
          now = 120099;
        } else {
          now = 60100;
        }
        await tick();
        await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "succeeded");
        await tick();
        expect(dispatches).toBe(1);
        expect(workflowStoreValue(store.getRun("run-1"))?.result).toBe("recovered");
      } finally {
        await engine.stop();
        await bus.close();
        store.close();
        rmSync(dbPath, { force: true });
      }
    },
  );
  it("publishes the usage of a run at most once a second and once at its end", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-usage-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const raw = new CapturingRawBus();
    const bus = createLilacBus(raw);
    createApprovedRun(store);
    let now = 100_000;
    let dispatches = 0;
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "usage-workflow-engine",
      pollMs: 5,
      now: () => now,
      loadSnapshot: async () =>
        workflowSource(
          "pipeline, agent",
          `return (await pipeline([1, 2, 3, 4], async () =>
            agent("inspect", { profile: "explore" }))).length;`,
        ),
      compileSource: compileTestWorkflow,
      dispatchAgentRequest: async () => {
        dispatches += 1;
        if (dispatches === 3) now += 1_000;
        return {
          state: "resolved",
          output: "done",
          detail: null,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
    });
    try {
      await engine.start();
      await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "succeeded");
      const totals = raw.messages
        .filter((message) => message.type === "evt.workflow.usage.changed")
        .map((message) => (message.data as { usage: { totalTokens: number } }).usage.totalTokens);
      expect(totals).toEqual([2, 6, 8]);
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });

  it("announces the end of a run when the last publication of its usage fails", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-usage-failure-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    let usagePublications = 0;
    class FailingLastUsageRawBus extends CapturingRawBus {
      override async publish<TData>(
        message: Omit<Message<TData>, "id" | "ts">,
        options: PublishOptions,
      ) {
        if (message.type !== lilacEventTypes.EvtWorkflowUsageChanged) {
          return await super.publish(message, options);
        }
        usagePublications += 1;
        if (usagePublications === 2) throw new Error("usage publication failed");
        return await super.publish(message, options);
      }
    }
    const raw = new FailingLastUsageRawBus();
    const bus = createLilacBus(raw);
    createApprovedRun(store);
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "usage-failure-workflow-engine",
      pollMs: 5,
      now: () => 100_000,
      loadSnapshot: async () =>
        workflowSource(
          "pipeline, agent",
          `return (await pipeline([1, 2], async () =>
            agent("inspect", { profile: "explore" }))).length;`,
        ),
      compileSource: compileTestWorkflow,
      dispatchAgentRequest: async () => ({
        state: "resolved",
        output: "done",
        detail: null,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      }),
    });
    try {
      await engine.start();
      await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "succeeded");
      await engine.stop();
      expect(usagePublications).toBe(2);
      expect(raw.messages).toContainEqual(
        expect.objectContaining({
          type: lilacEventTypes.EvtWorkflowRunChanged,
          data: expect.objectContaining({ state: "succeeded", previousState: "running" }),
        }),
      );
      expect(raw.messages).toContainEqual(
        expect.objectContaining({ type: lilacEventTypes.EvtWorkflowResultReady }),
      );
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });

  it("recovers an older expired claim behind a full page of newer live owners", async () => {
    const dbPath = join(tmpdir(), `workflow-recovery-page-${crypto.randomUUID()}.sqlite`);
    // This exercises lease pagination, not reopening a database. Avoid 1,000 disk commits.
    const store = new DurableWorkflowStore(":memory:");
    const bus = createLilacBus(new CapturingRawBus());
    createApprovedRun(store);
    const expired = store.tryClaimRun({ runId: "run-1", claimerId: "dead-owner", now: 100 });
    if (!expired) throw new Error("expired fixture run was not claimed");
    const now = 60200;
    for (let index = 0; index < 1000; index += 1) {
      expect(
        store.createRun({
          ...expired,
          runId: `live-${index}`,
          claimedBy: "live-owner",
          claimedAt: now,
          createdAt: index + 2,
          updatedAt: now,
        }),
      ).toBe(true);
    }
    const firstPage = workflowStoreValue(store.listRuns({ state: "running", limit: 1000 }));
    expect(firstPage).toHaveLength(1000);
    expect(firstPage.some((run) => run.runId === expired.runId)).toBe(false);
    const dispatched: string[] = [];
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "expired-claim-page",
      now: () => now,
      pollMs: 1000000,
      loadSnapshot: async () => agentWorkflowSource(),
      compileSource: compileTestWorkflow,
      dispatchAgentRequest: async ({ run }) => {
        dispatched.push(run.runId);
        return { state: "resolved", output: "recovered", detail: null, usage: null };
      },
    });
    try {
      await engine.start();
      await waitFor(() => workflowStoreValue(store.getRun(expired.runId))?.state === "succeeded");
      expect(dispatched).toEqual([expired.runId]);
      expect(workflowStoreValue(store.getRun("live-0"))?.claimedBy).toBe("live-owner");
      expect(workflowStoreValue(store.getRun("live-999"))?.claimedBy).toBe("live-owner");
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("reclaims a crashed running run and replays completed operations without dispatch", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-restart-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const bus = createLilacBus(new CapturingRawBus());
    createApprovedRun(store);
    const source = agentWorkflowSource();
    const claimed = store.tryClaimRun({ runId: "run-1", claimerId: "dead", now: 3 });
    expect(claimed?.state).toBe("running");
    store.createOperation(
      {
        runId: "run-1",
        operationId: firstOperationId(source),
        callSiteId: parseWorkflowCallSiteManifest(compileTestWorkflow(source))[0]!.callSiteId,
        parentOperationId: null,
        phase: null,
        label: null,
        kind: "agent",
        input: persistedAgentInput("inspect"),
        inputSha256: canonicalJsonSha256(persistedAgentInput("inspect")),
        state: "succeeded",
        attempt: 0,
        requestId: "wfr:completed",
        output: "cached",
        resultArtifact: null,
        error: null,
        usage: null,
        claimedBy: null,
        claimedAt: null,
        createdAt: 3,
        startedAt: 3,
        updatedAt: 3,
        terminalAt: 3,
      },
      "dead",
    );
    let dispatches = 0;
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "test-workflow-restart",
      pollMs: 5,
      loadSnapshot: async () => source,
      compileSource: compileTestWorkflow,
      dispatchAgentRequest: async () => {
        dispatches += 1;
        return { state: "resolved", output: "duplicate", detail: null, usage: null };
      },
    });
    try {
      await engine.start();
      await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "succeeded");
      expect(workflowStoreValue(store.getRun("run-1"))?.result).toBe("cached");
      expect(dispatches).toBe(0);
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("continues the runs of an ended process at once", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-ended-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const raw = new CapturingRawBus();
    const bus = createLilacBus(raw);
    createApprovedRun(store);
    const engine = (
      subscriptionId: string,
      dispatchAgentRequest: ConstructorParameters<typeof WorkflowEngine>[0]["dispatchAgentRequest"],
    ) =>
      new WorkflowEngine({
        bus,
        store,
        blobStore,
        dataDir: dirname(dbPath),
        subscriptionId,
        pollMs: 5,
        loadSnapshot: async () => agentWorkflowSource(),
        compileSource: compileTestWorkflow,
        dispatchAgentRequest,
      });
    const dispatched = Promise.withResolvers<void>();
    const first = engine("ended-engine", async ({ signal }) => {
      dispatched.resolve();
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      // test-wait-justification: the agent is still ending when the engine stops its active runs
      await Bun.sleep(50);
      return { state: "cancelled", output: "", detail: "stopped", usage: null };
    });
    const next = engine("next-engine", async () => ({
      state: "resolved",
      output: "continued",
      detail: null,
      usage: null,
    }));
    try {
      await first.start();
      await dispatched.promise;
      await first.stop();
      expect(workflowStoreValue(store.getRun("run-1"))?.state).toBe("running");
      expect(raw.messages.filter(({ type }) => type === "cmd.request.message")).toEqual([]);
      store.releaseClaimsOfEndedProcess();
      await next.start();
      await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "succeeded");
      expect(workflowStoreValue(store.getRun("run-1"))?.result).toBe("continued");
    } finally {
      await first.stop();
      await next.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });

  it("fails operations that exceed configured output limits", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-limits-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const bus = createLilacBus(new CapturingRawBus());
    createApprovedRun(store);
    createApprovedRun(store, "run-failure");
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "test-workflow-limits",
      pollMs: 5,
      loadSnapshot: async () => agentWorkflowSource(),
      compileSource: compileTestWorkflow,
      dispatchAgentRequest: async ({ run }) =>
        run.runId === "run-failure"
          ? {
              state: "failed",
              output: "Error: provider failed",
              detail: "provider failed",
              usage: null,
            }
          : {
              state: "resolved",
              output: "x".repeat(10001),
              detail: null,
              usage: null,
            },
    });
    try {
      await engine.start();
      await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "failed");
      await waitFor(() => workflowStoreValue(store.getRun("run-failure"))?.state === "failed");
      expect(workflowStoreValue(store.getRun("run-1"))?.terminalDetail).toContain(
        "output exceeds 10000 bytes",
      );
      expect(workflowStoreValue(store.listOperations("run-1"))[0]).toMatchObject({
        state: "failed",
      });
      expect(workflowStoreValue(store.listOperations("run-failure"))[0]).toMatchObject({
        state: "failed",
        error: "provider failed",
        output: "Error: provider failed",
      });
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("persists large operation output and terminal results as bounded durable artifacts", async () => {
    const root = join(tmpdir(), `workflow-engine-artifacts-${crypto.randomUUID()}`);
    const dbPath = `${root}.sqlite`;
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const bus = createLilacBus(new CapturingRawBus());
    const largeOutput = "x".repeat(70000);
    await fs.mkdir(root);
    createApprovedRun(store, "run-artifact", {}, { operation: 100000, result: 100000 });
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: root,
      subscriptionId: "test-workflow-artifacts",
      pollMs: 5,
      loadSnapshot: async () => agentWorkflowSource("large"),
      compileSource: compileTestWorkflow,
      dispatchAgentRequest: async () => ({
        state: "resolved",
        output: largeOutput,
        detail: null,
        usage: null,
      }),
    });
    try {
      await engine.start();
      await waitFor(() => workflowStoreValue(store.getRun("run-artifact"))?.state === "succeeded");
      const operation = workflowStoreValue(store.listOperations("run-artifact"))[0];
      const run = workflowStoreValue(store.getRun("run-artifact"));
      expect(operation).toMatchObject({
        output: null,
        resultArtifact: { artifactId: expect.any(String), blobRef: expect.any(Object) },
      });
      expect(run).toMatchObject({
        result: null,
        resultArtifact: { artifactId: expect.any(String), blobRef: expect.any(Object) },
      });
      await engine.stop();
      store.close();
      const reopened = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
      const persistedOperation = workflowStoreValue(reopened.listOperations("run-artifact"))[0]!;
      const persistedRun = workflowStoreValue(reopened.getRun("run-artifact"))!;
      const operationArtifact = await readWorkflowValueArtifact({
        blobStore,
        reference: persistedOperation.resultArtifact!,
        maxBytes: 100000,
      });
      expect(operationArtifact.status).toBe("ok");
      if (operationArtifact.status === "ok") expect(operationArtifact.value).toBe(largeOutput);
      const runArtifact = await readWorkflowValueArtifact({
        blobStore,
        reference: persistedRun.resultArtifact!,
        maxBytes: 100000,
      });
      expect(runArtifact.status).toBe("ok");
      if (runArtifact.status === "ok") expect(runArtifact.value).toBe(largeOutput);
      reopened.close();
    } finally {
      await engine.stop();
      await bus.close();
      rmSync(root, { recursive: true, force: true });
      rmSync(dbPath, { force: true });
    }
  });
  it("sends no cancel for a run that resumed while an earlier one was sent", async () => {
    const intents = ["first", "second", "third"].map((name) => ({
      requestId: name,
      sessionId: "session",
      deliveryId: name,
      dispatchEpoch: null,
    }));
    const outbox = new Set(intents.map(({ deliveryId }) => deliveryId));
    const sent: (string | undefined)[] = [];
    const failures = await sendPendingCancellations(
      {
        pendingCancellations: () => intents,
        hasPendingCancellation: (id) => outbox.has(id),
        completeCancellation: (id) => void outbox.delete(id),
      },
      {
        ...createLilacBus(new CapturingRawBus()),
        publish: async (type, _data, options) => {
          sent.push(options?.headers?.["request_id"]);
          outbox.delete("second");
          return Result.err(
            new EventPublishTransportFailed({
              cause: new Error("Connection is closed."),
              eventType: type,
              topic: "cmd.request",
              message: "Event publish failed",
            }),
          );
        },
      },
    );
    expect(sent).toEqual(["first", "third"]);
    expect([...outbox]).toEqual(["first", "third"]);
    expect(failures).toHaveLength(2);
  });
  it("sends one cancel for each agent that a cancelled run still has", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-cancel-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const bus = createLilacBus(new CapturingRawBus());
    createApprovedRun(store);
    const prompts: { requestId: string; epoch: string }[] = [];
    const cancels: { requestId: string | undefined; deliveryId: string }[] = [];
    const publish: LilacBus["publish"] = async (type, data, options) => {
      if (type !== lilacEventTypes.CmdRequestMessage) return await bus.publish(type, data, options);
      const message = z.object({ queue: z.string(), requestDeliveryId: z.string() }).parse(data);
      const requestId = options?.headers?.["request_id"];
      if (message.queue === "prompt") {
        const epoch = options?.headers?.["workflow_dispatch_epoch"];
        prompts.push({ requestId: requestId ?? "", epoch: epoch ?? "" });
        return await bus.publish(type, data, options);
      }
      cancels.push({ requestId, deliveryId: message.requestDeliveryId });
      if (cancels.length > 1) return await bus.publish(type, data, options);
      return Result.err(
        new EventPublishTransportFailed({
          cause: new Error("Connection is closed."),
          eventType: type,
          topic: "cmd.request",
          message: "Event publish failed",
        }),
      );
    };
    const engine = new WorkflowEngine({
      bus: { ...bus, publish },
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "one-cancel",
      pollMs: 5,
      loadSnapshot: async () =>
        workflowSource(
          "agent",
          `await agent("first", { profile: "explore" });
           return await agent("second", { profile: "explore" });`,
        ),
      compileSource: compileTestWorkflow,
    });
    try {
      await engine.start();
      await waitFor(() => prompts.length === 1);
      const finished = prompts[0]!;
      const request = { requestId: finished.requestId, dispatchEpoch: finished.epoch };
      const operationId = workflowStoreValue(store.listOperations("run-1"))[0]!.operationId;
      const ownerId = "runner";
      expect(store.claimWorkflowRequest({ ...request, ownerId, now: Date.now() })).toBe(true);
      expect(
        store.recordWorkflowRequestTerminal({
          ...request,
          runId: "run-1",
          operationId,
          ownerId,
          state: "resolved",
          output: "done",
          now: Date.now(),
        }),
      ).toBe(true);
      await waitFor(() => prompts.length === 2);

      store.cancelRunAndChildren({ runId: "run-1", now: Date.now(), detail: "test cancel" });
      await waitFor(() => cancels.length > 1 && store.pendingCancellations().length === 0);
      await engine.stop();
      expect(cancels[0]?.requestId).toBe(prompts[1]?.requestId);
      expect(cancels).toEqual([cancels[0]!, cancels[0]!]);
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("sends the same request again after a restart, and a new one after a pause", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-resend-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const raw = new CapturingRawBus();
    const bus = createLilacBus(raw);
    createApprovedRun(store);
    const start = async (): Promise<WorkflowEngine> => {
      const engine = new WorkflowEngine({
        bus,
        store,
        blobStore,
        dataDir: dirname(dbPath),
        subscriptionId: "resend",
        pollMs: 5,
        loadSnapshot: async () => agentWorkflowSource(),
        compileSource: compileTestWorkflow,
      });
      await engine.start();
      return engine;
    };
    const prompts = () =>
      raw.messages.flatMap(({ type, data, headers }) => {
        const message = data as { queue?: string; requestDeliveryId: string };
        if (type !== lilacEventTypes.CmdRequestMessage || message.queue !== "prompt") return [];
        const epoch = headers?.["workflow_dispatch_epoch"];
        return [{ deliveryId: message.requestDeliveryId, epoch, request: headers?.["request_id"] }];
      });
    const cancelled = () =>
      raw.messages.flatMap(({ type, data, headers }) =>
        type === lilacEventTypes.CmdRequestMessage &&
        (data as { queue?: string }).queue === "interrupt"
          ? [headers?.["request_id"]]
          : [],
      );
    const pause = () =>
      store.pauseRunAndChildren({ runId: "run-1", now: Date.now(), detail: "test pause" });
    const resume = () =>
      store.transitionRun({ runId: "run-1", from: "paused", to: "queued", now: Date.now() });
    let engine = await start();
    try {
      await waitFor(() => prompts().length === 1);
      await engine.stop();
      store.releaseClaimsOfEndedProcess();
      engine = await start();
      await waitFor(() => prompts().length === 2);
      expect(prompts()[1]).toEqual(prompts()[0]!);

      await engine.stop();
      pause();
      expect(store.pendingCancellations()).toHaveLength(1);
      resume();
      expect(store.pendingCancellations()).toEqual([]);
      engine = await start();
      await waitFor(() => prompts().length === 3);
      expect(cancelled()).toEqual([]);

      pause();
      await waitFor(() => store.pendingCancellations().length === 0);
      expect(cancelled()).toEqual([prompts()[0]?.request]);
      resume();
      await waitFor(() => prompts().length === 4);
      // Each pause can have cancelled the request that no runner had yet.
      const [first, , second, third] = prompts();
      expect(new Set([first?.request, second?.request, third?.request]).size).toBe(1);
      expect(new Set([first?.epoch, second?.epoch, third?.epoch]).size).toBe(3);
      expect(new Set([first?.deliveryId, second?.deliveryId, third?.deliveryId]).size).toBe(3);
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("durably pauses, requeues active operations, resumes, and cascades cancellation", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-controls-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const raw = new CapturingRawBus();
    const bus = createLilacBus(raw);
    createApprovedRun(store);
    let launches = 0;
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "test-workflow-controls",
      pollMs: 5,
      loadSnapshot: async () => agentWorkflowSource(),
      compileSource: compileTestWorkflow,
      dispatchAgentRequest: async ({ run, signal }) => {
        launches += 1;
        if (run.runId === "run-cancel") {
          return await new Promise((resolve) => {
            signal.addEventListener(
              "abort",
              () => resolve({ state: "cancelled", output: "", detail: "cancelled", usage: null }),
              { once: true },
            );
          });
        }
        if (launches > 1) {
          return { state: "resolved", output: "resumed", detail: null, usage: null };
        }
        return await new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => resolve({ state: "cancelled", output: "", detail: "paused", usage: null }),
            { once: true },
          );
        });
      },
    });
    try {
      await engine.start();
      await waitFor(
        () =>
          workflowStoreValue(store.listOperations("run-1", { state: "dispatched" })).length === 1,
      );
      expect(
        store.pauseRunAndChildren({ runId: "run-1", now: 10, detail: "test pause" })?.state,
      ).toBe("paused");
      await waitFor(
        () =>
          workflowStoreValue(store.listOperations("run-1", { state: "dispatched" })).length === 1,
      );
      expect(workflowStoreValue(store.listOperations("run-1"))[0]?.attempt).toBe(0);
      expect(store.transitionRun({ runId: "run-1", from: "paused", to: "queued", now: 11 })).toBe(
        true,
      );
      await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "succeeded");
      expect(workflowStoreValue(store.getRun("run-1"))?.result).toBe("resumed");
      expect(launches).toBe(2);
      createApprovedRun(store, "run-cancel");
      await waitFor(
        () =>
          workflowStoreValue(store.listOperations("run-cancel", { state: "dispatched" })).length ===
          1,
      );
      expect(
        store.cancelRunAndChildren({
          runId: "run-cancel",
          now: 12,
          detail: "test cancellation",
        })?.state,
      ).toBe("cancelled");
      await waitFor(
        () =>
          workflowStoreValue(store.listOperations("run-cancel", { state: "cancelled" })).length ===
          1,
      );
      await waitFor(() =>
        raw.messages.some(
          (message) =>
            message.type === "cmd.request.message" &&
            typeof message.data === "object" &&
            message.data !== null &&
            "queue" in message.data &&
            message.data.queue === "interrupt",
        ),
      );
      expect(
        raw.messages.some(
          (message) =>
            message.type === "cmd.request.message" &&
            typeof message.data === "object" &&
            message.data !== null &&
            "queue" in message.data &&
            message.data.queue === "interrupt",
        ),
      ).toBe(true);
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("waits for Redis at each step of a run and then continues", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-outage-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const raw = new OutageRawBus();
    const bus = createLilacBus(raw);
    const operationIdleTimeoutMs = 1_234;
    const schedule = globalThis.setTimeout;
    const idleTimers: Array<() => void> = [];
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(
      Object.assign((callback: () => void, delay?: number) => {
        if (delay !== operationIdleTimeoutMs) return schedule(callback, delay);
        idleTimers.push(callback);
        return schedule(() => undefined, delay);
      }, schedule),
    );
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "outage",
      pollMs: 5,
      unavailableRetryMs: 5,
      loadSnapshot: async () => agentWorkflowSource(),
      compileSource: compileTestWorkflow,
      // Redis goes away again after the engine has claimed the publication of the prompt.
      beforePromptPublication: async () => raw.goAway(),
    });
    const failed = (type: string) => raw.failedPublications.filter((name) => name === type).length;
    const duringOutage = async (reached: () => boolean): Promise<void> => {
      await waitFor(reached);
      expect(workflowStoreValue(store.getRun("run-1"))?.state).toBe("running");
      raw.comeBack();
    };
    try {
      await engine.start();
      raw.goAway();
      createApprovedRun(
        store,
        "run-1",
        {},
        undefined,
        { kind: "detached" },
        false,
        process.cwd(),
        false,
        operationIdleTimeoutMs,
      );
      await duringOutage(() => failed(lilacEventTypes.EvtWorkflowOperationChanged) > 1);

      await waitFor(() => failed(lilacEventTypes.CmdRequestMessage) > 0);
      idleTimers.at(-1)!();
      const failedPrompts = failed(lilacEventTypes.CmdRequestMessage);
      await duringOutage(() => failed(lilacEventTypes.CmdRequestMessage) > failedPrompts + 1);
      await waitFor(() =>
        raw.messages.some(({ type }) => type === lilacEventTypes.CmdRequestMessage),
      );
      const operation = workflowStoreValue(store.listOperations("run-1"))[0]!;
      const requestId = operation.requestId!;
      const dispatchEpoch = store.getActiveWorkflowRequestDispatchEpoch(requestId)!;
      const runner = { requestId, dispatchEpoch, ownerId: "runner" };
      expect(store.claimWorkflowRequest({ ...runner, now: Date.now() })).toBe(true);

      raw.goAway();
      const failedSubscriptions = raw.failedOutputSubscriptions;
      await waitFor(() => raw.failedOutputSubscriptions > failedSubscriptions);
      idleTimers.at(-1)!();
      expect(
        store.recordWorkflowRequestTerminal({
          ...runner,
          runId: "run-1",
          operationId: operation.operationId,
          state: "resolved",
          output: "answer",
          now: Date.now(),
        }),
      ).toBe(true);
      const failedBefore = raw.failedPublications.length;
      await duringOutage(() => raw.failedPublications.length > failedBefore + 1);
      await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "succeeded");
      expect(workflowStoreValue(store.getRun("run-1"))?.result).toBe("answer");
      await waitFor(() =>
        raw.messages.some(({ type }) => type === lilacEventTypes.EvtWorkflowResultReady),
      );
      expect(raw.outputSubscriptions).toBeGreaterThan(1);
      const commands = raw.messages.filter(
        ({ type }) => type === lilacEventTypes.CmdRequestMessage,
      );
      expect(commands).toHaveLength(1);
    } finally {
      timers.mockRestore();
      raw.comeBack();
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("resumes a paused run and starts others while Redis is away", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-outage-pause-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const raw = new OutageRawBus();
    const bus = createLilacBus(raw);
    let loads = 0;
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "outage-pause",
      pollMs: 5,
      unavailableRetryMs: 5,
      loadSnapshot: async () => {
        if (++loads === 1) throw new Error("Synthetic load failure");
        return agentWorkflowSource();
      },
      compileSource: compileTestWorkflow,
    });
    const state = (runId: string) => workflowStoreValue(store.getRun(runId))?.state;
    try {
      await engine.start();
      raw.goAway();
      createApprovedRun(store, "run-broken");
      await waitFor(() => state("run-broken") === "failed");
      createApprovedRun(store, "run-paused");
      await waitFor(() => workflowStoreValue(store.listOperations("run-paused")).length === 1);
      store.pauseRunAndChildren({ runId: "run-paused", now: Date.now(), detail: "test pause" });
      expect(state("run-paused")).toBe("paused");
      store.transitionRun({ runId: "run-paused", from: "paused", to: "queued", now: Date.now() });
      await waitFor(() => state("run-paused") === "running");
      raw.comeBack();
      const finished = () =>
        raw.messages.some(
          ({ type, data }) =>
            type === lilacEventTypes.EvtWorkflowResultReady &&
            (data as { runId?: string }).runId === "run-broken",
        );
      await waitFor(finished);
    } finally {
      raw.comeBack();
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("awaits abort cancellation publication failure before request subscription cleanup", async () => {
    const dbPath = join(
      tmpdir(),
      `workflow-engine-abort-publication-${crypto.randomUUID()}.sqlite`,
    );
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const raw = new DeferredInterruptFailureRawBus();
    const bus = createLilacBus(raw);
    createApprovedRun(store);
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "test-workflow-abort-publication",
      pollMs: 5,
      loadSnapshot: async () => agentWorkflowSource(),
      compileSource: compileTestWorkflow,
    });
    try {
      await engine.start();
      await waitFor(() =>
        raw.messages.some(
          (message) =>
            message.type === lilacEventTypes.CmdRequestMessage &&
            typeof message.data === "object" &&
            message.data !== null &&
            "queue" in message.data &&
            message.data.queue === "prompt",
        ),
      );
      const lifecycleSubscription = raw.subscriptionOptions.find(
        ({ topic, options }) => topic === "evt.request" && options.mode === "tail",
      );
      expect(lifecycleSubscription?.options).toEqual({
        mode: "tail",
        offset: { type: "begin" },
        batch: { maxWaitMs: 100 },
      });
      expect(
        store.cancelRunAndChildren({ runId: "run-1", now: 10, detail: "test cancellation" })?.state,
      ).toBe("cancelled");
      await raw.interruptStarted.promise;
      expect(raw.requestSubscriptionStops).toBe(0);
      expect(raw.interruptDispatchEpoch).toBeUndefined();

      raw.releaseInterrupt.resolve();
      await waitFor(() => raw.requestSubscriptionStops === 1);
      expect(workflowStoreValue(store.getRun("run-1"))).toMatchObject({ state: "cancelled" });
      expect(workflowStoreValue(store.listOperations("run-1"))[0]).toMatchObject({
        state: "cancelled",
      });
    } finally {
      raw.releaseInterrupt.resolve();
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("cancels the exact idle request and waits for its fenced terminal receipt", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-idle-receipt-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    class IdleReceiptBus extends LiveCapturingRawBus {
      cancelledRequestId: string | null = null;
      stateBeforeReceipt: string | null = null;
      interruptAttempts = 0;
      readonly promptPublished = Promise.withResolvers<void>();
      readonly receiptRecordingStarted = Promise.withResolvers<void>();
      readonly releaseReceiptRecording = Promise.withResolvers<void>();
      override async publish<TData>(
        message: Omit<Message<TData>, "id" | "ts">,
        options: PublishOptions,
      ) {
        if (message.type === lilacEventTypes.CmdRequestMessage) {
          const data = z
            .object({
              queue: z.string().optional(),
              raw: z
                .object({
                  cancel: z.boolean().optional(),
                  workflow: z
                    .strictObject({
                      runId: z.string(),
                      operationId: z.string(),
                      dispatchEpoch: z.string(),
                    })
                    .optional(),
                })
                .optional(),
            })
            .parse(message.data);
          const requestId = message.headers?.request_id;
          const sessionId = message.headers?.session_id;
          if (data.queue === "prompt" && requestId && sessionId && data.raw?.workflow) {
            const authorized = store.authorizeWorkflowRequest({
              requestId,
              sessionId,
              platform: "unknown",
            });
            if (!authorized) throw new Error("Idle workflow request was not authorized");
            const claimed = store.claimWorkflowRequest({
              requestId,
              dispatchEpoch: data.raw.workflow.dispatchEpoch,
              ownerId: "idle-test-runner",
              now: Date.now(),
            });
            if (!claimed) throw new Error("Idle workflow request was not claimed");
            await super.publish(
              {
                topic: "evt.request",
                type: lilacEventTypes.EvtRequestLifecycleChanged,
                key: requestId,
                data: { state: "running" },
                headers: {
                  request_id: requestId,
                  session_id: sessionId,
                  request_client: "unknown",
                  workflow_dispatch_epoch: data.raw.workflow.dispatchEpoch,
                },
              },
              { topic: "evt.request", type: lilacEventTypes.EvtRequestLifecycleChanged },
            );
          }
          if (data.queue === "interrupt" && data.raw?.cancel === true && requestId) {
            this.interruptAttempts += 1;
            if (this.interruptAttempts === 1) throw new Error("transient cancel publish failure");
            this.cancelledRequestId = requestId;
            this.stateBeforeReceipt =
              workflowStoreValue(store.getOperationByRequestId(requestId))?.state ?? null;
            this.receiptRecordingStarted.resolve();
            await this.releaseReceiptRecording.promise;
            const operation = workflowStoreValue(store.getOperationByRequestId(requestId));
            if (!operation) throw new Error("Missing idle operation");
            const dispatch = store.getWorkflowRequestDispatchHandoff({
              requestId,
              now: Date.now(),
              staleAfterMs: 60000,
            });
            if (dispatch.status !== "live") throw new Error("Missing live idle dispatch");
            const recorded = store.recordWorkflowRequestTerminal({
              requestId,
              runId: operation.runId,
              operationId: operation.operationId,
              dispatchEpoch: dispatch.dispatchEpoch,
              ownerId: "idle-test-runner",
              state: "cancelled",
              detail: "idle process tree quiesced",
              now: Date.now(),
            });
            if (!recorded) throw new Error("Failed to record idle receipt");
            await super.publish(
              {
                topic: "evt.request",
                type: lilacEventTypes.EvtRequestLifecycleChanged,
                key: requestId,
                data: { state: "cancelled", detail: "idle process tree quiesced" },
                headers: {
                  request_id: requestId,
                  session_id: message.headers?.session_id ?? "",
                  request_client: "unknown",
                  workflow_dispatch_epoch: dispatch.dispatchEpoch,
                },
              },
              { topic: "evt.request", type: lilacEventTypes.EvtRequestLifecycleChanged },
            );
          }
        }
        const published = await super.publish(message, options);
        if (message.type === lilacEventTypes.CmdRequestMessage) this.promptPublished.resolve();
        return published;
      }
    }
    const raw = new IdleReceiptBus();
    const bus = createLilacBus(raw);
    const idleTimeoutMs = 1000;
    const schedule = globalThis.setTimeout;
    const idleTimers: Array<() => void> = [];
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(
      Object.assign((callback: () => void, delay?: number) => {
        if (delay === idleTimeoutMs) idleTimers.push(callback);
        return schedule(callback, delay);
      }, schedule),
    );
    createApprovedRun(
      store,
      "run-idle-receipt",
      {},
      { operation: 10000, result: 10000 },
      { kind: "detached" },
      false,
      process.cwd(),
      false,
      idleTimeoutMs,
    );
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "idle-receipt",
      pollMs: 5,
      receiptPollMs: 5,
      loadSnapshot: async () => agentWorkflowSource("wait forever"),
      compileSource: compileTestWorkflow,
    });
    try {
      await engine.start();
      await raw.promptPublished.promise;
      const expireIdleTimer = idleTimers.at(-1);
      if (!expireIdleTimer) throw new Error("The configured idle timeout was not armed");
      expireIdleTimer();
      await raw.receiptRecordingStarted.promise;
      const runningOperation = workflowStoreValue(store.listOperations("run-idle-receipt"))[0];
      expect(raw.cancelledRequestId).toBe(runningOperation?.requestId ?? null);
      expect(raw.interruptAttempts).toBe(2);
      expect(raw.stateBeforeReceipt).toBe("running");
      expect(runningOperation?.state).toBe("running");
      raw.releaseReceiptRecording.resolve();
      await waitFor(() => workflowStoreValue(store.getRun("run-idle-receipt"))?.state === "failed");
      const operation = workflowStoreValue(store.listOperations("run-idle-receipt"))[0];
      expect(raw.cancelledRequestId).toBe(operation?.requestId ?? null);
      expect(raw.interruptAttempts).toBe(2);
      expect(raw.stateBeforeReceipt).toBe("running");
      expect(operation).toMatchObject({
        state: "timed_out",
        error: "Agent operation idle timeout",
      });
      expect(
        workflowStoreValue(store.getWorkflowRequestTerminalReceipt(raw.cancelledRequestId!)),
      ).toMatchObject({
        state: "cancelled",
        detail: "idle process tree quiesced",
      });
    } finally {
      timers.mockRestore();
      raw.releaseReceiptRecording.resolve();
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("fails queued children one after another when no runner starts them, without manual reconciliation", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-unstarted-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const raw = new LiveCapturingRawBus();
    const bus = createLilacBus(raw);
    const idleTimeoutMs = 7654;
    const schedule = globalThis.setTimeout;
    const idleTimers: Array<() => void> = [];
    const quiescenceTimers: Array<() => void> = [];
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(
      Object.assign((callback: () => void, delay?: number) => {
        if (delay === idleTimeoutMs) idleTimers.push(callback);
        if (delay === 10_000) quiescenceTimers.push(callback);
        return schedule(callback, delay);
      }, schedule),
    );
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "unstarted-children",
      pollMs: 5,
      loadSnapshot: async () => agentWorkflowSource(),
      compileSource: compileTestWorkflow,
    });
    const requests = (queue: "prompt" | "interrupt") =>
      raw.messages
        .filter(
          (message) =>
            message.type === lilacEventTypes.CmdRequestMessage &&
            (message.data as { queue: string }).queue === queue,
        )
        .map((message) => message.headers?.request_id);
    const dispatchChild = async (runId: string): Promise<string> => {
      createApprovedRun(
        store,
        runId,
        {},
        { operation: 10000, result: 10000 },
        {
          kind: "live_parent",
          parentRequestId: "parent",
          parentSessionId: "channel-1",
          parentRequestClient: "discord",
          parentToolCallId: `tool-${runId}`,
          childRequestId: `child-${runId}`,
          childSessionId: "sub:channel-1:named:audit",
          profile: "explore",
          sessionName: "audit",
          depth: 1,
          reasoning: null,
          fallbackToSurface: false,
          fallbackProgressTarget: null,
          deferredDelivery: true,
        },
        false,
        process.cwd(),
        false,
        idleTimeoutMs,
      );
      const before = requests("prompt").length;
      await waitFor(() => requests("prompt").length > before);
      return requests("prompt").at(-1)!;
    };
    const claim = (requestId: string, now = Date.now()) =>
      store.claimWorkflowRequest({
        requestId,
        dispatchEpoch: raw.messages.findLast(
          (message) => message.headers?.request_id === requestId,
        )!.headers!.workflow_dispatch_epoch!,
        ownerId: "runner",
        now,
      });
    const expectUnstartedTimeout = async (runId: string, requestId: string) => {
      await waitFor(() => requests("interrupt").includes(requestId));
      quiescenceTimers.at(-1)!();
      await waitFor(() => workflowStoreValue(store.getRun(runId))?.state === "failed");
      expect(workflowStoreValue(store.listOperations(runId))[0]).toMatchObject({
        state: "timed_out",
        error: "Agent operation did not start within the idle timeout",
      });
      expect(claim(requestId)).toBe(false);
    };
    try {
      await engine.start();
      const first = await dispatchChild("run-first");
      const expireFirst = idleTimers.at(-1)!;
      const second = await dispatchChild("run-second");
      // Recovery claims a queued request once and does not refresh the claim.
      expect(claim(second, Date.now() - 60_000)).toBe(true);

      idleTimers.at(-1)!();
      expect(requests("interrupt")).toEqual([]);

      expireFirst();
      await expectUnstartedTimeout("run-first", first);

      idleTimers.at(-1)!();
      expect(requests("interrupt")).toEqual([first]);
      idleTimers.at(-1)!();
      await expectUnstartedTimeout("run-second", second);
      expect(store.countActiveRuns()).toBe(0);
    } finally {
      timers.mockRestore();
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("resolves sleep and reply-timeout host operations through the durable wait journal", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-waits-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const bus = createLilacBus(new CapturingRawBus());
    let now = 100;
    createApprovedRun(store, "run-sleep");
    createApprovedRun(store, "run-timeout", { timeout: true });
    const resolver = new WorkflowWaitResolver({
      bus,
      store,
      subscriptionId: "test-engine-waits",
      now: () => now,
      pollMs: 1000000,
    });
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "test-engine-waits",
      now: () => now,
      pollMs: 1000000,
      loadSnapshot: async () =>
        workflowSource(
          "args, waitForReply, sleep",
          `if (args.timeout === true) return await waitForReply({ timeoutMs: 10 });
          return await sleep(10);`,
        ),
      compileSource: compileTestWorkflow,
    });
    try {
      await resolver.start();
      await engine.start();
      await waitFor(
        () => workflowStoreValue(store.listOperations("run-sleep"))[0]?.state === "blocked",
      );
      await waitFor(
        () => workflowStoreValue(store.listOperations("run-timeout"))[0]?.state === "blocked",
      );
      now = 110;
      await resolver.reconcileTimers();
      const timeoutOperation = workflowStoreValue(store.listOperations("run-timeout"))[0];
      if (!timeoutOperation) throw new Error("Missing timeout operation");
      const barrier = store.prepareWaitExpiryBarrier({
        runId: "run-timeout",
        operationId: timeoutOperation.operationId,
        barrierId: "unused-existing-barrier",
        now,
        retryBefore: 0,
      });
      if (!barrier) throw new Error("Missing timeout barrier");
      store.markWaitExpiryBarrierProcessed(barrier.barrierId, "1-0", now);
      await resolver.reconcileTimers();
      await waitFor(() => workflowStoreValue(store.getRun("run-sleep"))?.state === "succeeded");
      await waitFor(() => workflowStoreValue(store.getRun("run-timeout"))?.state === "failed");
      expect(workflowStoreValue(store.listOperations("run-sleep"))[0]).toMatchObject({
        kind: "wait",
        state: "succeeded",
      });
      expect(workflowStoreValue(store.listOperations("run-timeout"))[0]).toMatchObject({
        kind: "wait",
        state: "timed_out",
      });
    } finally {
      await engine.stop();
      await resolver.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("replays a reply received while the engine is offline without duplicating the wait", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-reply-restart-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const bus = createLilacBus(new CapturingRawBus());
    createApprovedRun(store, "run-reply");
    let now = 10;
    const makeEngine = () =>
      new WorkflowEngine({
        bus,
        store,
        blobStore,
        dataDir: dirname(dbPath),
        subscriptionId: `test-reply-restart-${crypto.randomUUID()}`,
        pollMs: 5,
        now: () => now,
        loadSnapshot: async () =>
          workflowSource(
            "waitForReply",
            'return await waitForReply({ messageId: "anchor-1", timeoutMs: 1000 });',
          ),
        compileSource: compileTestWorkflow,
      });
    const resolver = new WorkflowWaitResolver({
      bus,
      store,
      subscriptionId: "test-reply-restart-resolver",
      now: () => 20,
      pollMs: 5,
    });
    let engine = makeEngine();
    try {
      await engine.start();
      await waitFor(
        () => workflowStoreValue(store.listOperations("run-reply"))[0]?.state === "blocked",
      );
      await engine.stop();
      expect(
        workflowStoreValue(
          store.getWait(
            "run-reply",
            workflowStoreValue(store.listOperations("run-reply"))[0]!.operationId,
          ),
        )?.state,
      ).toBe("pending");
      await resolver.start();
      await resolver.resolveAdapterEvent(
        {
          platform: "discord",
          channelId: "channel-1",
          messageId: "reply-1",
          userId: "user-1",
          text: "continue",
          ts: 20,
          raw: { discord: { replyToMessageId: "anchor-1" } },
        },
        "offline-cursor",
      );
      now = 60011;
      engine = makeEngine();
      await engine.start();
      await waitFor(() => workflowStoreValue(store.getRun("run-reply"))?.state === "succeeded");
      expect(workflowStoreValue(store.getRun("run-reply"))?.result).toMatchObject({
        text: "continue",
      });
      expect(workflowStoreValue(store.listOperations("run-reply"))).toHaveLength(1);
    } finally {
      await engine.stop();
      await resolver.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("rejects reply waits without an authenticated Discord origin user", async () => {
    const dbPath = join(
      tmpdir(),
      `workflow-engine-unauthenticated-reply-${crypto.randomUUID()}.sqlite`,
    );
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const bus = createLilacBus(new CapturingRawBus());
    createApprovedRun(
      store,
      "run-unauthenticated-reply",
      {},
      { operation: 10000, result: 10000 },
      { kind: "detached" },
      false,
      process.cwd(),
      false,
      2000,
      null,
    );
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "test-unauthenticated-reply",
      pollMs: 5,
      loadSnapshot: async () =>
        workflowSource("waitForReply", "return await waitForReply({ timeoutMs: 1000 });"),
      compileSource: compileTestWorkflow,
    });
    try {
      await engine.start();
      await waitFor(
        () => workflowStoreValue(store.getRun("run-unauthenticated-reply"))?.state === "failed",
      );
      expect(
        workflowStoreValue(store.getRun("run-unauthenticated-reply"))?.terminalDetail,
      ).toContain("authenticated originating Discord session and user");
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
});

it("renews ownership while sandbox source loading blocks the launch tick", async () => {
  const store = new DurableWorkflowStore(migratedWorkflowDb());
  const bus = createLilacBus(new LiveCapturingRawBus());
  createApprovedRun(store);
  const loading = Promise.withResolvers<void>();
  const source = Promise.withResolvers<string>();
  let now = 100;
  const engine = new WorkflowEngine({
    bus,
    store,
    blobStore,
    dataDir: tmpdir(),
    subscriptionId: "blocked-launch-heartbeat",
    now: () => now,
    runClaimHeartbeatMs: 5,
    pollMs: 1000000,
    loadSnapshot: () => {
      loading.resolve();
      return source.promise;
    },
    compileSource: compileTestWorkflow,
    dispatchAgentRequest: async () => ({
      state: "resolved",
      output: "done",
      detail: null,
      usage: null,
    }),
  });
  const started = engine.start();
  try {
    await loading.promise;
    now = 70_000;
    await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.claimedAt === now);
    expect(
      store.tryClaimRun({ runId: "run-1", claimerId: "other-worker", now, staleAfterMs: 60_000 }),
    ).toBeNull();
    source.resolve(agentWorkflowSource());
    await started;
    await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "succeeded");
  } finally {
    source.resolve(agentWorkflowSource());
    await started;
    await engine.stop();
    await bus.close();
    store.close();
  }
});

it("retains a receipt notification between a null read and the next poll wait", async () => {
  const store = new DurableWorkflowStore(migratedWorkflowDb());
  const raw = new CapturingRawBus();
  const bus = createLilacBus(raw);
  createApprovedRun(store);
  const read = store.getWorkflowRequestTerminalReceipt.bind(store);
  const subscribe = store.subscribeChanges.bind(store);
  let notify: (() => void) | null = null;
  let inject = false;
  let injected = false;
  const subscription = spyOn(store, "subscribeChanges").mockImplementation((listener) => {
    notify = listener;
    return subscribe(listener);
  });
  const intercept = spyOn(store, "getWorkflowRequestTerminalReceipt").mockImplementation(
    (requestId) => {
      const receipt = read(requestId);
      if (!inject) return receipt;
      inject = false;
      const policy = workflowStoreValue(store.getWorkflowRequestDispatchPolicy(requestId));
      if (!policy) throw new Error("Missing dispatch policy");
      expect(
        store.claimWorkflowRequest({
          requestId,
          dispatchEpoch: policy.dispatchEpoch,
          ownerId: "gap-runner",
          now: 10,
        }),
      ).toBe(true);
      queueMicrotask(() => {
        injected = store.recordWorkflowRequestTerminal({
          requestId,
          runId: policy.runId,
          operationId: policy.operationId,
          dispatchEpoch: policy.dispatchEpoch,
          ownerId: "gap-runner",
          state: "resolved",
          output: "gap result",
          now: 11,
        });
      });
      return receipt;
    },
  );
  const engine = new WorkflowEngine({
    bus,
    store,
    blobStore,
    dataDir: tmpdir(),
    subscriptionId: "receipt-gap",
    pollMs: 1000000,
    receiptPollMs: 1000000,
    loadSnapshot: async () => agentWorkflowSource(),
    compileSource: compileTestWorkflow,
  });
  try {
    await engine.start();
    await waitFor(() =>
      raw.messages.some((message) => message.type === lilacEventTypes.CmdRequestMessage),
    );
    if (!notify) throw new Error("Missing receipt subscription");
    inject = true;
    // An unrelated store change starts a poll. The terminal commits after its null read.
    (notify as () => void)();
    await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "succeeded");
    expect(injected).toBe(true);
    expect(workflowStoreValue(store.getRun("run-1"))?.result).toBe("gap result");
  } finally {
    intercept.mockRestore();
    subscription.mockRestore();
    await engine.stop();
    await bus.close();
    store.close();
  }
});

it("reports the agent total when the SQL budget guard rejects a call", async () => {
  const store = new DurableWorkflowStore(migratedWorkflowDb());
  const bus = createLilacBus(new CapturingRawBus());
  createApprovedRun(store);
  const engine = new WorkflowEngine({
    bus,
    store,
    blobStore,
    dataDir: tmpdir(),
    subscriptionId: "agent-total-message",
    loadSnapshot: async () =>
      workflowSource(
        "agent",
        'for (let i = 0; i < 5; i++) await agent("inspect", { profile: "explore" });',
      ),
    compileSource: compileTestWorkflow,
    dispatchAgentRequest: async () => ({
      state: "resolved",
      output: "done",
      detail: null,
      usage: null,
    }),
  });
  try {
    await engine.start();
    await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "failed");
    expect(workflowStoreValue(store.getRun("run-1"))?.terminalDetail).toContain(
      "Workflow agent total exceeds 4",
    );
    expect(store.aggregateUsage("run-1").agentCount).toBe(4);
  } finally {
    await engine.stop();
    await bus.close();
    store.close();
  }
});
