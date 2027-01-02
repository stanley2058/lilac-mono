import { Database } from "bun:sqlite";
import {
  createWorkflowTestBlobStore,
  workflowValueArtifactReferenceForTest,
} from "../../../../packages/workflow/tests/workflow-test-blob-store";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Result } from "better-result";
import { Logger } from "@stanley2058/simple-module-logger";
import path from "node:path";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { z } from "zod";
import {
  createLilacBus,
  lilacEventTypes,
  outReqTopic,
  type PublishOptions,
  type RawBus,
} from "@stanley2058/lilac-event-bus";
import {
  okResultForTest,
  startResultForTest,
} from "../../../../packages/event-bus/tests/helpers/result-raw-bus";
import type { TrustedSubagentDelegationRegistration } from "@stanley2058/lilac-workflow/subagent-delegation";
import { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import { WorkflowLiveParentBridge } from "@stanley2058/lilac-workflow/workflow-live-parent-bridge";
import { WorkflowSubagentDispatcher } from "@stanley2058/lilac-workflow/workflow-subagent-dispatcher";
import { WorkflowEngine } from "@stanley2058/lilac-workflow/workflow-engine";
import { readWorkflowSourceArtifact } from "@stanley2058/lilac-workflow/workflow-artifact-store";
import { createToolResultArtifactStore } from "@stanley2058/lilac-tool-results/core-artifact-store";
import { parseCoreConfigV3ToUniversal } from "@stanley2058/lilac-utils";
import { createOrchestrateTool } from "../../src/tools/orchestrate";
import { createInMemoryDeliveryBus } from "../../../../packages/event-bus/tests/helpers/in-memory-delivery-bus";
import {
  createRealCoreBusFixture,
  withBusDeadline,
} from "../../../../packages/request-delivery/tests/helpers/real-core-bus";
import { waitFor } from "../../../../packages/workflow/tests/helpers/workflow-wait";
import { migratedWorkflowDb } from "../../../../packages/workflow/tests/helpers/migrated-workflow-db";

const blobStore = await createWorkflowTestBlobStore();
const roots: string[] = [];
const AUTHENTICATED_PARENT = { platform: "discord", userId: "user-1" } as const;
function createObservedDeliveryBus(
  beforePublish?: (input: { type: string; headers: PublishOptions["headers"] }) => Promise<void>,
): RawBus & { activeSubscriptions(): number } {
  const raw = createInMemoryDeliveryBus();
  const active = new Set<object>();
  return {
    ...raw,
    publish: async (message, options) => {
      await beforePublish?.({ type: options.type, headers: options.headers });
      return await raw.publish(message, options);
    },
    subscribe: async (...args) => {
      const started = await raw.subscribe(...args);
      return started.map((subscription) => {
        active.add(subscription);
        return {
          done: subscription.done,
          stop: async () => {
            active.delete(subscription);
            return await subscription.stop();
          },
        };
      });
    },
    activeSubscriptions: () => active.size,
  };
}

afterEach(async () => {
  await Promise.all(roots.splice(0, roots.length).map((root) => rm(root, { recursive: true })));
});
async function setup(maxActiveRuns?: number, now?: () => number) {
  const root = await mkdtemp(path.join(tmpdir(), "lilac-subagent-workflow-"));
  roots.push(root);
  const workspaceRoot = path.join(root, "workspace");
  const projectRoot = path.join(root, "project");
  const dataDir = path.join(root, "data");
  const dbPath = path.join(root, "workflow.db");
  await Promise.all([
    mkdir(workspaceRoot, { recursive: true }),
    mkdir(projectRoot, { recursive: true }),
    mkdir(dataDir, { recursive: true }),
  ]);
  const store = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
  const dispatcher = await WorkflowSubagentDispatcher.create({
    store,
    blobStore,
    dataDir,
    pollMs: 1,
    now,
    getMaxActiveRuns: maxActiveRuns === undefined ? undefined : () => maxActiveRuns,
  });
  return { root, workspaceRoot, projectRoot, dataDir, dbPath, store, dispatcher };
}
it("times out an accepted subagent before agent dispatch", async () => {
  let now = 1000;
  const setupResult = await setup(undefined, () => now);
  const handle = await setupResult.dispatcher.delegate({
    ...registration(setupResult.projectRoot),
    mode: "sync",
    idleTimeoutMs: 1000,
  });
  now = 2001;
  await expect(handle.completion).resolves.toMatchObject({
    status: "timeout",
    detail: "Subagent idle timeout before agent dispatch",
  });
  expect(setupResult.store.getRun(handle.runId).unwrap()).toMatchObject({
    state: "cancelled",
    terminalDetail: "Subagent idle timeout before agent dispatch",
  });
});
function registration(
  projectRoot: string,
  parentRequestId = "parent:1",
  heartbeat = false,
): TrustedSubagentDelegationRegistration {
  return {
    mode: "deferred",
    profile: "explore",
    sessionName: "audit",
    stableNamedContinuation: true,
    task: "Audit the authentication flow",
    idleTimeoutMs: 2000,
    depth: 1,
    parentRequestId,
    parentSessionId: heartbeat ? "__heartbeat__" : "channel:1",
    parentToolCallId: "tool:delegate",
    childRequestId: "sub:child:1",
    childSessionId: "sub:channel:1:named:audit",
    projectRoot,
    fallbackSurface: heartbeat
      ? null
      : {
          ...AUTHENTICATED_PARENT,
          sessionId: "channel:1",
        },
  };
}
async function createRun(parentRequestId = "parent:1", heartbeat = false) {
  const setupResult = await setup();
  const handle = await setupResult.dispatcher.delegate(
    registration(setupResult.projectRoot, parentRequestId, heartbeat),
  );
  const run = setupResult.store.getRun(handle.runId).unwrap();
  if (!run) throw new Error("generated subagent run not found");
  return { ...setupResult, handle, run };
}
describe("workflow subagent convergence", () => {
  it.each(["listActiveLiveParentRuns", "listPendingLiveParentCompletions"] as const)(
    "does not retain a parent when %s fails during registration",
    async (operation) => {
      const { store } = await createRun("parent:read-failure");
      const raw = createObservedDeliveryBus();
      const bus = createLilacBus(raw);
      const bridge = new WorkflowLiveParentBridge({
        bus,
        blobStore,
        store,
        subscriptionId: "parent-read-failure",
        unfinishedRequestIds: () => Result.ok([]),
      });
      const failure = new Error("durable parent read unavailable");
      const intercepted = spyOn(store, operation).mockImplementationOnce(() => {
        throw failure;
      });
      try {
        expect(() => bridge.registerParent({ parentRequestId: "parent:read-failure" })).toThrow(
          failure,
        );
        intercepted.mockRestore();
        const retry = bridge.registerParent({ parentRequestId: "parent:read-failure" });
        await retry.ready;
        await retry.close();
        expect(raw.activeSubscriptions()).toBe(0);
      } finally {
        intercepted.mockRestore();
        await bridge.stop();
        await bus.close();
        store.close();
      }
    },
  );
  it("rolls back partial parent subscriptions when readiness fails", async () => {
    const { store, dispatcher, projectRoot } = await createRun("parent:registration-failure");
    await dispatcher.delegate({
      ...registration(projectRoot, "parent:registration-failure"),
      childRequestId: "sub:child:failed",
      childSessionId: "sub:channel:1:named:failed",
      parentToolCallId: "tool:failed",
    });
    const raw = createObservedDeliveryBus();
    const bus = createLilacBus(raw);
    const subscribe = bus.subscribeTopic.bind(bus);
    const subscriptionFailure = new Error("child subscription unavailable");
    const intercepted = spyOn(bus, "subscribeTopic").mockImplementation(async (...args) => {
      if (args[0] === outReqTopic("sub:child:failed")) throw subscriptionFailure;
      return await subscribe(...args);
    });
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store,
      subscriptionId: "parent-registration-failure",
      unfinishedRequestIds: () => Result.ok([]),
    });
    try {
      const parent = bridge.registerParent({ parentRequestId: "parent:registration-failure" });
      await expect(parent.ready).rejects.toBe(subscriptionFailure);
      expect(raw.activeSubscriptions()).toBe(0);
      await parent.close();
      intercepted.mockRestore();
      const retry = bridge.registerParent({ parentRequestId: "parent:registration-failure" });
      await retry.ready;
      expect(raw.activeSubscriptions()).toBe(2);
      await retry.close();
      expect(raw.activeSubscriptions()).toBe(0);
      const closedBeforeReady = bridge.registerParent({
        parentRequestId: "parent:registration-failure",
      });
      await closedBeforeReady.close();
      await closedBeforeReady.ready;
      expect(raw.activeSubscriptions()).toBe(0);
    } finally {
      intercepted.mockRestore();
      await bridge.stop();
      await bus.close();
      store.close();
    }
  });
  it("keeps a parent waiting until a connection for its child is free or it closes", async () => {
    const { store } = await createRun("parent:no-connection");
    const childTopic = outReqTopic("sub:child:1");
    let free = false;
    let refused = Promise.withResolvers<void>();
    const bus = createLilacBus(
      createInMemoryDeliveryBus(undefined, undefined, (topic) => {
        if (topic !== childTopic || free) return false;
        refused.resolve();
        return true;
      }),
    );
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store,
      subscriptionId: "parent-no-connection",
      unfinishedRequestIds: () => Result.ok([]),
    });
    try {
      const closed = bridge.registerParent({ parentRequestId: "parent:no-connection" });
      await refused.promise;
      await closed.close();
      await closed.ready;

      refused = Promise.withResolvers<void>();
      let activity = 0;
      const parent = bridge.registerParent({
        parentRequestId: "parent:no-connection",
        onActivity: () => (activity += 1),
      });
      await refused.promise;
      free = true;
      await parent.ready;
      const before = activity;
      (
        await bus.publish(
          lilacEventTypes.EvtAgentOutputActivity,
          { source: "model" },
          { headers: { request_id: "sub:child:1" } },
        )
      ).unwrap();
      expect(activity).toBe(before + 1);
      await parent.close();
    } finally {
      await bridge.stop();
      await bus.close();
      store.close();
    }
  });
  it("retries run events and child activity that fail", async () => {
    const { projectRoot, store, dispatcher } = await setup();
    const childTopic = outReqTopic("sub:child:1");
    let refusals = 1;
    const dispositions: string[] = [];
    const childDispositions: string[] = [];
    const bus = createLilacBus(
      createInMemoryDeliveryBus(
        ({ topic, disposition }) => {
          if (topic === "evt.workflow") dispositions.push(disposition);
          if (topic === childTopic) childDispositions.push(disposition);
        },
        undefined,
        (topic) => topic === childTopic && refusals-- > 0,
      ),
    );
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store,
      subscriptionId: "child-output-start-failure",
      unfinishedRequestIds: () => Result.ok([]),
    });
    let activity = 0;
    let activityFailures = 0;
    try {
      await bridge.start();
      const parent = bridge.registerParent({
        parentRequestId: "parent:1",
        onActivity: () => {
          if (activityFailures-- > 0) throw new Error("activity callback failed");
          activity += 1;
        },
      });
      await parent.ready;
      const { runId } = await dispatcher.delegate(registration(projectRoot));
      const run = store.getRun(runId).unwrap();
      if (!run) throw new Error("generated subagent run not found");
      const publishRunChanged = async () =>
        (
          await bus.publish(lilacEventTypes.EvtWorkflowRunChanged, {
            runId,
            revisionId: run.revisionId,
            state: "queued",
            ts: 1,
          })
        ).unwrap();
      const publishChildActivity = async () =>
        (
          await bus.publish(
            lilacEventTypes.EvtAgentOutputActivity,
            { source: "model" },
            { headers: { request_id: "sub:child:1" } },
          )
        ).unwrap();

      await publishRunChanged();
      expect(dispositions).toEqual(["retry", "commit"]);

      const before = activity;
      await publishChildActivity();
      expect(activity).toBe(before + 1);

      activityFailures = 1;
      await publishRunChanged();
      expect(dispositions).toEqual(["retry", "commit", "retry", "commit"]);

      activityFailures = 1;
      await publishChildActivity();
      expect(childDispositions).toEqual(["commit", "retry"]);
      await parent.close();
    } finally {
      await bridge.stop();
      await bus.close();
      store.close();
    }
  });
  it("rejects delegation at global capacity without creating partial durable state", async () => {
    const { projectRoot, dbPath, store, dispatcher } = await setup(1);
    const first = await dispatcher.delegate(registration(projectRoot, "parent:first"));
    await expect(dispatcher.delegate(registration(projectRoot, "parent:rejected"))).rejects.toThrow(
      "global workflow capacity is full (1/1 active runs)",
    );
    expect(
      store
        .listRuns()
        .unwrap()
        .map((item) => item.runId),
    ).toEqual([first.runId]);
    expect([...store.listActiveLiveParentRuns("parent:rejected").unwrap()]).toEqual([]);
    using db = new Database(dbPath, { readonly: true });
    expect(db.query("SELECT revision_id FROM workflow_revisions").all()).toHaveLength(1);
    store.close();
  });
  it("runs an accepted message once, also at global capacity", async () => {
    const { projectRoot, store, dispatcher } = await setup(1);
    await dispatcher.delegate(registration(projectRoot, "parent:first"));
    const message = { requestDeliveryId: "delivery:accepted" };
    expect(dispatcher.hasContinued(message.requestDeliveryId).unwrap()).toBe(false);

    const followUp = registration(projectRoot, "parent:accepted");
    const started = await dispatcher.delegate(followUp, message);
    const repeated = await dispatcher.delegate(followUp, message);

    expect(repeated.runId).toBe(started.runId);
    expect(dispatcher.hasContinued(message.requestDeliveryId).unwrap()).toBe(true);
    expect(store.listActiveLiveParentRuns("parent:accepted").unwrap()).toHaveLength(1);
    store.close();
  });
  it("reports a message that cannot have a run, unless it has one", async () => {
    const { store, dispatcher, projectRoot, run } = await createRun();
    const revision = store.getRevision(run.revisionId).unwrap()!;
    const report = (requestDeliveryId: string) =>
      dispatcher
        .reportUndelivered({
          endedRun: run,
          revision,
          sender: { parentRequestId: "parent:2", parentToolCallId: "tool:late" },
          requestDeliveryId,
          task: "Check the cookies",
          detail: "not delivered: Check the cookies",
        })
        .unwrap();

    using later = spyOn(store, "transitionRun").mockImplementation(() => {
      throw new Error("disk is full");
    });
    expect(report("delivery:lost")).toBe("reported");
    later.mockRestore();
    expect(report("delivery:lost")).toBe("continued");
    const pending = store.listPendingLiveParentCompletions("parent:2").unwrap();
    expect(pending).toMatchObject([
      {
        state: "failed",
        terminalDetail: "not delivered: Check the cookies",
        completionTarget: { parentToolCallId: "tool:late" },
      },
    ]);

    await dispatcher.delegate(registration(projectRoot, "parent:3"), {
      requestDeliveryId: "delivery:running",
    });
    expect(report("delivery:running")).toBe("continued");
    expect(store.listPendingLiveParentCompletions("parent:2").unwrap()).toHaveLength(1);
    store.close();
  });
  it("creates an immutable run under the project root when the tool workspace differs", async () => {
    const { root, projectRoot, store, dispatcher, handle, run } = await createRun();
    const revision = store.getRevision(run.revisionId).unwrap();
    expect(run.state).toBe("queued");
    expect(run.origin).toMatchObject({ client: "discord", userId: "user-1" });
    expect(run.completionTarget).toMatchObject({
      kind: "live_parent",
      parentRequestId: "parent:1",
      parentToolCallId: "tool:delegate",
      childSessionId: "sub:channel:1:named:audit",
      profile: "explore",
      sessionName: "audit",
      stableNamedContinuation: true,
    });
    expect(revision?.name).toBe("subagent-delegate");
    expect(revision?.canonicalWorkspaceRoot).toBe(projectRoot);
    expect(revision?.resources.agents).toMatchObject({
      maxConcurrent: 1,
      maxTotal: 1,
    });
    expect(
      store
        .listActiveLiveParentRuns("parent:1")
        .unwrap()
        .map((item) => item.runId),
    ).toEqual([handle.runId]);
    expect(store.getLiveParentDeliverySnapshot("parent:1")).toEqual({
      pendingCompletionCount: 0,
      outstandingRunCount: 1,
    });

    const otherProjectRoot = path.join(root, "unrelated-project");
    await mkdir(otherProjectRoot);
    const other = await dispatcher.delegate(registration(otherProjectRoot, "parent:other-root"));
    const otherRun = store.getRun(other.runId).unwrap();
    const otherRevision = otherRun ? store.getRevision(otherRun.revisionId).unwrap() : null;
    expect(otherRevision?.canonicalWorkspaceRoot).toBe(otherProjectRoot);
    expect(otherRevision?.canonicalProjectId).not.toBe(revision?.canonicalProjectId);
    store.close();
  });
  it("continues a finished child through orchestrate and parks the later parent turn", async () => {
    const { projectRoot, store, dispatcher, handle } = await createRun("parent:first-turn");
    store.cancelRunAndChildren({ runId: handle.runId, now: Date.now(), detail: "finished" });
    const tool = createOrchestrateTool({
      config: parseCoreConfigV3ToUniversal({ configVersion: 3 }),
      cwd: projectRoot,
      runProfile: "primary",
      idleTimeoutMs: 2000,
      maxDepth: 1,
      workflows: store,
      requestContext: {
        requestId: "parent:second-turn",
        sessionId: "channel:1",
        requestClient: "discord",
        subagentDepth: 0,
        subagentProfile: "primary",
        requestInitiator: AUTHENTICATED_PARENT,
        requestInitiatorSessionId: "channel:1",
      },
      delegate: (followUp) =>
        dispatcher.delegate({
          ...followUp,
          projectRoot,
          fallbackSurface: { ...AUTHENTICATED_PARENT, sessionId: "channel:1" },
        }),
    });

    const sent = (await tool.execute!(
      { action: "send", ref: handle.runId, message: "Now check the session cookies" } as never,
      { toolCallId: "tool:follow-up", messages: [] } as never,
    )) as { disposition: string; runId: string };

    expect(sent.disposition).toBe("started");
    expect(sent.runId).not.toBe(handle.runId);
    expect(store.getRun(sent.runId).unwrap()?.completionTarget).toMatchObject({
      kind: "live_parent",
      parentRequestId: "parent:second-turn",
      parentToolCallId: "tool:follow-up",
      childSessionId: "sub:channel:1:named:audit",
      sessionName: "audit",
      profile: "explore",
    });
    expect(store.getRun(handle.runId).unwrap()?.state).toBe("cancelled");
    expect(store.getLiveParentDeliverySnapshot("parent:second-turn")).toEqual({
      pendingCompletionCount: 0,
      outstandingRunCount: 1,
    });
    store.close();
  });
  it("persists completion materialization failures across store restarts", async () => {
    const { store, dbPath, run } = await createRun("parent:materialization-retry");
    expect(
      store.recordLiveParentCompletionMaterializationFailure({
        runId: run.runId,
        error: "temporary read failure",
        now: 20,
      }),
    ).toBe(1);
    store.close();
    const reopened = new DurableWorkflowStore(migratedWorkflowDb(dbPath));
    expect(
      reopened.recordLiveParentCompletionMaterializationFailure({
        runId: run.runId,
        error: "temporary read failure",
        now: 21,
      }),
    ).toBe(2);
    expect(reopened.clearLiveParentCompletionMaterializationFailure(run.runId, 22)).toBe(true);
    expect(
      reopened.recordLiveParentCompletionMaterializationFailure({
        runId: run.runId,
        error: "temporary read failure",
        now: 23,
      }),
    ).toBe(1);
    reopened.close();
  });
  it("retains the authoritative Discord origin without a nested surface fallback", async () => {
    const { projectRoot, store, dispatcher } = await setup();
    const syntheticParentSessionId = "sub:channel:1:named:outer";
    const handle = await dispatcher.delegate({
      ...registration(projectRoot, "wfr:nested-parent"),
      parentSessionId: syntheticParentSessionId,
    });
    const run = store.getRun(handle.runId).unwrap();
    expect(run?.origin).toMatchObject({
      sessionId: "channel:1",
      client: "discord",
      userId: "user-1",
    });
    expect(run?.completionTarget).toMatchObject({
      kind: "live_parent",
      parentSessionId: syntheticParentSessionId,
      fallbackToSurface: false,
      fallbackProgressTarget: null,
    });
    store.close();
  });

  it("preserves a self profile in the generated workflow", async () => {
    const { projectRoot, store, dispatcher } = await setup();
    const handle = await dispatcher.delegate({
      ...registration(projectRoot),
      profile: "self",
    });
    const run = store.getRun(handle.runId).unwrap();
    const revision = run ? store.getRevision(run.revisionId).unwrap() : null;
    expect(run?.completionTarget).toMatchObject({ kind: "live_parent", profile: "self" });
    expect(revision?.resources.agents).toMatchObject({
      maxConcurrent: 1,
    });
    if (!revision) throw new Error("generated self revision missing");
    const generatedArtifact = await readWorkflowSourceArtifact({
      blobStore,
      reference: revision.snapshotArtifact,
      maxBytes: revision.limits.maxSourceBytes,
    });
    const generated = generatedArtifact.unwrap();
    expect(generated).toContain('profile: { type: "string", const: "self" }');
    store.close();
  });
  it("writes requested provider options into the generated workflow", async () => {
    const { projectRoot, store, dispatcher } = await setup();
    const handle = await dispatcher.delegate({
      ...registration(projectRoot),
      modelOverride: "fast",
      providerOptionsOverride: { speed: "fast" },
    });
    const run = store.getRun(handle.runId).unwrap();
    const revision = run ? store.getRevision(run.revisionId).unwrap() : null;
    if (!revision) throw new Error("generated revision missing");
    const generated = (
      await readWorkflowSourceArtifact({
        blobStore,
        reference: revision.snapshotArtifact,
        maxBytes: revision.limits.maxSourceBytes,
      })
    ).unwrap();
    expect(generated).toContain('options: {"speed":"fast"},');
    store.close();
  });

  it("transfers child tool-result wrappers before parent delivery", async () => {
    const setupResult = await setup();
    const artifacts = createToolResultArtifactStore(
      path.join(setupResult.dataDir, "tool-results"),
      blobStore,
    );
    await artifacts.init();
    const dispatcher = await WorkflowSubagentDispatcher.create({
      store: setupResult.store,
      blobStore,
      dataDir: setupResult.dataDir,
      toolResultArtifacts: artifacts,
      pollMs: 1,
    });
    const child = registration(setupResult.projectRoot);
    const artifact = await artifacts.create({
      sessionId: child.childSessionId,
      requestId: child.childRequestId,
      toolCallId: "child-tool-call",
      toolName: "grep",
      content: "complete child tool output",
      ttlMs: 60000,
      maxBytesPerSession: 1000000,
    });
    if (artifact.status === "error") throw artifact.error;
    const handle = await dispatcher.delegate(child);
    const run = setupResult.store.getRun(handle.runId).unwrap();
    if (!run) throw new Error("generated run missing");
    expect(
      setupResult.store.transitionRun({
        runId: run.runId,
        from: "queued",
        to: "running",
        now: 20,
      }),
    ).toBe(true);
    const wrapper = `head\n\n[tool result truncated: 10 characters omitted]\nComplete output: ${artifact.value.uri}\nUse read_file with this URI and start: { "type": "offset", "offset": 0 }. Reuse the returned nextStart unchanged while more content remains.\n\ntail`;
    expect(
      setupResult.store.transitionRun({
        runId: run.runId,
        from: "running",
        to: "succeeded",
        now: 21,
        result: wrapper,
      }),
    ).toBe(true);
    await expect(handle.completion).resolves.toMatchObject({
      status: "resolved",
      finalText: "complete child tool output",
    });
    setupResult.store.close();
  });
  it("aggregates distinct child tools without letting non-tool activity erase the tree", async () => {
    const { store } = await createRun("parent:tool-tree");
    const bus = createLilacBus(createInMemoryDeliveryBus());
    const updates: Array<{
      toolCallId: string;
      display: string;
    }> = [];
    await startResultForTest(
      bus.subscribeTopic(
        outReqTopic("parent:tool-tree"),
        { mode: "tail", offset: { type: "begin" } },
        async (message) => {
          if (message.type === lilacEventTypes.EvtAgentOutputToolCall) {
            updates.push({ toolCallId: message.data.toolCallId, display: message.data.display });
          }
          return okResultForTest();
        },
        () => "commit",
      ),
    );
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store,
      subscriptionId: "test-live-parent-tool-tree",
      unfinishedRequestIds: () => Result.ok([]),
    });
    await bridge.start();
    let parentActivity = 0;
    const parent = bridge.registerParent({
      parentRequestId: "parent:tool-tree",
      onActivity: () => {
        parentActivity += 1;
      },
    });
    await parent.ready;
    const childHeaders = {
      request_id: "sub:child:1",
      session_id: "sub:channel:1:named:audit",
      request_client: "unknown" as const,
    };
    await bus.publish(
      lilacEventTypes.EvtAgentOutputToolCall,
      { toolCallId: "child:grep", status: "start", display: "[grep] auth" },
      { headers: childHeaders },
    );
    await bus.publish(
      lilacEventTypes.EvtAgentOutputToolCall,
      { toolCallId: "child:read", status: "start", display: "[read] config" },
      { headers: childHeaders },
    );
    await bus.publish(
      lilacEventTypes.EvtAgentOutputToolCall,
      { toolCallId: "child:grep", status: "end", display: "[grep] auth", ok: true },
      { headers: childHeaders },
    );
    const expectedTree = [
      "subagent (explore; 1/2 done)",
      "|- > [read] config",
      "`- + [grep] delayed",
    ].join("\n");
    await bus.publish(
      lilacEventTypes.EvtAgentOutputToolCall,
      { toolCallId: "child:grep", status: "update", display: "[grep] delayed" },
      { headers: childHeaders },
    );
    expect(updates.at(-1)).toEqual({ toolCallId: "tool:delegate", display: expectedTree });
    const updateCount = updates.length;
    const activityBefore = parentActivity;
    await bus.publish(
      lilacEventTypes.EvtAgentOutputDeltaText,
      { delta: "checking middleware" },
      { headers: childHeaders },
    );
    await bus.publish(
      lilacEventTypes.EvtAgentOutputDeltaReasoning,
      { delta: "thinking" },
      { headers: childHeaders },
    );
    await bus.publish(
      lilacEventTypes.EvtAgentOutputActivity,
      { source: "model" },
      { headers: childHeaders },
    );
    expect(parentActivity).toBe(activityBefore + 3);
    expect(updates).toHaveLength(updateCount);
    expect(updates.at(-1)?.display).toBe(expectedTree);
    await parent.close();
    await bridge.stop();
    await bus.close();
    store.close();
  });
  it("preserves first child activity and publishes only the latest queued trailing activity", async () => {
    const { store } = await createRun("parent:activity-coalescing");
    const firstParentPublishStarted = Promise.withResolvers<void>();
    const releaseFirstParentPublish = Promise.withResolvers<void>();
    let blockedFirstParentPublish = false;
    const bus = createLilacBus(
      createObservedDeliveryBus(async ({ type, headers }) => {
        if (
          blockedFirstParentPublish ||
          type !== lilacEventTypes.EvtAgentOutputToolCall ||
          headers?.request_id !== "parent:activity-coalescing"
        ) {
          return;
        }
        blockedFirstParentPublish = true;
        firstParentPublishStarted.resolve();
        await releaseFirstParentPublish.promise;
      }),
    );
    const updates: string[] = [];
    await startResultForTest(
      bus.subscribeTopic(
        outReqTopic("parent:activity-coalescing"),
        { mode: "tail", offset: { type: "begin" } },
        async (message) => {
          if (message.type === lilacEventTypes.EvtAgentOutputToolCall) {
            updates.push(message.data.display);
          }
          return okResultForTest();
        },
        () => "commit",
      ),
    );
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store,
      subscriptionId: "test-live-parent-activity-coalescing",
      unfinishedRequestIds: () => Result.ok([]),
    });
    await bridge.start();
    const parent = bridge.registerParent({ parentRequestId: "parent:activity-coalescing" });
    await parent.ready;
    const childHeaders = {
      request_id: "sub:child:1",
      session_id: "sub:channel:1:named:audit",
      request_client: "unknown" as const,
    };
    const first = bus.publish(
      lilacEventTypes.EvtAgentOutputDeltaText,
      { delta: "first" },
      { headers: childHeaders },
    );
    await firstParentPublishStarted.promise;
    const second = bus.publish(
      lilacEventTypes.EvtAgentOutputDeltaText,
      { delta: "second" },
      { headers: childHeaders },
    );
    const latest = bus.publish(
      lilacEventTypes.EvtAgentOutputDeltaText,
      { delta: "latest" },
      { headers: childHeaders },
    );
    releaseFirstParentPublish.resolve();
    await Promise.all([first, second, latest]);
    expect(updates).toHaveLength(2);
    expect(updates[0]).toContain("output: first");
    expect(updates[1]).toContain("output: latest");
    await parent.close();
    await bridge.stop();
    await bus.close();
    store.close();
  });
  it("logs live-parent publication failures with run context and redaction", async () => {
    const { store, run } = await createRun("parent:publication-warning");
    const bus = createLilacBus(createInMemoryDeliveryBus());
    const warning = spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store,
      subscriptionId: "test-live-parent-publication-warning",
      unfinishedRequestIds: () => Result.ok([]),
    });
    await bridge.start();
    const parent = bridge.registerParent({
      parentRequestId: "parent:publication-warning",
      publishToolStatus: async () => {
        throw new Error("token=secret-live-parent-publication");
      },
    });
    try {
      await parent.ready;
      await bus.publish(
        lilacEventTypes.EvtAgentOutputDeltaText,
        { delta: "publishing activity" },
        {
          headers: {
            request_id: "sub:child:1",
            session_id: "sub:channel:1:named:audit",
            request_client: "unknown",
          },
        },
      );

      const logged = JSON.stringify(warning.mock.calls);
      expect(logged).toContain(run.runId);
      expect(logged).toContain("token=<redacted>");
      expect(logged).not.toContain("secret-live-parent-publication");
    } finally {
      await parent.close();
      await bridge.stop();
      await bus.close();
      store.close();
      warning.mockRestore();
    }
  });
  it("reconciles pending terminal child output when the parent registers", async () => {
    const { store, run } = await createRun("parent:terminal-tree");
    store.transitionRun({ runId: run.runId, from: "queued", to: "running", now: 10 });
    store.transitionRun({
      runId: run.runId,
      from: "running",
      to: "succeeded",
      now: 20,
      result: "done",
    });
    const bus = createLilacBus(createInMemoryDeliveryBus());
    const childHeaders = {
      request_id: "sub:child:1",
      session_id: "sub:channel:1:named:audit",
      request_client: "unknown" as const,
    };
    await bus.publish(
      lilacEventTypes.EvtAgentOutputToolCall,
      { toolCallId: "child:trailing", status: "start", display: "[read] trailing output" },
      { headers: childHeaders },
    );
    await bus.publish(
      lilacEventTypes.EvtAgentOutputToolCall,
      {
        toolCallId: "child:trailing",
        status: "end",
        display: "[read] trailing output",
        ok: true,
      },
      { headers: childHeaders },
    );
    const updates: Array<{
      toolCallId: string;
      display: string;
    }> = [];
    await startResultForTest(
      bus.subscribeTopic(
        outReqTopic("parent:terminal-tree"),
        { mode: "tail", offset: { type: "begin" } },
        async (message) => {
          if (message.type === lilacEventTypes.EvtAgentOutputToolCall) {
            updates.push({ toolCallId: message.data.toolCallId, display: message.data.display });
          }
          return okResultForTest();
        },
        () => "commit",
      ),
    );
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store,
      subscriptionId: "test-live-parent-terminal-tree",
      unfinishedRequestIds: () => Result.ok([]),
    });
    await bridge.start();
    const parent = bridge.registerParent({ parentRequestId: "parent:terminal-tree" });
    await parent.ready;
    expect(updates).toEqual([
      {
        toolCallId: "tool:delegate",
        display: "subagent (explore; 1/1 done)\n`- + [read] trailing output",
      },
    ]);
    await parent.close();
    await bridge.stop();
    await bus.close();
    store.close();
  });
  it.each([false, true])(
    "dispatches the generated agent operation through the workflow engine (heartbeat=%s)",
    async (heartbeat) => {
      const { store, handle, run, dataDir } = await createRun("parent:1", heartbeat);
      const bus = createLilacBus(createInMemoryDeliveryBus());
      let childSessionId: string | undefined;
      let childRequestId: string | undefined;
      const progress: string[] = [];
      await startResultForTest(
        bus.subscribeTopic(
          outReqTopic("parent:1"),
          { mode: "tail", offset: { type: "begin" } },
          async (message) => {
            if (message.type === lilacEventTypes.EvtAgentOutputToolCall) {
              progress.push(message.data.display);
            }
            return okResultForTest();
          },
          () => "commit",
        ),
      );
      const bridge = new WorkflowLiveParentBridge({
        bus,
        blobStore,
        store,
        subscriptionId: "generated-subagent-parent-bridge",
        unfinishedRequestIds: () => Result.ok([]),
      });
      await bridge.start();
      const parent = bridge.registerParent({ parentRequestId: "parent:1" });
      await parent.ready;
      await startResultForTest(
        bus.subscribeTopic(
          "cmd.request",
          { mode: "fanout", subscriptionId: "generated-agent" },
          async (message) => {
            if (
              message.type === lilacEventTypes.CmdRequestMessage &&
              message.data.queue === "prompt"
            ) {
              childSessionId = message.headers?.session_id;
              childRequestId = message.headers?.request_id;
              const workflow = z
                .object({
                  workflow: z.strictObject({
                    runId: z.string(),
                    operationId: z.string(),
                    dispatchEpoch: z.string(),
                  }),
                })
                .parse(message.data.raw).workflow;
              if (!childRequestId || !childSessionId) {
                throw new Error("generated workflow request authority is incomplete");
              }
              const authorized = store.authorizeWorkflowRequest({
                requestId: childRequestId,
                sessionId: childSessionId,
                platform: "unknown",
              });
              if (!authorized) throw new Error("generated workflow request was not authorized");
              expect(authorized.policy.originSession).toEqual({
                requestId: "parent:1",
                sessionId: heartbeat ? "__heartbeat__" : "channel:1",
                client: heartbeat ? "unknown" : "discord",
                userId: heartbeat ? null : "user-1",
              });
              expect(authorized.policy).toMatchObject({
                profile: "explore",
                model: null,
                reasoning: null,
              });
              expect(
                store.claimWorkflowRequest({
                  requestId: childRequestId,
                  dispatchEpoch: workflow.dispatchEpoch,
                  ownerId: "generated-runner",
                  now: Date.now(),
                }),
              ).toBe(true);
              expect(
                store.recordWorkflowRequestTerminal({
                  requestId: childRequestId,
                  runId: authorized.policy.runId,
                  operationId: authorized.policy.operationId,
                  dispatchEpoch: workflow.dispatchEpoch,
                  ownerId: "generated-runner",
                  state: "resolved",
                  output: "engine result",
                  now: Date.now(),
                }),
              ).toBe(true);
              await bus.publish(
                lilacEventTypes.EvtAgentOutputDeltaText,
                { delta: "checking authentication middleware" },
                { headers: message.headers },
              );
              await bus.publish(
                lilacEventTypes.EvtAgentOutputResponseText,
                { finalText: "engine result" },
                { headers: message.headers },
              );
              await bus.publish(
                lilacEventTypes.EvtRequestLifecycleChanged,
                { state: "resolved" },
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
        blobStore,
        store,
        dataDir,
        subscriptionId: "generated-subagent-engine",
        pollMs: 5,
      });
      await engine.start();
      await waitFor(() => store.getRun(run.runId).unwrap()?.state === "succeeded");
      await waitFor(() =>
        progress.some((display) => display.includes("checking authentication middleware")),
      );
      expect(childSessionId).toBe("sub:channel:1:named:audit");
      expect(
        childRequestId ? store.getWorkflowRequestTerminalReceipt(childRequestId).unwrap() : null,
      ).toMatchObject({ state: "resolved", output: "engine result" });
      expect(progress.some((display) => display.includes("subagent (explore;"))).toBe(true);
      expect(parent.listPending().map((completion) => completion.runId)).toEqual([run.runId]);
      await expect(handle.completion).resolves.toEqual({
        status: "resolved",
        finalText: "engine result",
      });
      await engine.stop();
      await parent.acknowledge([run.runId]);
      expect(parent.listPending()).toEqual([]);
      await parent.close();
      await bridge.stop();
      await bus.close();
      store.close();
    },
  );
  it("recovers and acknowledges pending completions", async () => {
    const setupResult = await createRun();
    const { run } = setupResult;
    setupResult.store.close();
    const store = new DurableWorkflowStore(migratedWorkflowDb(setupResult.dbPath));
    expect(store.getRun(run.runId).unwrap()?.origin).toEqual(run.origin);
    store.transitionRun({ runId: run.runId, from: "queued", to: "running", now: 10 });
    store.transitionRun({
      runId: run.runId,
      from: "running",
      to: "succeeded",
      now: 20,
      result: "done",
    });
    const bus = createLilacBus(createInMemoryDeliveryBus());
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store,
      subscriptionId: "test-live-parent",
      unfinishedRequestIds: () => Result.ok([]),
    });
    const parent = bridge.registerParent({ parentRequestId: "parent:1" });
    await parent.ready;
    expect(parent.snapshot()).toMatchObject({
      hasPendingCompletions: true,
      hasOutstandingRuns: false,
    });
    expect(store.getLiveParentDeliverySnapshot("parent:1")).toEqual({
      pendingCompletionCount: 1,
      outstandingRunCount: 0,
    });
    const pending = parent.listPending();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      runId: run.runId,
      status: "resolved",
      finalText: "done",
    });
    void parent.acknowledge([run.runId]);
    expect(parent.snapshot().hasPendingCompletions).toBe(false);
    expect(store.getLiveParentDeliverySnapshot("parent:1")).toEqual({
      pendingCompletionCount: 0,
      outstandingRunCount: 0,
    });
    await parent.close();
    await bridge.stop();
    await bus.close();
    store.close();
  });
  it("keeps artifact-backed completion pending when artifact loading fails", async () => {
    const { store, run } = await createRun();
    store.transitionRun({ runId: run.runId, from: "queued", to: "running", now: 10 });
    store.transitionRun({
      runId: run.runId,
      from: "running",
      to: "succeeded",
      now: 20,
      resultArtifact: workflowValueArtifactReferenceForTest("missing-artifact"),
    });
    const bus = createLilacBus(createInMemoryDeliveryBus());
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store,
      subscriptionId: "missing-artifact-delivery",
      unfinishedRequestIds: () => Result.ok([]),
    });
    const parent = bridge.registerParent({ parentRequestId: "parent:1" });
    await parent.ready;
    await expect(parent.listPendingAsync()).rejects.toThrow();
    expect(parent.snapshot().hasPendingCompletions).toBe(true);
    await parent.close();
    await bridge.enableOrphanHandling();
    expect(store.getRun(run.runId).unwrap()?.state).toBe("succeeded");
    expect(store.getLiveParentDeliveryState(run.runId)).toBe("orphaned");
    await bridge.stop();
    await bus.close();
    store.close();
  });
  it("materializes independent completions when one result artifact is unreadable", async () => {
    const setupResult = await setup();
    const first = await setupResult.dispatcher.delegate(
      registration(setupResult.projectRoot, "parent:partial-materialization"),
    );
    const second = await setupResult.dispatcher.delegate({
      ...registration(setupResult.projectRoot, "parent:partial-materialization"),
      childRequestId: "sub:child:materialized",
      childSessionId: "sub:channel:1:named:materialized",
      sessionName: "materialized",
      parentToolCallId: "tool:delegate:materialized",
    });
    const firstRun = setupResult.store.getRun(first.runId).unwrap();
    const secondRun = setupResult.store.getRun(second.runId).unwrap();
    if (!firstRun || !secondRun) throw new Error("generated subagent run not found");
    setupResult.store.transitionRun({
      runId: first.runId,
      from: "queued",
      to: "running",
      now: 10,
    });
    setupResult.store.transitionRun({
      runId: first.runId,
      from: "running",
      to: "succeeded",
      now: 20,
      resultArtifact: workflowValueArtifactReferenceForTest("missing-partial-artifact"),
    });
    setupResult.store.transitionRun({
      runId: second.runId,
      from: "queued",
      to: "running",
      now: 11,
    });
    setupResult.store.transitionRun({
      runId: second.runId,
      from: "running",
      to: "succeeded",
      now: 21,
      result: "available result",
    });
    const bus = createLilacBus(createInMemoryDeliveryBus());
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store: setupResult.store,
      subscriptionId: "partial-materialization",
      unfinishedRequestIds: () => Result.ok([]),
    });
    const parent = bridge.registerParent({ parentRequestId: "parent:partial-materialization" });
    await parent.ready;
    const settled = await parent.listPendingSettledAsync();
    expect(settled).toHaveLength(2);
    expect(settled.find((item) => !item.loaded)?.loaded).toBe(false);
    expect(
      settled.find((item) => item.loaded && item.completion.runId === second.runId),
    ).toMatchObject({
      loaded: true,
      completion: { finalText: "available result" },
    });
    await parent.close();
    await bridge.stop();
    await bus.close();
    setupResult.store.close();
  });
  it("orders out-of-order child completions by durable terminal time", async () => {
    const setupResult = await setup();
    const first = await setupResult.dispatcher.delegate(
      registration(setupResult.projectRoot, "parent:ordered"),
    );
    const secondRegistration = {
      ...registration(setupResult.projectRoot, "parent:ordered"),
      childRequestId: "sub:child:2",
      childSessionId: "sub:channel:1:named:audit-2",
      sessionName: "audit-2",
      parentToolCallId: "tool:delegate:2",
    };
    const second = await setupResult.dispatcher.delegate(secondRegistration);
    setupResult.store.transitionRun({
      runId: first.runId,
      from: "queued",
      to: "running",
      now: 10,
    });
    setupResult.store.transitionRun({
      runId: second.runId,
      from: "queued",
      to: "running",
      now: 10,
    });
    setupResult.store.transitionRun({
      runId: first.runId,
      from: "running",
      to: "succeeded",
      now: 30,
      result: "first",
    });
    setupResult.store.transitionRun({
      runId: second.runId,
      from: "running",
      to: "succeeded",
      now: 20,
      result: "second",
    });
    const bus = createLilacBus(createInMemoryDeliveryBus());
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store: setupResult.store,
      subscriptionId: "test-live-parent-order",
      unfinishedRequestIds: () => Result.ok([]),
    });
    const parent = bridge.registerParent({ parentRequestId: "parent:ordered" });
    await parent.ready;
    expect(parent.listPending().map((completion) => completion.runId)).toEqual([
      second.runId,
      first.runId,
    ]);
    await parent.close();
    await bridge.stop();
    await bus.close();
    setupResult.store.close();
  });
  it("cancels an active orphan before the workflow engine can claim it", async () => {
    const { store, run, dataDir } = await createRun("parent:lost");
    const raw = createObservedDeliveryBus();
    const bus = createLilacBus(raw);
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store,
      subscriptionId: "test-live-parent-active-orphan",
      unfinishedRequestIds: () => Result.ok([]),
    });
    await bridge.enableOrphanHandling();
    expect(store.getRun(run.runId).unwrap()).toMatchObject({
      state: "cancelled",
      terminalDetail: "Orphaned subagent: parent request could not be restored",
    });
    expect(store.getLiveParentDeliveryState(run.runId)).toBe("orphaned");
    expect([...store.listActiveLiveParentRuns("parent:lost").unwrap()]).toEqual([]);
    expect([...store.listPendingLiveParentCompletions("parent:lost", 1000, true).unwrap()]).toEqual(
      [],
    );
    const engine = new WorkflowEngine({
      bus,
      blobStore,
      store,
      dataDir,
      subscriptionId: "test-live-parent-active-orphan-engine",
    });
    await engine.start();
    const requests = await raw.fetch("cmd.request", {
      offset: { type: "begin" },
      limit: 100,
    });
    expect(
      requests.messages.some(
        ({ msg }) =>
          msg.type === lilacEventTypes.CmdRequestMessage &&
          z.object({ queue: z.string() }).parse(msg.data).queue === "prompt",
      ),
    ).toBe(false);
    await engine.stop();
    await bridge.stop();
    await bus.close();
    store.close();
  });
  it("releases each child activity subscription across many sequential children", async () => {
    const setupResult = await setup();
    const raw = createObservedDeliveryBus();
    const bus = createLilacBus(raw);
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store: setupResult.store,
      subscriptionId: "test-live-parent-sequential",
      unfinishedRequestIds: () => Result.ok([]),
    });
    await bridge.start();
    const parent = bridge.registerParent({ parentRequestId: "parent:sequential" });
    await parent.ready;
    expect(raw.activeSubscriptions()).toBe(1);
    for (let index = 0; index < 30; index += 1) {
      const childRequestId = `sub:sequential:${index}`;
      const handle = await setupResult.dispatcher.delegate({
        ...registration(setupResult.projectRoot, "parent:sequential"),
        childRequestId,
        childSessionId: `sub:session:${index}`,
      });
      const run = setupResult.store.getRun(handle.runId).unwrap();
      if (!run) throw new Error("sequential child run missing");
      expect(
        setupResult.store.tryClaimRun({
          runId: run.runId,
          claimerId: "sequential-engine",
          now: 100 + index,
        }),
      ).not.toBeNull();
      const operationId = `operation-${index}`;
      expect(
        setupResult.store.createOperation(
          {
            runId: run.runId,
            operationId,
            callSiteId: `site-${index}`,
            parentOperationId: null,
            phase: null,
            label: "sequential child",
            kind: "agent",
            input: {},
            inputSha256: "a".repeat(64),
            state: "running",
            attempt: 0,
            requestId: childRequestId,
            output: null,
            resultArtifact: null,
            error: null,
            usage: null,
            claimedBy: null,
            claimedAt: null,
            createdAt: 100 + index,
            startedAt: 100 + index,
            updatedAt: 100 + index,
            terminalAt: null,
          },
          "sequential-engine",
        ),
      ).toBe(true);
      await bus.publish(lilacEventTypes.EvtWorkflowOperationChanged, {
        runId: run.runId,
        revisionId: run.revisionId,
        operationId,
        kind: "agent",
        state: "running",
        ts: 100 + index,
      });
      expect(raw.activeSubscriptions()).toBe(2);
      expect(
        setupResult.store.transitionOperation({
          runOwnerId: "sequential-engine",
          runId: run.runId,
          operationId,
          from: "running",
          to: "succeeded",
          now: 190 + index,
          output: `result-${index}`,
        }),
      ).toBe(true);
      await bus.publish(lilacEventTypes.EvtWorkflowOperationChanged, {
        runId: run.runId,
        revisionId: run.revisionId,
        operationId,
        kind: "agent",
        state: "succeeded",
        previousState: "running",
        ts: 190 + index,
      });
      expect(raw.activeSubscriptions()).toBe(2);
      expect(
        setupResult.store.terminalizeRun({
          runId: run.runId,
          from: "running",
          to: "succeeded",
          ownerId: "sequential-engine",
          now: 200 + index,
          detail: "complete",
          result: `result-${index}`,
          resultArtifact: null,
        }),
      ).toBe(true);
      await bus.publish(lilacEventTypes.EvtWorkflowRunChanged, {
        runId: run.runId,
        revisionId: run.revisionId,
        state: "succeeded",
        previousState: "running",
        ts: 200 + index,
      });
      expect(raw.activeSubscriptions()).toBe(1);
    }
    await parent.close();
    await bridge.stop();
    expect(raw.activeSubscriptions()).toBe(0);
    await bus.close();
    setupResult.store.close();
  }, 20000);
  it("a late child event cannot reopen an acknowledged tool after parent recovery", async () => {
    const parentRequestId = "parent:recovered";
    const { store, run } = await createRun(parentRequestId);
    const bus = createLilacBus(createInMemoryDeliveryBus());
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store,
      subscriptionId: "test-live-parent-recovered",
      unfinishedRequestIds: () => Result.ok([parentRequestId]),
    });
    const updates: string[] = [];
    const register = () =>
      bridge.registerParent({
        parentRequestId,
        publishToolStatus: async ({ toolCallId }) => {
          updates.push(toolCallId);
        },
      });
    const { runId, revisionId } = run;
    store.transitionRun({ runId, from: "queued", to: "running", now: 10 });
    store.transitionRun({ runId, from: "running", to: "succeeded", now: 20, result: "done" });
    await bridge.start();
    try {
      const first = register();
      await first.ready;
      expect(updates).toEqual(["tool:delegate"]);
      await first.read([runId]);
      first.acknowledge([runId]);
      await first.close();
      const recovered = register();
      await recovered.ready;
      (
        await bus.publish(lilacEventTypes.EvtWorkflowResultReady, {
          runId,
          revisionId,
          state: "succeeded",
          summary: "done",
          ts: 20,
        })
      ).unwrap();
      expect(updates).toEqual(["tool:delegate"]);
      await recovered.close();
    } finally {
      await bridge.stop();
      await bus.close();
      store.close();
    }
  });

  it("tells a later run again of what a parent has read, until it is acknowledged", async () => {
    const { store, dispatcher, projectRoot } = await setup();
    const parentRequestId = "parent:reads";
    const deferred = await dispatcher.delegate(registration(projectRoot, parentRequestId));
    const awaited = await dispatcher.delegate({
      ...registration(projectRoot, parentRequestId),
      mode: "sync",
      parentToolCallId: "awaited-call",
      childRequestId: "awaited-child",
      childSessionId: "awaited-session",
    });
    const bus = createLilacBus(createInMemoryDeliveryBus());
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store,
      subscriptionId: "test-live-parent-reads",
      unfinishedRequestIds: () => Result.ok([parentRequestId]),
    });
    for (const { runId } of [deferred, awaited]) {
      store.transitionRun({ runId, from: "queued", to: "running", now: 10 });
      store.transitionRun({ runId, from: "running", to: "succeeded", now: 20, result: "done" });
    }
    await expect(awaited.completion).resolves.toMatchObject({ status: "resolved" });

    const both = [deferred.runId, awaited.runId].sort();
    const first = bridge.registerParent({ parentRequestId });
    await first.ready;
    expect(
      first
        .listPending()
        .map(({ runId }) => runId)
        .sort(),
    ).toEqual(both);
    await first.read(both);
    expect(first.snapshot().hasPendingCompletions).toBe(false);
    expect(first.listUnreadIdentities()).toEqual([]);
    expect(first.listRead()).toHaveLength(2);
    await first.close();

    const second = bridge.registerParent({ parentRequestId });
    await second.ready;
    expect(second.listPending()).toHaveLength(2);
    second.acknowledge(both);
    expect(second.listPending()).toEqual([]);
    expect(store.getLiveParentDeliveryState(awaited.runId)).toBe("delivered");
    await second.close();
    await bridge.stop();
    await bus.close();
    store.close();
  });

  it("does not tell a parent of the result that its own tool call returns", async () => {
    const { store, dispatcher, projectRoot } = await setup();
    const bus = createLilacBus(createInMemoryDeliveryBus());
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store,
      subscriptionId: "test-live-parent-own-result",
      unfinishedRequestIds: () => Result.ok(["parent:own"]),
    });
    let interrupted = false;
    const parent = bridge.registerParent({
      parentRequestId: "parent:own",
      interruptedCall: (toolCallId) => interrupted && toolCallId === "tool:delegate",
    });
    await parent.ready;
    const { runId } = await dispatcher.delegate({
      ...registration(projectRoot, "parent:own"),
      mode: "sync",
      modelOverride: "selected",
    });
    expect(store.getRun(runId).unwrap()?.completionTarget).toMatchObject({ model: "selected" });
    store.transitionRun({ runId, from: "queued", to: "running", now: 10 });
    store.transitionRun({ runId, from: "running", to: "succeeded", now: 20, result: "done" });

    expect(parent.snapshot().hasPendingCompletions).toBe(false);
    expect(parent.listPending()).toEqual([]);
    expect(parent.listUnreadIdentities()).toMatchObject([{ runId, isAwaited: true }]);

    interrupted = true;
    expect(parent.snapshot().hasPendingCompletions).toBe(true);
    expect(parent.listPending()).toMatchObject([{ runId, finalText: "done" }]);
    await parent.read([runId]);
    expect(parent.listPending()).toEqual([]);
    await parent.close();
    await bridge.stop();
    await bus.close();
    store.close();
  });

  it("keeps the subagents of a parent until its stored request ends", async () => {
    const { store, run } = await createRun("parent:restored");
    store.transitionRun({ runId: run.runId, from: "queued", to: "running", now: 10 });
    const bus = createLilacBus(createInMemoryDeliveryBus());
    let unfinished: readonly string[] = ["parent:restored"];
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store,
      subscriptionId: "test-live-parent-slow-start",
      unfinishedRequestIds: () => Result.ok(unfinished),
    });
    await bridge.enableOrphanHandling();
    expect((await bridge.maintain()).isOk()).toBe(true);
    expect(store.getRun(run.runId).unwrap()?.state).toBe("running");

    unfinished = [];
    expect((await bridge.maintain()).isOk()).toBe(true);
    expect(store.getRun(run.runId).unwrap()?.state).toBe("cancelled");
    expect(store.getLiveParentDeliveryState(run.runId)).toBe("orphaned");
    await bridge.stop();
    await bus.close();
    store.close();
  });

  it("keeps a completion while the run of its unfinished parent is not registered", async () => {
    const { store, run } = await createRun("parent:restored");
    store.transitionRun({ runId: run.runId, from: "queued", to: "running", now: 10 });
    store.transitionRun({
      runId: run.runId,
      from: "running",
      to: "succeeded",
      now: 20,
      result: "restored result",
    });
    const bus = createLilacBus(createInMemoryDeliveryBus());
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store,
      subscriptionId: "test-live-parent-unregistered",
      unfinishedRequestIds: () => Result.ok(["parent:restored"]),
    });
    await bridge.enableOrphanHandling();
    const failed = bridge.registerParent({ parentRequestId: "parent:restored" });
    await failed.ready;
    await failed.close();
    await bridge.maintain();

    const parent = bridge.registerParent({ parentRequestId: "parent:restored" });
    await parent.ready;
    expect(parent.listPending()).toHaveLength(1);
    await parent.close();
    await bridge.stop();
    await bus.close();
    store.close();
  });

  it("looks for no orphans when it cannot read which requests have ended", async () => {
    const { store, run } = await createRun("parent:unknown");
    const bus = createLilacBus(createInMemoryDeliveryBus());
    let requests: Result<readonly string[], Error> = Result.err(new Error("disk I/O error"));
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store,
      subscriptionId: "test-live-parent-unreadable",
      unfinishedRequestIds: () => requests,
    });
    await bridge.enableOrphanHandling();
    expect(store.getRun(run.runId).unwrap()?.state).toBe("queued");
    requests = Result.ok([]);
    await bridge.maintain();
    expect(store.getRun(run.runId).unwrap()?.state).toBe("cancelled");
    await bridge.stop();
    await bus.close();
    store.close();
  });

  it("suppresses an orphaned terminal completion instead of falling back to the surface", async () => {
    const { store, run } = await createRun();
    store.transitionRun({ runId: run.runId, from: "queued", to: "running", now: 10 });
    store.transitionRun({
      runId: run.runId,
      from: "running",
      to: "succeeded",
      now: 20,
      result: "orphaned result",
    });
    const raw = createObservedDeliveryBus();
    const bus = createLilacBus(raw);
    const userVisibleEvents: string[] = [];
    await startResultForTest(
      bus.subscribeTopic(
        "evt.workflow",
        { mode: "tail", offset: { type: "begin" } },
        async (message) => {
          if (message.type === lilacEventTypes.EvtWorkflowProgressRequested) {
            userVisibleEvents.push(message.data.runId);
          }
          return okResultForTest();
        },
        () => "commit",
      ),
    );
    const bridge = new WorkflowLiveParentBridge({
      bus,
      blobStore,
      store,
      subscriptionId: "test-live-parent-orphan",
      unfinishedRequestIds: () => Result.ok([]),
    });
    await bridge.enableOrphanHandling();
    expect(store.getRun(run.runId).unwrap()?.state).toBe("succeeded");
    expect(store.getRun(run.runId).unwrap()?.progressTarget).toBeNull();
    expect(store.getLiveParentDeliveryState(run.runId)).toBe("orphaned");
    expect(store.getSurfaceBinding(run.runId).unwrap()).toBeNull();
    expect(userVisibleEvents).toEqual([]);
    await bridge.stop();
    await bus.close();
    store.close();
  });
});

