import { workflowStoreValue } from "./workflow-store-test-helpers";
import { describe, expect, it, spyOn } from "bun:test";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import {
  createLilacBus,
  lilacEventTypes,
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
import { canonicalJsonSha256 } from "../src/workflow-definition";
import { WORKFLOW_MANUAL_RECONCILIATION_DETAIL } from "../src/workflow-domain";
import { readWorkflowValueArtifact } from "../src/workflow-artifact-store";
import { openWorkflowHarness } from "./helpers/workflow-harness";
import { operation } from "./helpers/workflow-records";
import {
  blobStore,
  HandoffInterceptStore,
  HeartbeatTrackingWorkflowStore,
  CapturingRawBus,
  LiveCapturingRawBus,
  DeferredInterruptFailureRawBus,
  cancelledOnAbort,
  claimDispatch,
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
    await using harness = openWorkflowHarness();
    const { store } = harness;
    createApprovedRun(store, "run-1", {
      completionTarget: {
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
    });
    let firstNow = 10;
    let receiptCommitted = false;
    const first = harness.engine({
      subscriptionId: "replacement-receipt-first",
      now: () => firstNow,
      dispatchAgentRequest: async (request) => {
        const dispatch = claimDispatch(store, request, "runner-before-crash", firstNow);
        firstNow += 1;
        receiptCommitted = store.recordWorkflowRequestTerminal({
          ...dispatch,
          ownerId: "runner-before-crash",
          state: "resolved",
          output: "replacement receipt result",
          usage: { inputTokens: 7, outputTokens: 5, totalTokens: 12 },
          now: firstNow,
        });
        return cancelledOnAbort(request.signal, "engine crashed");
      },
    });
    let replacementDispatches = 0;
    const replacement = harness.engine({
      subscriptionId: "replacement-receipt-second",
      now: () => 100000,
      dispatchAgentRequest: async () => {
        replacementDispatches += 1;
        throw new Error("Replacement engine must adopt the receipt before dispatch");
      },
    });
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
  });
  for (const raceWindow of ["handoff", "authorization"] as const) {
    it(`adopts a receipt committed during the ${raceWindow} dispatch window`, async () => {
      await using harness = openWorkflowHarness({ Store: HandoffInterceptStore });
      const { store } = harness;
      createApprovedRun(store);
      let captured: ReturnType<typeof claimDispatch> | undefined;
      const first = harness.engine({
        subscriptionId: `${raceWindow}-receipt-first`,
        now: () => 10,
        dispatchAgentRequest: async (request) => {
          captured = claimDispatch(store, request, "handoff-runner", 10);
          return cancelledOnAbort(request.signal, "stopped");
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
      const replacement = harness.engine({
        subscriptionId: `${raceWindow}-receipt-second`,
        now: () => 70000,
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
    });
  }
  it.each([
    ["shows an adopted request as running when its live owner started it earlier", false],
    ["adopts a request that ends just before the engine listens for it", true],
  ])("%s", async (_name, endsEarly) => {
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
    await using harness = openWorkflowHarness({ raw });
    const { store, bus } = harness;
    createApprovedRun(store);
    const dispatched = Promise.withResolvers<
      ReturnType<typeof claimDispatch> & { sessionId: string }
    >();
    const first = harness.engine({
      subscriptionId: "live-adoption-first",
      now: () => 10,
      dispatchAgentRequest: async (request) => {
        dispatched.resolve({
          ...claimDispatch(store, request, "live-runner", 10),
          sessionId: request.sessionId,
        });
        return cancelledOnAbort(request.signal, "stopped");
      },
    });
    const replacement = harness.engine({
      subscriptionId: "live-adoption-second",
      now: () => 70_000,
    });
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
    expect(store.refreshWorkflowRequestClaim(request.requestId, "live-runner", 70_000)).toBe(true);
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
  });
  it("keeps the exact dispatch alive when its receipt commits immediately after pause", async () => {
    await using harness = openWorkflowHarness();
    const { store } = harness;
    createApprovedRun(store);
    let now = 10;
    let dispatches = 0;
    let captured: ReturnType<typeof claimDispatch> | undefined;
    const capturedByRun = new Map<string, ReturnType<typeof claimDispatch>>();
    const engine = harness.engine({
      subscriptionId: "pause-receipt",
      now: () => now,
      dispatchAgentRequest: async (request) => {
        dispatches += 1;
        captured = claimDispatch(store, request, "pause-runner", now);
        capturedByRun.set(request.run.runId, captured);
        return cancelledOnAbort(request.signal, "paused");
      },
    });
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
  });
  it("stops only the local sandbox after lease loss without interrupting successor requests", async () => {
    const raw = new CapturingRawBus();
    await using harness = openWorkflowHarness({ raw });
    const { store } = harness;
    let now = 3;
    createApprovedRun(store);
    const engine = harness.engine({
      subscriptionId: "lease-loss-local-only",
      now: () => now,
      dispatchAgentRequest: async ({ signal }) => cancelledOnAbort(signal, "lease lost"),
    });
    await engine.start();
    await waitFor(
      () => workflowStoreValue(store.listOperations("run-1", { state: "dispatched" })).length === 1,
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
  });
  it("journals deterministic operations and captures usage and output", async () => {
    const raw = new CapturingRawBus();
    await using harness = openWorkflowHarness({ raw });
    const { store } = harness;
    let dispatches = 0;
    createApprovedRun(store);
    createApprovedRun(store, "run-2");
    const engine = harness.engine({
      subscriptionId: "test-workflow-engine",
      loadSnapshot: async () =>
        workflowSource(
          "phase, agent",
          `return await phase("audit", async () => {
            const first = await agent("inspect", { profile: "explore", label: "Inspect" });
            return { first, cached: first };
          });`,
        ),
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
    expect(raw.messages.some((message) => message.type === "evt.workflow.result.ready")).toBe(true);
  });
  it.each([false, true])(
    "rechecks running leases after a fast restart, with live-owner refresh=%s",
    async (refreshOwner) => {
      await using harness = openWorkflowHarness({
        Store: HeartbeatTrackingWorkflowStore,
        raw: new LiveCapturingRawBus(),
      });
      const { store, bus } = harness;
      createApprovedRun(store);
      store.tryClaimRun({ runId: "run-1", claimerId: "previous-owner", now: 100 });
      let now = 200;
      let dispatches = 0;
      const engine = harness.engine({
        subscriptionId: "fast-restart",
        now: () => now,
        pollMs: 1000000,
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
    },
  );
  it("publishes the usage of a run at most once a second and once at its end", async () => {
    const raw = new CapturingRawBus();
    await using harness = openWorkflowHarness({ raw });
    const { store } = harness;
    createApprovedRun(store);
    let now = 100_000;
    let dispatches = 0;
    const engine = harness.engine({
      subscriptionId: "usage-workflow-engine",
      now: () => now,
      loadSnapshot: async () =>
        workflowSource(
          "pipeline, agent",
          `return (await pipeline([1, 2, 3, 4], async () =>
            agent("inspect", { profile: "explore" }))).length;`,
        ),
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
    await engine.start();
    await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "succeeded");
    const totals = raw.messages
      .filter((message) => message.type === "evt.workflow.usage.changed")
      .map((message) => (message.data as { usage: { totalTokens: number } }).usage.totalTokens);
    expect(totals).toEqual([2, 6, 8]);
  });

  it("announces the end of a run when the last publication of its usage fails", async () => {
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
    await using harness = openWorkflowHarness({ raw });
    const { store } = harness;
    createApprovedRun(store);
    const engine = harness.engine({
      subscriptionId: "usage-failure-workflow-engine",
      now: () => 100_000,
      loadSnapshot: async () =>
        workflowSource(
          "pipeline, agent",
          `return (await pipeline([1, 2], async () =>
            agent("inspect", { profile: "explore" }))).length;`,
        ),
      dispatchAgentRequest: async () => ({
        state: "resolved",
        output: "done",
        detail: null,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      }),
    });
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
    await using harness = openWorkflowHarness();
    const { store } = harness;
    createApprovedRun(store);
    const source = agentWorkflowSource();
    const claimed = store.tryClaimRun({ runId: "run-1", claimerId: "dead", now: 3 });
    expect(claimed?.state).toBe("running");
    store.createOperation(
      {
        ...operation("run-1", firstOperationId(source)),
        callSiteId: compileTestWorkflow(source).callSites[0]!.callSiteId,
        input: persistedAgentInput("inspect"),
        inputSha256: canonicalJsonSha256(persistedAgentInput("inspect")),
        state: "succeeded",
        requestId: "wfr:completed",
        output: "cached",
        createdAt: 3,
        startedAt: 3,
        updatedAt: 3,
        terminalAt: 3,
      },
      "dead",
    );
    let dispatches = 0;
    const engine = harness.engine({
      subscriptionId: "test-workflow-restart",
      loadSnapshot: async () => source,
      dispatchAgentRequest: async () => {
        dispatches += 1;
        return { state: "resolved", output: "duplicate", detail: null, usage: null };
      },
    });
    await engine.start();
    await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "succeeded");
    expect(workflowStoreValue(store.getRun("run-1"))?.result).toBe("cached");
    expect(dispatches).toBe(0);
  });
  it("continues the runs of an ended process at once", async () => {
    const raw = new CapturingRawBus();
    await using harness = openWorkflowHarness({ raw });
    const { store } = harness;
    createApprovedRun(store);
    const engine = (
      subscriptionId: string,
      dispatchAgentRequest: ConstructorParameters<typeof WorkflowEngine>[0]["dispatchAgentRequest"],
    ) => harness.engine({ subscriptionId, dispatchAgentRequest });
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
    await first.start();
    await dispatched.promise;
    await first.stop();
    expect(workflowStoreValue(store.getRun("run-1"))?.state).toBe("running");
    expect(raw.messages.filter(({ type }) => type === "cmd.request.message")).toEqual([]);
    store.releaseClaimsOfEndedProcess();
    await next.start();
    await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "succeeded");
    expect(workflowStoreValue(store.getRun("run-1"))?.result).toBe("continued");
  });

  it("fails operations that exceed configured output limits", async () => {
    await using harness = openWorkflowHarness();
    const { store } = harness;
    createApprovedRun(store);
    createApprovedRun(store, "run-failure");
    const engine = harness.engine({
      subscriptionId: "test-workflow-limits",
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
  });
  it("persists large operation output and terminal results as bounded durable artifacts", async () => {
    await using harness = openWorkflowHarness();
    const { store } = harness;
    const largeOutput = "x".repeat(70000);
    createApprovedRun(store, "run-artifact", { maxOutputBytes: 100000 });
    const engine = harness.engine({
      subscriptionId: "test-workflow-artifacts",
      loadSnapshot: async () => agentWorkflowSource("large"),
      dispatchAgentRequest: async () => ({
        state: "resolved",
        output: largeOutput,
        detail: null,
        usage: null,
      }),
    });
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
    const reopened = harness.reopenStore();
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
  });
  it("durably pauses, requeues active operations, resumes, and cascades cancellation", async () => {
    const raw = new CapturingRawBus();
    await using harness = openWorkflowHarness({ raw });
    const { store } = harness;
    createApprovedRun(store);
    let launches = 0;
    const engine = harness.engine({
      subscriptionId: "test-workflow-controls",
      dispatchAgentRequest: async ({ run, signal }) => {
        launches += 1;
        if (run.runId === "run-cancel") {
          return cancelledOnAbort(signal, "cancelled");
        }
        if (launches > 1) {
          return { state: "resolved", output: "resumed", detail: null, usage: null };
        }
        return cancelledOnAbort(signal, "paused");
      },
    });
    await engine.start();
    await waitFor(
      () => workflowStoreValue(store.listOperations("run-1", { state: "dispatched" })).length === 1,
    );
    expect(
      store.pauseRunAndChildren({ runId: "run-1", now: 10, detail: "test pause" })?.state,
    ).toBe("paused");
    await waitFor(
      () => workflowStoreValue(store.listOperations("run-1", { state: "dispatched" })).length === 1,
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
        workflowStoreValue(store.listOperations("run-cancel", { state: "cancelled" })).length === 1,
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
  });
  it("awaits abort cancellation publication failure before request subscription cleanup", async () => {
    const raw = new DeferredInterruptFailureRawBus();
    await using harness = openWorkflowHarness({ raw });
    const { store } = harness;
    createApprovedRun(store);
    const engine = harness.engine({ subscriptionId: "test-workflow-abort-publication" });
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
    }
  });
  it("cancels the exact idle request and waits for its fenced terminal receipt", async () => {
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
    await using harness = openWorkflowHarness({ raw });
    const { store } = harness;
    const idleTimeoutMs = 1000;
    const schedule = globalThis.setTimeout;
    const idleTimers: Array<() => void> = [];
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(
      Object.assign((callback: () => void, delay?: number) => {
        if (delay === idleTimeoutMs) idleTimers.push(callback);
        return schedule(callback, delay);
      }, schedule),
    );
    createApprovedRun(store, "run-idle-receipt", { operationIdleTimeoutMs: idleTimeoutMs });
    const engine = harness.engine({
      subscriptionId: "idle-receipt",
      receiptPollMs: 5,
      loadSnapshot: async () => agentWorkflowSource("wait forever"),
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
    }
  });
  it("resolves sleep and reply-timeout host operations through the durable wait journal", async () => {
    await using harness = openWorkflowHarness();
    const { store } = harness;
    let now = 100;
    createApprovedRun(store, "run-sleep");
    createApprovedRun(store, "run-timeout", { args: { timeout: true } });
    const resolver = harness.resolver({
      subscriptionId: "test-engine-waits",
      now: () => now,
      pollMs: 1000000,
    });
    const engine = harness.engine({
      subscriptionId: "test-engine-waits",
      now: () => now,
      pollMs: 1000000,
      loadSnapshot: async () =>
        workflowSource(
          "args, waitForReply, sleep",
          `if (args.timeout === true) return await waitForReply({ timeoutMs: 10 });
          return await sleep(10);`,
        ),
    });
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
  });
  it("replays a reply received while the engine is offline without duplicating the wait", async () => {
    await using harness = openWorkflowHarness();
    const { store } = harness;
    createApprovedRun(store, "run-reply");
    let now = 10;
    const makeEngine = () =>
      harness.engine({
        subscriptionId: `test-reply-restart-${crypto.randomUUID()}`,
        now: () => now,
        loadSnapshot: async () =>
          workflowSource(
            "waitForReply",
            'return await waitForReply({ messageId: "anchor-1", timeoutMs: 1000 });',
          ),
      });
    const resolver = harness.resolver({
      subscriptionId: "test-reply-restart-resolver",
      now: () => 20,
      pollMs: 5,
    });
    let engine = makeEngine();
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
  });
  it("rejects reply waits without an authenticated Discord origin user", async () => {
    await using harness = openWorkflowHarness();
    const { store } = harness;
    createApprovedRun(store, "run-unauthenticated-reply", { originUserId: null });
    const engine = harness.engine({
      subscriptionId: "test-unauthenticated-reply",
      loadSnapshot: async () =>
        workflowSource("waitForReply", "return await waitForReply({ timeoutMs: 1000 });"),
    });
    await engine.start();
    await waitFor(
      () => workflowStoreValue(store.getRun("run-unauthenticated-reply"))?.state === "failed",
    );
    expect(workflowStoreValue(store.getRun("run-unauthenticated-reply"))?.terminalDetail).toContain(
      "authenticated originating Discord session and user",
    );
  });
});

it("renews ownership while sandbox source loading blocks the launch tick", async () => {
  await using harness = openWorkflowHarness({ raw: new LiveCapturingRawBus() });
  const { store } = harness;
  createApprovedRun(store);
  const loading = Promise.withResolvers<void>();
  const source = Promise.withResolvers<string>();
  let now = 100;
  const engine = harness.engine({
    subscriptionId: "blocked-launch-heartbeat",
    now: () => now,
    runClaimHeartbeatMs: 5,
    pollMs: 1000000,
    loadSnapshot: () => {
      loading.resolve();
      return source.promise;
    },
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
  }
});

it("retains a receipt notification between a null read and the next poll wait", async () => {
  const raw = new CapturingRawBus();
  await using harness = openWorkflowHarness({ raw });
  const { store } = harness;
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
  const engine = harness.engine({
    subscriptionId: "receipt-gap",
    pollMs: 1000000,
    receiptPollMs: 1000000,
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
  }
});

it("reports the agent total when the SQL budget guard rejects a call", async () => {
  await using harness = openWorkflowHarness();
  const { store } = harness;
  createApprovedRun(store);
  const engine = harness.engine({
    subscriptionId: "agent-total-message",
    loadSnapshot: async () =>
      workflowSource(
        "agent",
        'for (let i = 0; i < 5; i++) await agent("inspect", { profile: "explore" });',
      ),
    dispatchAgentRequest: async () => ({
      state: "resolved",
      output: "done",
      detail: null,
      usage: null,
    }),
  });
  await engine.start();
  await waitFor(() => workflowStoreValue(store.getRun("run-1"))?.state === "failed");
  expect(workflowStoreValue(store.getRun("run-1"))?.terminalDetail).toContain(
    "Workflow agent total exceeds 4",
  );
  expect(store.aggregateUsage("run-1").agentCount).toBe(4);
});
