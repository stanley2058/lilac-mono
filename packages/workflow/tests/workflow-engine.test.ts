import { workflowStoreValue } from "./workflow-store-test-helpers";
import { describe, expect, it, spyOn } from "bun:test";
import { rmSync } from "node:fs";
import fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { Panic, Result } from "better-result";
import { z } from "zod";
import {
  createLilacBus,
  EventPublishTransportFailed,
  lilacEventTypes,
  outReqTopic,
  type DeliveryDisposition,
  type FetchOptions,
  type LilacBus,
  type Message,
  type PublishOptions,
  type SubscriptionOptions,
} from "@stanley2058/lilac-event-bus";
import {
  okResultForTest,
  startResultForTest,
  stopResultForTest,
  type TestRawMessageHandler,
  type TestRawSubscription,
} from "../../event-bus/tests/helpers/result-raw-bus";
import { DurableWorkflowStore } from "../src/durable-workflow-store";
import {
  applyWorkflowEventDeliveryPolicy,
  WorkflowEngine,
  WorkflowOutputDeliveryFailed,
  WorkflowWakeDeliveryFailed,
  workflowAgentRequestId,
} from "../src/workflow-engine";
import type { WorkflowRequestPolicy } from "../src/workflow-request-authority";
import { WORKFLOW_MANUAL_RECONCILIATION_DETAIL } from "../src/workflow-domain";
import { workflowConsumerId } from "../src/workflow-consumer-id";
import { migratedWorkflowDb } from "./helpers/migrated-workflow-db";
import {
  blobStore,
  HeartbeatTrackingWorkflowStore,
  CapturingRawBus,
  LiveCapturingRawBus,
  FailingWorkflowRunPublishRawBus,
  createApprovedRun,
  waitFor,
  workflowSource,
  compileTestWorkflow,
  agentWorkflowSource,
  firstOperationId,
} from "./workflow-engine-fixtures";