it("replays child tools, forwards live updates and wakes the parent from Redis workflow completion", async () => {
  const { store, run } = await createRun("parent:redis");
  const f = await createRealCoreBusFixture();
  const bridge = new WorkflowLiveParentBridge({
    bus: f.bus,
    blobStore,
    store,
    subscriptionId: "live-parent-redis",
    unfinishedRequestIds: () => Result.ok([]),
  });
  const parentUpdates: string[] = [];
  const replayed = Promise.withResolvers<void>();
  const updated = Promise.withResolvers<void>();
  const subscription = (
    await f.bus.subscribeTopic(
      outReqTopic("parent:redis"),
      { mode: "tail", offset: { type: "begin" } },
      async (message) => {
        if (message.type === lilacEventTypes.EvtAgentOutputToolCall) {
          parentUpdates.push(message.data.display);
          if (message.data.display.includes("[read] before registration")) replayed.resolve();
          if (message.data.display.includes("[read] complete")) updated.resolve();
        }
        return Result.ok(undefined);
      },
      () => "stop",
    )
  ).unwrap();
  const childHeaders = {
    request_id: "sub:child:1",
    session_id: "sub:channel:1:named:audit",
    request_client: "unknown" as const,
  };
  (
    await f.bus.publish(
      lilacEventTypes.EvtAgentOutputToolCall,
      { toolCallId: "child:read", status: "start", display: "[read] before registration" },
      { headers: childHeaders },
    )
  ).unwrap();
  await bridge.start();
  const parent = bridge.registerParent({ parentRequestId: "parent:redis" });
  try {
    await parent.ready;
    await withBusDeadline(replayed.promise, "replayed child tool activity");
    (
      await f.bus.publish(
        lilacEventTypes.EvtAgentOutputToolCall,
        { toolCallId: "child:read", status: "end", display: "[read] complete", ok: true },
        { headers: childHeaders },
      )
    ).unwrap();
    await withBusDeadline(updated.promise, "live child tool completion");
    expect(parentUpdates.at(-1)).toContain("1/1 done");
    expect(store.transitionRun({ runId: run.runId, from: "queued", to: "running", now: 10 })).toBe(
      true,
    );
    expect(
      store.transitionRun({
        runId: run.runId,
        from: "running",
        to: "succeeded",
        now: 20,
        result: "audit complete",
      }),
    ).toBe(true);
    const version = parent.snapshot().signalVersion;
    const signalled = parent.waitForSignalSince(version);
    const completion = (
      await f.bus.publish(lilacEventTypes.EvtWorkflowResultReady, {
        runId: run.runId,
        revisionId: run.revisionId,
        state: "succeeded",
        summary: "audit complete",
        ts: 20,
      })
    ).unwrap();
    await withBusDeadline(signalled, "parent workflow completion signal");
    await f.waitForCommit(completion.cursor, "evt.workflow");
    expect(parent.listPending()).toMatchObject([
      { runId: run.runId, status: "resolved", finalText: "audit complete" },
    ]);
    await parent.acknowledge([run.runId]);
    expect(parent.listPending()).toEqual([]);
  } finally {
    await parent.close();
    await bridge.stop();
    (await subscription.stop()).unwrap();
    store.close();
    await f.close();
  }
});