describe("WorkflowEngine", () => {
  it("creates boot-unique workflow consumer identities", () => {
    const first = workflowConsumerId("core:workflow");
    const second = workflowConsumerId("core:workflow");
    expect(first).toStartWith(`core:workflow:${process.pid}:`);
    expect(second).toStartWith(`core:workflow:${process.pid}:`);
    expect(first).not.toBe(second);
  });
  it("maps owned delivery failures to the required subscription dispositions", () => {
    const cases: readonly [
      WorkflowWakeDeliveryFailed | WorkflowOutputDeliveryFailed,
      DeliveryDisposition,
    ][] = [
      [new WorkflowWakeDeliveryFailed({ message: "wake failed" }), "park-pending"],
      [new WorkflowOutputDeliveryFailed({ message: "output failed" }), "park-pending"],
    ];
    for (const [error, disposition] of cases) {
      expect(applyWorkflowEventDeliveryPolicy(error)).toBe(disposition);
    }
  });

  it("adapts wake subscription start failure to the engine host contract", async () => {
    const dbPath = join(tmpdir(), `workflow-start-failure-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    class StartFailingRawBus extends CapturingRawBus {
      override async openTestSubscription(
        _topic: string,
        _options: SubscriptionOptions,
        _handler: TestRawMessageHandler,
      ): Promise<TestRawSubscription> {
        throw new Error("workflow subscription unavailable");
      }
    }
    const bus = createLilacBus(new StartFailingRawBus());
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "start-failure",
    });
    try {
      await expect(engine.start()).rejects.toThrow("Test subscription start failed");
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it.each(["compiler", "snapshot loader"])(
    "preserves %s Panic without terminalizing the claimed run",
    async (source) => {
      const dbPath = join(tmpdir(), `workflow-compiler-panic-${crypto.randomUUID()}.sqlite`);
      const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
      const raw = new CapturingRawBus();
      const bus = createLilacBus(raw);
      const panic = new Panic({ message: `workflow ${source} defect` });
      createApprovedRun(store);
      const engine = new WorkflowEngine({
        bus,
        store,
        blobStore,
        dataDir: dirname(dbPath),
        subscriptionId: "compiler-panic",
        loadSnapshot: async () => {
          if (source === "snapshot loader") throw panic;
          return agentWorkflowSource();
        },
        compileSource: () => {
          throw panic;
        },
      });
      try {
        await expect(engine.start()).rejects.toBe(panic);
        expect(workflowStoreValue(store.getRun("run-1"))).toMatchObject({
          state: "running",
          terminalAt: null,
          terminalDetail: null,
        });
        expect(
          raw.messages.some(
            (message) =>
              message.type === lilacEventTypes.EvtWorkflowRunChanged &&
              typeof message.data === "object" &&
              message.data !== null &&
              "state" in message.data &&
              message.data.state === "failed",
          ),
        ).toBe(false);
      } finally {
        await engine.stop();
        await bus.close();
        store.close();
        rmSync(dbPath, { force: true });
      }
    },
  );

  it("paces active run heartbeats independently of polling and event-triggered ticks", async () => {
    const dbPath = join(tmpdir(), `workflow-heartbeat-pacing-${crypto.randomUUID()}.sqlite`);
    const store = new HeartbeatTrackingWorkflowStore(migratedWorkflowDb(dbPath));
    const bus = createLilacBus(new LiveCapturingRawBus());
    let now = 100;
    createApprovedRun(store);
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "heartbeat-pacing",
      now: () => now,
      pollMs: 1000000,
      runClaimHeartbeatMs: 20000,
      loadSnapshot: async () => agentWorkflowSource("hold the run open"),
      compileSource: compileTestWorkflow,
      dispatchAgentRequest: async ({ signal }) =>
        await new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => resolve({ state: "cancelled", output: "", detail: "stopped", usage: null }),
            { once: true },
          );
        }),
    });
    const triggerTick = async (): Promise<void> => {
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
      expect(workflowStoreValue(store.getRun("run-1"))?.claimedAt).toBe(100);
      now = 20099;
      await triggerTick();
      await triggerTick();
      expect(store.runClaimRefreshes).toEqual([]);
      now = 20100;
      await triggerTick();
      await triggerTick();
      expect(store.runClaimRefreshes).toEqual([20100]);
      now = 40099;
      await triggerTick();
      expect(store.runClaimRefreshes).toEqual([20100]);
      now = 40100;
      await triggerTick();
      expect(store.runClaimRefreshes).toEqual([20100, 40100]);
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("awaits a wake-triggered tick failure before acknowledging the event", async () => {
    const dbPath = join(tmpdir(), `workflow-wake-tick-failure-${crypto.randomUUID()}.sqlite`);
    const store = new HeartbeatTrackingWorkflowStore(migratedWorkflowDb(dbPath));
    const bus = createLilacBus(new LiveCapturingRawBus());
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "wake-tick-failure",
      pollMs: 1000000,
    });
    try {
      await engine.start();
      const scan = store.observeNextQueuedScan(new Error("wake tick failed"));
      const published = await bus.publish(lilacEventTypes.EvtWorkflowProgressRequested, {
        runId: "missing-run",
        revisionId: "missing-revision",
        reason: "operation_changed",
        ts: 1,
      });
      expect(published.status).toBe("error");
      if (published.status === "error") {
        expect(published.error).toMatchObject({
          _tag: "EventPublishTransportFailed",
          cause: expect.objectContaining({ message: "wake tick failed" }),
        });
      }
      await scan;
    } finally {
      await expect(engine.stop()).rejects.toThrow(
        "Workflow engine stop failed while cancelling active work",
      );
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("contains timer tick failures and continues polling", async () => {
    const dbPath = join(tmpdir(), `workflow-timer-tick-failure-${crypto.randomUUID()}.sqlite`);
    const store = new HeartbeatTrackingWorkflowStore(migratedWorkflowDb(dbPath));
    const bus = createLilacBus(new CapturingRawBus());
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "timer-tick-failure",
      pollMs: 1,
    });
    try {
      await engine.start();
      await store.observeNextQueuedScan(new Error("timer tick failed"));
      await store.observeNextQueuedScan();
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("records a readable failure when an agent error is longer than the text limit", async () => {
    const dbPath = join(tmpdir(), `workflow-long-error-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const bus = createLilacBus(new CapturingRawBus());
    createApprovedRun(store);
    const longError = `provider rejected the request: ${"x".repeat(40_000)}`;
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "long-agent-error",
      pollMs: 5,
      loadSnapshot: async () => agentWorkflowSource(),
      compileSource: compileTestWorkflow,
      dispatchAgentRequest: async () => ({
        state: "failed",
        output: "",
        detail: longError,
        usage: null,
      }),
    });
    try {
      await engine.start();
      await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "failed");
      const cut = longError.slice(0, 16_384);
      expect(workflowStoreValue(store.getRun("run-1"))?.terminalDetail).toBe(cut);
      expect(workflowStoreValue(store.listOperations("run-1"))[0]).toMatchObject({
        state: "failed",
        error: cut,
      });
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("durably fails a run when its initial publication fails without leaking the run rejection", async () => {
    const dbPath = join(tmpdir(), `workflow-initial-publish-failure-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const raw = new FailingWorkflowRunPublishRawBus();
    const bus = createLilacBus(raw);
    createApprovedRun(store);
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "initial-publish-failure",
      pollMs: 1000000,
      loadSnapshot: async () => workflowSource("", 'return "unused";'),
      compileSource: compileTestWorkflow,
    });
    try {
      await engine.start();
      await raw.durableFailurePublishAttempted.promise;
      expect(workflowStoreValue(store.getRun("run-1"))?.terminalDetail).toBe(
        "Event publish failed",
      );
      expect(raw.runPublishFailures).toBe(2);
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("allows concurrent shared profile-native writers", async () => {
    const dbPath = join(tmpdir(), `workflow-mixed-authority-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const bus = createLilacBus(new CapturingRawBus());
    createApprovedRun(
      store,
      "run-1",
      {},
      { operation: 10000, result: 10000 },
      { kind: "detached" },
      true,
      process.cwd(),
      true,
    );
    let active = 0;
    let activeEditors = 0;
    let maxActive = 0;
    let maxEditors = 0;
    let releaseEditors: () => void = () => {};
    const editorsOverlapped = new Promise<void>((resolve) => {
      releaseEditors = resolve;
    });
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "mixed-operation-authority",
      pollMs: 5,
      loadSnapshot: async () =>
        workflowSource(
          "agent",
          `return await Promise.all([
            agent("edit-a", { profile: "general" }),
            agent("edit-b", { profile: "general" }),
            agent("read-a", { profile: "explore" }),
            agent("read-b", { profile: "explore" }),
          ]);`,
        ),
      compileSource: compileTestWorkflow,
      dispatchAgentRequest: async ({ policy }) => {
        active += 1;
        if (policy.profile !== "explore") activeEditors += 1;
        maxActive = Math.max(maxActive, active);
        maxEditors = Math.max(maxEditors, activeEditors);
        if (activeEditors === 2) releaseEditors();
        if (policy.profile !== "explore") {
          await Promise.race([
            editorsOverlapped,
            Bun.sleep(1000).then(() => {
              throw new Error("shared writers did not overlap");
            }),
          ]);
        } else {
          // test-wait-justification: keeps shared read operations active while writer overlap is measured
          await Bun.sleep(30);
        }
        if (policy.profile !== "explore") activeEditors -= 1;
        active -= 1;
        return { state: "resolved", output: policy.operationId, detail: null, usage: null };
      },
    });
    try {
      await engine.start();
      await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "succeeded");
      expect(
        workflowStoreValue(store.listOperations("run-1")).filter(
          (operation) => operation.kind === "agent",
        ),
      ).toHaveLength(4);
      expect(maxActive).toBeGreaterThan(1);
      expect(maxEditors).toBe(2);
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });

  it("uses the engine data directory while resolving cwd before dispatch", async () => {
    const root = await fs.mkdtemp(join(tmpdir(), "workflow-engine-data-dir-"));
    const workspace = join(root, "workspace");
    const requestedCwd = join(workspace, ".lilac-data", "work");
    const dataDir = join(root, "runtime-data");
    const dbPath = join(dataDir, "workflow.sqlite");
    await fs.mkdir(requestedCwd, { recursive: true });
    await fs.mkdir(dataDir);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const bus = createLilacBus(new CapturingRawBus());
    createApprovedRun(
      store,
      "run-1",
      {},
      { operation: 10000, result: 10000 },
      { kind: "detached" },
      true,
      workspace,
    );
    const dispatchedCwds: string[] = [];
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir,
      subscriptionId: "actual-data-dir-cwd",
      pollMs: 5,
      loadSnapshot: async () =>
        workflowSource(
          "agent",
          `return await agent("work in nested cwd", { profile: "general", cwd: ${JSON.stringify(requestedCwd)} });`,
        ),
      compileSource: compileTestWorkflow,
      dispatchAgentRequest: async (request) => {
        dispatchedCwds.push(request.agentCwd);
        return { state: "failed", output: "", detail: "test complete", usage: null };
      },
    });
    try {
      await engine.start();
      await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "failed");
      expect(dispatchedCwds).toEqual([requestedCwd]);
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it("passes agent() provider options to selection and keeps them in the dispatch policy", async () => {
    const store = new DurableWorkflowStore(migratedWorkflowDb());
    const bus = createLilacBus(new CapturingRawBus());
    createApprovedRun(store, "run-1", {}, { operation: 10000, result: 10000 });
    const selections: unknown[] = [];
    const policies: WorkflowRequestPolicy[] = [];
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: tmpdir(),
      subscriptionId: "agent-provider-options",
      pollMs: 5,
      loadSnapshot: async () =>
        workflowSource(
          "agent",
          `return await agent("work fast", { profile: "general", model: "fast", options: { speed: "fast" } });`,
        ),
      compileSource: compileTestWorkflow,
      validateAgentSelection: (selection) => {
        selections.push(selection);
        return {
          model: "anthropic/claude",
          reasoning: null,
          request: {
            spec: "anthropic/claude",
            provider: "anthropic",
            modelId: "claude",
            providerOptions: { anthropic: { speed: "fast" } },
            reasoningDisplay: "simple",
          },
        };
      },
      dispatchAgentRequest: async (request) => {
        policies.push(request.policy);
        return { state: "failed", output: "", detail: "test complete", usage: null };
      },
    });
    try {
      await engine.start();
      await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "failed");
      expect(selections).toContainEqual({
        profile: "general",
        model: "fast",
        options: { speed: "fast" },
      });
      expect(policies[0]).toMatchObject({
        model: "fast",
        options: { speed: "fast" },
        resolvedModelRequest: { providerOptions: { anthropic: { speed: "fast" } } },
      });
      const requestId = workflowStoreValue(store.listOperations("run-1")).find(
        (operation) => operation.kind === "agent",
      )?.requestId;
      expect(
        workflowStoreValue(store.getWorkflowRequestDispatchPolicy(requestId!))?.options,
      ).toEqual({ speed: "fast" });
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
    }
  });

  it("refreshes or clears only fallbacks while preserving the pinned head on stale redispatch", async () => {
    const scenarios = [
      {
        model: "changed-head-alias",
        currentFallbacks: [
          {
            alias: "current-fallback",
            spec: "provider/model-c",
            provider: "provider",
            modelId: "model-c",
            providerOptions: { provider: { route: "current" } },
            reasoning: "medium" as const,
            responseCommentary: true,
            anthropicPromptCache: true,
            reasoningDisplay: "none" as const,
          },
        ],
      },
      { model: "removed-head-alias", currentFallbacks: [] },
    ];
    for (const scenario of scenarios) {
      const dbPath = join(tmpdir(), `workflow-stale-policy-${crypto.randomUUID()}.sqlite`);
      const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
      const bus = createLilacBus(new CapturingRawBus());
      createApprovedRun(
        store,
        "run-1",
        {},
        { operation: 10000, result: 10000 },
        { kind: "detached" },
        true,
      );
      let now = 10;
      let firstDispatched = false;
      let staleFullValidations = 0;
      let staleFallbackResolutions = 0;
      const recoveredPolicies: WorkflowRequestPolicy[] = [];
      const source = workflowSource(
        "agent",
        `return await agent("durable request", { profile: "general", model: ${JSON.stringify(scenario.model)} });`,
      );
      const first = new WorkflowEngine({
        bus,
        store,
        blobStore,
        dataDir: dirname(dbPath),
        subscriptionId: `stale-policy-first-${scenario.model}`,
        pollMs: 5,
        now: () => now,
        loadSnapshot: async () => source,
        compileSource: compileTestWorkflow,
        validateAgentSelection: () => ({
          model: "provider/model-a",
          reasoning: "high",
          request: {
            alias: scenario.model,
            spec: "provider/model-a",
            provider: "provider",
            modelId: "model-a",
            reasoningDisplay: "detailed",
            providerOptions: { provider: { route: "pinned" } },
            reasoning: "high",
            responseCommentary: true,
            anthropicPromptCache: true,
            fallbacks: [
              {
                spec: "provider/model-old-fallback",
                provider: "provider",
                modelId: "model-old-fallback",
                reasoningDisplay: "detailed",
              },
            ],
          },
        }),
        dispatchAgentRequest: async (request) => {
          firstDispatched = true;
          return await new Promise((resolve) => {
            request.signal.addEventListener(
              "abort",
              () => resolve({ state: "cancelled", output: "", detail: "paused", usage: null }),
              { once: true },
            );
          });
        },
      });
      const replacement = new WorkflowEngine({
        bus,
        store,
        blobStore,
        dataDir: dirname(dbPath),
        subscriptionId: `stale-policy-replacement-${scenario.model}`,
        pollMs: 5,
        now: () => now,
        loadSnapshot: async () => source,
        compileSource: compileTestWorkflow,
        validateAgentSelection: () => {
          staleFullValidations += 1;
          throw new Error("stale dispatch must not validate the pinned head");
        },
        resolveAgentFallbacks: () => {
          staleFallbackResolutions += 1;
          return scenario.currentFallbacks;
        },
        dispatchAgentRequest: async (request) => {
          recoveredPolicies.push(request.policy);
          return { state: "failed", output: "", detail: "test complete", usage: null };
        },
      });
      try {
        await first.start();
        await waitFor(() => firstDispatched);
        const pinnedRun = workflowStoreValue(store.getRun("run-1"));
        const pinnedOperation = workflowStoreValue(store.listOperations("run-1")).find(
          (operation) => operation.kind === "agent",
        );
        if (!pinnedRun || !pinnedOperation) throw new Error("initial workflow dispatch is missing");
        const pinnedRequestId = pinnedOperation.requestId;
        if (!pinnedRequestId) throw new Error("initial workflow request ID is missing");
        expect(store.pauseRunAndChildren({ runId: "run-1", now: 11, detail: "pause" })?.state).toBe(
          "paused",
        );
        await first.stop();
        now = 40100;
        expect(store.transitionRun({ runId: "run-1", from: "paused", to: "queued", now })).toBe(
          true,
        );
        await replacement.start();
        await waitFor(() => recoveredPolicies.length > 0);
        expect(staleFullValidations).toBe(0);
        expect(staleFallbackResolutions).toBe(1);
        expect(recoveredPolicies[0]?.resolvedModelRequest).toEqual({
          alias: scenario.model,
          spec: "provider/model-a",
          provider: "provider",
          modelId: "model-a",
          providerOptions: { provider: { route: "pinned" } },
          reasoning: "high",
          responseCommentary: true,
          anthropicPromptCache: true,
          reasoningDisplay: "detailed",
          fallbacks: scenario.currentFallbacks,
        });
        const recoveredRun = workflowStoreValue(store.getRun("run-1"));
        const recoveredOperation = workflowStoreValue(
          store.getOperation("run-1", pinnedOperation.operationId),
        );
        expect(recoveredRun?.revisionId).toBe(pinnedRun.revisionId);
        expect(recoveredRun?.argsSha256).toBe(pinnedRun.argsSha256);
        expect(recoveredOperation?.operationId).toBe(pinnedOperation.operationId);
        expect(recoveredOperation?.inputSha256).toBe(pinnedOperation.inputSha256);
        expect(recoveredOperation?.requestId).toBe(pinnedRequestId);
      } finally {
        await replacement.stop();
        await first.stop();
        await bus.close();
        store.close();
        rmSync(dbPath, { force: true });
      }
    }
  });
  it("fails closed for every receiptless terminal request outcome", async () => {
    // Each state waits out the production receipt deadline against its own store, bus and engine.
    const failsClosed = async (terminalState: "resolved" | "failed" | "cancelled") => {
      const dbPath = join(
        tmpdir(),
        `workflow-engine-terminal-${terminalState}-${crypto.randomUUID()}.sqlite`,
      );
      const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
      const raw = new LiveCapturingRawBus();
      const bus = createLilacBus(raw);
      createApprovedRun(store);
      const source = agentWorkflowSource();
      const operationId = firstOperationId(source);
      const requestId = workflowAgentRequestId("run-1", operationId, 0);
      const responder = await startResultForTest(
        bus.subscribeTopic(
          "cmd.request",
          { mode: "fanout", subscriptionId: `receiptless-${terminalState}` },
          async (message) => {
            if (message.data.queue !== "prompt") return okResultForTest();
            const { headers } = message;
            await bus.publish(
              lilacEventTypes.EvtAgentOutputResponseText,
              { finalText: "result without a receipt" },
              { headers },
            );
            await bus.publish(
              lilacEventTypes.EvtRequestLifecycleChanged,
              { state: terminalState, ts: 11 },
              { headers },
            );
            return okResultForTest();
          },
          () => "commit",
        ),
      );
      const engine = new WorkflowEngine({
        bus,
        store,
        blobStore,
        dataDir: dirname(dbPath),
        subscriptionId: `terminal-${terminalState}`,
        pollMs: 5,
        loadSnapshot: async () => source,
        compileSource: compileTestWorkflow,
      });
      try {
        await engine.start();
        await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "paused");
        expect(workflowStoreValue(store.getRun("run-1"))?.terminalDetail).toBe(
          WORKFLOW_MANUAL_RECONCILIATION_DETAIL,
        );
        expect(workflowStoreValue(store.listOperations("run-1"))[0]).toMatchObject({
          state: "blocked",
          attempt: 0,
          requestId,
          error: WORKFLOW_MANUAL_RECONCILIATION_DETAIL,
        });
        expect(store.transitionRun({ runId: "run-1", from: "paused", to: "queued", now: 12 })).toBe(
          false,
        );
        expect(
          raw.messages.filter(
            (message) =>
              message.type === lilacEventTypes.CmdRequestMessage &&
              message.headers?.request_id === requestId &&
              typeof message.data === "object" &&
              message.data !== null &&
              "queue" in message.data &&
              message.data.queue === "prompt",
          ),
        ).toHaveLength(1);
      } finally {
        await engine.stop();
        await stopResultForTest(responder.stop());
        await bus.close();
        store.close();
        rmSync(dbPath, { force: true });
      }
    };
    await Promise.all((["resolved", "failed", "cancelled"] as const).map(failsClosed));
  });
  it("fails the output reconciliation fetch on a contract-invalid event without exposing its payload", async () => {
    const dbPath = join(
      tmpdir(),
      `workflow-engine-invalid-output-fetch-${crypto.randomUUID()}.sqlite`,
    );
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const raw = new CapturingRawBus();
    const bus = createLilacBus(raw);
    createApprovedRun(store);
    const source = agentWorkflowSource();
    const operationId = firstOperationId(source);
    const requestId = workflowAgentRequestId("run-1", operationId, 0);
    const topic = outReqTopic(requestId);
    raw.history.push({
      topic,
      id: "invalid-output-1",
      ts: 10,
      type: lilacEventTypes.EvtAgentOutputResponseText,
      key: requestId,
      headers: {
        request_id: requestId,
        session_id: `workflow:run-1:${operationId}`,
        request_client: "unknown",
        workflow_dispatch_epoch: "invalid-fetch-epoch",
      },
      data: { finalText: { secretUndecodedPayload: "must-not-escape" } },
    });
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "invalid-output-fetch",
      pollMs: 5,
      loadSnapshot: async () => source,
      compileSource: compileTestWorkflow,
      createDispatchEpoch: () => "invalid-fetch-epoch",
    });
    try {
      await engine.start();
      await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "failed");
      expect(workflowStoreValue(store.getRun("run-1"))?.terminalDetail).toContain(
        `Workflow reconciliation rejected an invalid ${topic} event`,
      );
      expect(workflowStoreValue(store.getRun("run-1"))?.terminalDetail).not.toContain(
        "secretUndecodedPayload",
      );
      expect(
        raw.messages.some((message) => message.type === lilacEventTypes.CmdRequestMessage),
      ).toBe(false);
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("reads the request lifecycle once for all agents, from the start of the engine on", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-lifecycle-tail-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const releaseFirst = Promise.withResolvers<void>();
    class SlowStartRawBus extends LiveCapturingRawBus {
      readonly fetchedTopics: string[] = [];
      readonly runningPrompts: unknown[] = [];
      override async fetch(topic: string, options: FetchOptions) {
        this.fetchedTopics.push(topic);
        return await super.fetch(topic, options);
      }
      override async publish<TData>(
        message: Omit<Message<TData>, "id" | "ts">,
        options: PublishOptions,
      ) {
        const { type, data } = message;
        const started =
          type === lilacEventTypes.EvtWorkflowOperationChanged &&
          z.object({ kind: z.literal("agent"), state: z.literal("running") }).safeParse(data)
            .success;
        if (started && this.runningPrompts.push(data) === 1) await releaseFirst.promise;
        return await super.publish(message, options);
      }
    }
    const raw = new SlowStartRawBus();
    const bus = createLilacBus(raw);
    const publishState = async (state: "running" | "resolved", headers: Record<string, string>) => {
      workflowStoreValue(
        await bus.publish(
          lilacEventTypes.EvtRequestLifecycleChanged,
          { state, ts: 1 },
          { headers },
        ),
      );
    };
    for (let id = 1; id <= 3; id++) {
      await publishState("resolved", {
        request_id: `older-${id}`,
        session_id: "older-session",
        request_client: "discord",
      });
    }
    createApprovedRun(store);
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "lifecycle-tail",
      pollMs: 5,
      loadSnapshot: async () =>
        workflowSource(
          "agent, parallel",
          `return await parallel([
            agent("one", { profile: "explore" }),
            agent("two", { profile: "explore" }),
          ]);`,
        ),
      compileSource: compileTestWorkflow,
    });
    const prompts = () =>
      raw.messages.filter((message) => message.type === lilacEventTypes.CmdRequestMessage);
    try {
      await engine.start();
      await waitFor(() => prompts().length === 2);
      for (const { headers } of prompts()) await publishState("running", headers ?? {});
      // The first agent still waits for its own event to go out.
      await waitFor(() => raw.runningPrompts.length === 2);
      const agents = workflowStoreValue(store.listOperations("run-1")).filter(
        ({ kind }) => kind === "agent",
      );
      expect(agents.map(({ state }) => state)).toEqual(["running", "running"]);
      expect(
        raw.subscriptionOptions
          .filter(({ topic }) => topic === "evt.request")
          .map(({ options }) => options),
      ).toEqual([
        { mode: "tail", offset: { type: "cursor", cursor: "3-0" }, batch: { maxWaitMs: 100 } },
      ]);
      expect(raw.fetchedTopics).not.toContain("evt.request");
    } finally {
      releaseFirst.resolve();
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("reports a broken request lifecycle as fatal and leaves its agents to the next start", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-lifecycle-end-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const lifecycle = Promise.withResolvers<void>();
    class BrokenLifecycleRawBus extends LiveCapturingRawBus {
      override async openTestSubscription(
        topic: string,
        options: SubscriptionOptions,
        handler: TestRawMessageHandler,
      ) {
        const subscription = await super.openTestSubscription(topic, options, handler);
        return topic === "evt.request"
          ? { ...subscription, done: lifecycle.promise }
          : subscription;
      }
    }
    const raw = new BrokenLifecycleRawBus();
    const bus = createLilacBus(raw);
    createApprovedRun(store);
    const reported = Promise.withResolvers<Error>();
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "lifecycle-end",
      pollMs: 5,
      loadSnapshot: async () => agentWorkflowSource(),
      compileSource: compileTestWorkflow,
      reportFatalError: reported.resolve,
    });
    try {
      await engine.start();
      await waitFor(() =>
        raw.messages.some((message) => message.type === lilacEventTypes.CmdRequestMessage),
      );
      lifecycle.reject(new Error("Redis is gone"));
      expect(await reported.promise).toMatchObject({ _tag: "EventDeliveryTransportFailed" });
      await engine.stop().catch(() => undefined);
      expect(workflowStoreValue(store.getRun("run-1"))?.state).toBe("running");
      expect(workflowStoreValue(store.listOperations("run-1"))[0]?.state).toBe("dispatched");
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("fails closed for every terminal lifecycle state that mismatches its exact receipt", async () => {
    const cases = [
      { lifecycleState: "resolved", receiptState: "failed" },
      { lifecycleState: "failed", receiptState: "resolved" },
      { lifecycleState: "cancelled", receiptState: "failed" },
    ] as const;
    for (const { lifecycleState, receiptState } of cases) {
      const dbPath = join(
        tmpdir(),
        `workflow-engine-mismatched-${lifecycleState}-${crypto.randomUUID()}.sqlite`,
      );
      const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
      const raw = new LiveCapturingRawBus();
      const bus = createLilacBus(raw);
      createApprovedRun(store);
      const responder = await startResultForTest(
        bus.subscribeTopic(
          "cmd.request",
          { mode: "fanout", subscriptionId: `mismatch-${lifecycleState}` },
          async (message) => {
            if (
              message.type === lilacEventTypes.CmdRequestMessage &&
              message.data.queue === "prompt"
            ) {
              const requestId = message.headers?.request_id;
              const sessionId = message.headers?.session_id;
              if (!requestId || !sessionId) throw new Error("Missing workflow request identity");
              const workflow = z
                .object({
                  workflow: z.strictObject({
                    runId: z.string(),
                    operationId: z.string(),
                    dispatchEpoch: z.string(),
                  }),
                })
                .parse(message.data.raw).workflow;
              expect(
                store.authorizeWorkflowRequest({
                  requestId,
                  sessionId,
                  platform: "unknown",
                })?.policy,
              ).toMatchObject(workflow);
              expect(
                store.claimWorkflowRequest({
                  requestId,
                  dispatchEpoch: workflow.dispatchEpoch,
                  ownerId: "mismatch-runner",
                  now: 10,
                }),
              ).toBe(true);
              expect(
                store.recordWorkflowRequestTerminal({
                  requestId,
                  runId: workflow.runId,
                  operationId: workflow.operationId,
                  dispatchEpoch: workflow.dispatchEpoch,
                  ownerId: "mismatch-runner",
                  state: receiptState,
                  detail: `receipt ${receiptState}`,
                  ...(receiptState === "resolved" ? { output: "receipt output" } : {}),
                  now: 11,
                }),
              ).toBe(true);
              await bus.publish(
                lilacEventTypes.EvtRequestLifecycleChanged,
                { state: lifecycleState, ts: 12 },
                { headers: message.headers },
              );
            }
            return okResultForTest();
          },
          () => "commit",
        ),
      );
      const engine = new WorkflowEngine({
        bus,
        store,
        blobStore,
        dataDir: dirname(dbPath),
        subscriptionId: `mismatched-${lifecycleState}`,
        pollMs: 5,
        receiptPollMs: 10000,
        now: () => 10,
        loadSnapshot: async () => agentWorkflowSource(),
        compileSource: compileTestWorkflow,
      });
      try {
        await engine.start();
        await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "paused");
        expect(workflowStoreValue(store.getRun("run-1"))?.terminalDetail).toBe(
          WORKFLOW_MANUAL_RECONCILIATION_DETAIL,
        );
        expect(workflowStoreValue(store.listOperations("run-1"))[0]).toMatchObject({
          state: "blocked",
          attempt: 0,
          requestId: expect.stringMatching(/^wfr:/u),
          error: WORKFLOW_MANUAL_RECONCILIATION_DETAIL,
        });
        expect(store.transitionRun({ runId: "run-1", from: "paused", to: "queued", now: 13 })).toBe(
          false,
        );
      } finally {
        await engine.stop();
        await stopResultForTest(responder.stop());
        await bus.close();
        store.close();
        rmSync(dbPath, { force: true });
      }
    }
  });
  it("does not auto-resume a blocked run marked for manual reconciliation", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-manual-block-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const bus = createLilacBus(new CapturingRawBus());
    createApprovedRun(store);
    expect(store.transitionRun({ runId: "run-1", from: "queued", to: "running", now: 3 })).toBe(
      true,
    );
    expect(
      store.transitionRun({
        runId: "run-1",
        from: "running",
        to: "blocked",
        now: 4,
        detail: WORKFLOW_MANUAL_RECONCILIATION_DETAIL,
      }),
    ).toBe(true);
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "manual-block",
      pollMs: 5,
    });
    try {
      await engine.start();
      // test-wait-justification: crosses several engine poll intervals to prove manual blocks are not reclaimed
      await Bun.sleep(25);
      expect(workflowStoreValue(store.getRun("run-1"))).toMatchObject({
        state: "blocked",
        terminalDetail: WORKFLOW_MANUAL_RECONCILIATION_DETAIL,
      });
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("waits while the publication of an agent request is pending, and keeps its dispatch", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-pending-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const bus = createLilacBus(new CapturingRawBus());
    createApprovedRun(store);
    const attempts: { deliveryId: string; epoch: string | undefined }[] = [];
    const publish: LilacBus["publish"] = async (type, data, options) => {
      if (type !== lilacEventTypes.CmdRequestMessage) return await bus.publish(type, data, options);
      const { requestDeliveryId } = z.object({ requestDeliveryId: z.string() }).parse(data);
      const epoch = options?.headers?.["workflow_dispatch_epoch"];
      attempts.push({ deliveryId: requestDeliveryId, epoch });
      if (attempts.length > 1) return await bus.publish(type, data, options);
      return Result.err(
        new EventPublishTransportFailed({
          cause: new Error("Another producer owns the claim"),
          eventType: type,
          topic: "cmd.request",
          message: "Durable cmd.request publication outcome is ambiguous",
          pending: true,
        }),
      );
    };
    const engine = new WorkflowEngine({
      bus: { ...bus, publish },
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "pending-publication",
      pollMs: 5,
      loadSnapshot: async () => agentWorkflowSource(),
      compileSource: compileTestWorkflow,
    });
    try {
      await engine.start();
      await waitFor(() => attempts.length === 2);
      expect(attempts[1]).toEqual(attempts[0]!);
      const operation = workflowStoreValue(store.listOperations("run-1"))[0];
      expect(operation).toMatchObject({ state: "dispatched", attempt: 0 });
      expect(store.getActiveWorkflowRequestDispatchEpoch(operation?.requestId ?? "")).toBe(
        attempts[0]?.epoch ?? null,
      );
      expect(workflowStoreValue(store.getRun("run-1"))?.state).toBe("running");
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("counts an agent as idle only after its request is sent", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-idle-pending-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const bus = createLilacBus(new CapturingRawBus());
    const idleTimeoutMs = 1_234;
    createApprovedRun(
      store,
      "run-1",
      {},
      { operation: 10_000, result: 10_000 },
      { kind: "detached" },
      false,
      process.cwd(),
      false,
      idleTimeoutMs,
    );
    const schedule = globalThis.setTimeout;
    const idleTimers: Array<() => void> = [];
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(
      Object.assign((callback: () => void, delay?: number) => {
        if (delay !== idleTimeoutMs) return schedule(callback, delay);
        idleTimers.push(callback);
        return schedule(() => undefined, delay);
      }, schedule),
    );
    let away = true;
    let attempts = 0;
    const queues: string[] = [];
    const publish: LilacBus["publish"] = async (type, data, options) => {
      if (type !== lilacEventTypes.CmdRequestMessage) return await bus.publish(type, data, options);
      if (!away) {
        queues.push(z.object({ queue: z.string() }).parse(data).queue);
        return await bus.publish(type, data, options);
      }
      attempts += 1;
      return Result.err(
        new EventPublishTransportFailed({
          cause: new Error("Another producer owns the claim"),
          eventType: type,
          topic: "cmd.request",
          message: "Durable cmd.request publication outcome is ambiguous",
          pending: true,
        }),
      );
    };
    const engine = new WorkflowEngine({
      bus: { ...bus, publish },
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "idle-pending-publication",
      pollMs: 5,
      unavailableRetryMs: 5,
      loadSnapshot: async () => agentWorkflowSource(),
      compileSource: compileTestWorkflow,
    });
    try {
      await engine.start();
      await waitFor(() => attempts > 0);
      idleTimers.at(-1)?.();
      const armed = idleTimers.length;
      away = false;
      await waitFor(() => idleTimers.length > armed);
      expect(queues).toEqual(["prompt"]);
      idleTimers.at(-1)?.();
      await waitFor(() => queues.length === 2);
      expect(queues).toEqual(["prompt", "interrupt"]);
    } finally {
      timers.mockRestore();
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("does not publish when a durable terminal receipt wins after history scan", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-terminal-race-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const raw = new CapturingRawBus();
    const bus = createLilacBus(raw);
    createApprovedRun(store);
    let receiptRecorded = false;
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "terminal-race",
      pollMs: 5,
      loadSnapshot: async () => agentWorkflowSource(),
      compileSource: compileTestWorkflow,
      beforePromptPublication: async ({
        requestId,
        runId,
        operationId,
        dispatchEpoch,
        runOwnerId,
      }) => {
        expect(
          store.claimWorkflowRequestPromptPublication({
            requestId,
            runId,
            operationId,
            runOwnerId,
            now: 19,
          }),
        ).toBe(true);
        expect(
          store.claimWorkflowRequest({
            requestId,
            dispatchEpoch,
            ownerId: "runner-race",
            now: 19,
          }),
        ).toBe(true);
        receiptRecorded = store.recordWorkflowRequestTerminal({
          requestId,
          runId,
          operationId,
          dispatchEpoch,
          ownerId: "runner-race",
          state: "resolved",
          output: "receipt result",
          usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
          now: 20,
        });
      },
    });
    try {
      await engine.start();
      await waitFor(
        () => receiptRecorded && workflowStoreValue(store.getRun("run-1"))?.state === "succeeded",
      );
      expect(workflowStoreValue(store.getRun("run-1"))?.result).toBe("receipt result");
      expect(workflowStoreValue(store.listOperations("run-1"))[0]).toMatchObject({
        state: "succeeded",
        output: "receipt result",
        usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
      });
      expect(
        raw.messages.some(
          (message) =>
            message.type === lilacEventTypes.CmdRequestMessage &&
            typeof message.data === "object" &&
            message.data !== null &&
            "queue" in message.data &&
            message.data.queue === "prompt",
        ),
      ).toBe(false);
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("fails as a value when prompt publication loses without a terminal receipt", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-missing-receipt-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const raw = new CapturingRawBus();
    const bus = createLilacBus(raw);
    createApprovedRun(store);
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "missing-terminal-receipt",
      pollMs: 5,
      loadSnapshot: async () => agentWorkflowSource(),
      compileSource: compileTestWorkflow,
      beforePromptPublication: async ({ requestId, runId, operationId, runOwnerId }) => {
        expect(
          store.claimWorkflowRequestPromptPublication({
            requestId,
            runId,
            operationId,
            runOwnerId,
            now: 19,
          }),
        ).toBe(true);
      },
    });
    try {
      await engine.start();
      await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "failed");
      expect(workflowStoreValue(store.getRun("run-1"))?.terminalDetail).toBe(
        "Workflow prompt publication was rejected without a terminal receipt",
      );
      expect(
        raw.messages.some(
          (message) =>
            message.type === lilacEventTypes.CmdRequestMessage &&
            typeof message.data === "object" &&
            message.data !== null &&
            "queue" in message.data &&
            message.data.queue === "prompt",
        ),
      ).toBe(false);
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
  it("adopts a post-publication receipt when the runner crashes before terminal streams", async () => {
    const dbPath = join(tmpdir(), `workflow-engine-live-receipt-${crypto.randomUUID()}.sqlite`);
    const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    const raw = new CapturingRawBus();
    const bus = createLilacBus(raw);
    createApprovedRun(
      store,
      "run-1",
      {},
      { operation: 10000, result: 10000 },
      {
        kind: "live_parent",
        parentRequestId: "parent-crash",
        parentSessionId: "parent-session",
        parentRequestClient: "discord",
        parentToolCallId: "parent-tool",
        childRequestId: "child-crash",
        childSessionId: "child-session",
        profile: "explore",
        sessionName: "crash-test",
        stableNamedContinuation: true,
        depth: 1,
        reasoning: null,
        fallbackToSurface: false,
        fallbackProgressTarget: null,
        deferredDelivery: true,
      },
    );
    const engine = new WorkflowEngine({
      bus,
      store,
      blobStore,
      dataDir: dirname(dbPath),
      subscriptionId: "live-terminal-receipt",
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
      const command = raw.messages.find(
        (message) => message.type === lilacEventTypes.CmdRequestMessage,
      );
      if (!command?.headers) throw new Error("Missing workflow prompt command");
      const commandData = z
        .object({
          raw: z.object({
            workflow: z.strictObject({
              runId: z.string(),
              operationId: z.string(),
              dispatchEpoch: z.string(),
            }),
          }),
        })
        .parse(command.data);
      const requestId = command.headers["request_id"];
      const sessionId = command.headers["session_id"];
      if (!requestId || !sessionId) throw new Error("Missing workflow command identity");
      const authorized = store.authorizeWorkflowRequest({
        requestId,
        sessionId,
        platform: "unknown",
      });
      if (!authorized) throw new Error("Workflow command was not authorized");
      expect(authorized.policy.stableNamedContinuation).toEqual({
        sessionId: "child-session",
        requestClient: "discord",
      });
      expect(
        store.claimWorkflowRequest({
          requestId,
          dispatchEpoch: commandData.raw.workflow.dispatchEpoch,
          ownerId: "crashing-runner",
          now: Date.now(),
        }),
      ).toBe(true);
      expect(
        store.recordWorkflowRequestTerminal({
          requestId,
          runId: authorized.policy.runId,
          operationId: authorized.policy.operationId,
          dispatchEpoch: commandData.raw.workflow.dispatchEpoch,
          ownerId: "crashing-runner",
          state: "resolved",
          output: "durable crash result",
          usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
          now: Date.now(),
        }),
      ).toBe(true);
      await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "succeeded");
      expect(workflowStoreValue(store.getRun("run-1"))?.result).toBe("durable crash result");
      expect(workflowStoreValue(store.listOperations("run-1"))[0]).toMatchObject({
        state: "succeeded",
        output: "durable crash result",
        usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
      });
      expect([
        ...workflowStoreValue(store.listPendingLiveParentCompletions("parent-crash", 100, true)),
      ]).toMatchObject([{ runId: "run-1", result: "durable crash result" }]);
      expect(store.markLiveParentCompletionDelivered("run-1", Date.now())).toBe(true);
      expect([
        ...workflowStoreValue(store.listPendingLiveParentCompletions("parent-crash", 100, true)),
      ]).toEqual([]);
    } finally {
      await engine.stop();
      await bus.close();
      store.close();
      rmSync(dbPath, { force: true });
    }
  });
});