it("publishes parent cancellation transitions through Redis", async () => {
  const { store, run } = await createRun("parent:redis-cancel");
  const f = await createRealCoreBusFixture();
  const bridge = new WorkflowLiveParentBridge({
    bus: f.bus,
    blobStore,
    store,
    subscriptionId: "live-parent-redis-cancel",
    unfinishedRequestIds: () => Result.ok([]),
  });
  const received: string[] = [];
  const delivered = Promise.withResolvers<void>();
  const subscription = (
    await f.bus.subscribeTopic(
      "evt.workflow",
      { mode: "fanout", subscriptionId: "parent-cancel-observer", startFrom: "beginning" },
      async (message) => {
        if (
          message.type === lilacEventTypes.EvtWorkflowRunChanged ||
          message.type === lilacEventTypes.EvtWorkflowResultReady
        ) {
          expect(message.data).toMatchObject({ runId: run.runId, state: "cancelled" });
          received.push(message.type);
          if (received.length === 2) delivered.resolve();
        }
        return Result.ok(undefined);
      },
      () => "stop",
    )
  ).unwrap();
  const parent = bridge.registerParent({ parentRequestId: "parent:redis-cancel" });
  try {
    await parent.ready;
    await parent.cancelAll("parent request cancelled");
    await withBusDeadline(delivered.promise, "parent cancellation events");
    expect(received).toEqual([
      lilacEventTypes.EvtWorkflowRunChanged,
      lilacEventTypes.EvtWorkflowResultReady,
    ]);
    expect(store.getRun(run.runId).unwrap()?.state).toBe("cancelled");
    expect(parent.snapshot()).toMatchObject({
      hasPendingCompletions: false,
      hasOutstandingRuns: false,
    });
  } finally {
    await parent.close();
    await bridge.stop();
    (await subscription.stop()).unwrap();
    store.close();
    await f.close();
  }
});
