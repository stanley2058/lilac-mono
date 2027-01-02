import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import {
  BlobAdapterFailure,
  BlobInvalidInput,
  BlobObjectAbsent,
  BlobObjectExpired,
  BlobUploadReservationFailed,
  type BlobStore,
} from "@stanley2058/lilac-blob-storage";
import { lilacEventTypes } from "@stanley2058/lilac-event-bus";
import { Result } from "better-result";
import {
  DurableWorkflowSqliteDriverFailure,
  type DurableWorkflowStore,
} from "../src/durable-workflow-store";
import { writeWorkflowSourceArtifact } from "../src/workflow-artifact-store";
import { canonicalJsonSha256, sha256 } from "../src/workflow-definition";
import type { WorkflowCompletionTarget } from "../src/workflow-domain";
import type { WorkflowEngine } from "../src/workflow-engine";
import { openWorkflowHarness } from "./helpers/workflow-harness";
import { operation, revision } from "./helpers/workflow-records";
import { waitFor } from "./helpers/workflow-wait";
import {
  agentWorkflowSource,
  blobStore,
  cancelledOnAbort,
  claimDispatch,
  createApprovedRun,
  firstOperationId,
  LiveCapturingRawBus,
  persistedAgentInput,
  workflowSource,
} from "./workflow-engine-fixtures";

type AgentDispatcher = NonNullable<
  ConstructorParameters<typeof WorkflowEngine>[0]["dispatchAgentRequest"]
>;

const subagentTarget: WorkflowCompletionTarget = {
  kind: "live_parent",
  parentRequestId: "parent-1",
  parentSessionId: "parent-session",
  parentRequestClient: "discord",
  parentToolCallId: "parent-tool",
  childRequestId: "child-1",
  childSessionId: "child-session",
  profile: "explore",
  sessionName: "child",
  depth: 1,
  reasoning: null,
  fallbackToSurface: false,
  fallbackProgressTarget: null,
  deferredDelivery: true,
};

const answers =
  (output: string): AgentDispatcher =>
  async () => ({ state: "resolved", output, detail: null, usage: null });

function databaseIsFull(): never {
  throw new DurableWorkflowSqliteDriverFailure({
    code: "SQLITE_FULL",
    message: "Durable workflow SQLite operation failed",
  });
}

const unavailable = () =>
  new BlobAdapterFailure({ kind: "unavailable", operation: "test", message: "unavailable" });

/** Fails the first call of one operation. */
function failingBlobStore<K extends "open" | "adopt" | "startStagedUpload">(
  method: K,
  failure: () => Error,
) {
  let failures = 0;
  const failing = new Proxy(blobStore, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      if (key !== method || failures > 0) return value.bind(target);
      return async () => {
        failures += 1;
        return Result.err(failure());
      };
    },
  });
  return { blobStore: failing satisfies BlobStore, failures: () => failures };
}

const endOf = (store: DurableWorkflowStore) => {
  const run = store.getRun("run-1").unwrap();
  return { state: run?.state, result: run?.result, detail: run?.terminalDetail };
};

const hasEnded = (store: DurableWorkflowStore) => (): boolean =>
  !["queued", "running"].includes(endOf(store).state ?? "");

it("does not read the store when shutdown interrupts the dispatch announcement", async () => {
  const raw = new LiveCapturingRawBus();
  await using harness = openWorkflowHarness({ raw });
  const { store } = harness;
  createApprovedRun(store);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const publish = raw.publish.bind(raw);
  spyOn(raw, "publish").mockImplementation(async (message, options) => {
    if (
      message.type === lilacEventTypes.EvtWorkflowOperationChanged &&
      (message.data as { state: string }).state === "dispatched"
    ) {
      entered.resolve();
      await release.promise;
    }
    return publish(message, options);
  });
  const engine = harness.engine({ subscriptionId: "shutdown-during-dispatch" });
  await engine.start();
  await entered.promise;
  const reads = spyOn(store, "getOperation");
  const stopping = engine.stop();
  release.resolve();
  await stopping;
  expect(reads).not.toHaveBeenCalled();
});

it.each([599_999, 600_000, 600_001])(
  "honors the upload deadline after a %i ms pause",
  async (gap) => {
    await using harness = openWorkflowHarness();
    const { store } = harness;
    createApprovedRun(store, "run-1", { maxOutputBytes: 200_000 });
    let attempts = 0;
    let deadline = 0;
    let noticeAttempts = 0;
    const notices: string[] = [];
    const delayed = new Proxy(blobStore, {
      get(target, key) {
        if (key !== "startStagedUpload") {
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (input: Parameters<BlobStore["startStagedUpload"]>[0]) => {
          deadline = input.stagingExpiresAt;
          const clock = spyOn(Date, "now").mockReturnValue(deadline - 600_000 + gap);
          try {
            return target.startStagedUpload(input);
          } finally {
            clock.mockRestore();
          }
        };
      },
    });
    const engine = harness.engine({
      subscriptionId: "expired-artifact",
      retryClock: { now: Date.now, sleep: async () => {} },
      recordDisruption(sessionId, key, text) {
        noticeAttempts++;
        if (gap > 600_000 && noticeAttempts === 1)
          return Result.err(Object.assign(new Error("busy"), { code: "SQLITE_BUSY" }));
        notices.push(`${sessionId} ${key} ${text}`);
        return Result.ok(undefined);
      },
      blobStore: delayed,
      async dispatchAgentRequest() {
        attempts++;
        return {
          state: "resolved",
          output: String(gap).padEnd(70_000, "x"),
          detail: null,
          usage: null,
        };
      },
    });
    await engine.start();
    await waitFor(hasEnded(store));
    expect(attempts).toBe(1);
    expect(store.countActiveRuns()).toBe(0);
    if (gap < 600_000) {
      expect(notices).toHaveLength(0);
      expect(endOf(store).state).toBe("succeeded");
      return;
    }
    const { state, detail } = endOf(store);
    expect(state).toBe("failed");
    expect(detail).toContain("Workflow artifact upload expired");
    expect(detail).toContain(new Date(deadline).toISOString());
    expect(detail).toContain("Check completed steps");
    expect(noticeAttempts).toBe(gap === 600_000 ? 1 : 2);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("channel-1 workflow:run-1:");
    expect(notices[0]).toContain(detail!);
  },
);

it.each([
  ["step", "SQLITE_BUSY", 5],
  ["run", "SQLITE_FULL", 5],
  ["step", "SQLITE_CORRUPT", 1],
] as const)(
  "releases the slot after an expired %s upload when the notice store keeps returning %s",
  async (upload, code, limit) => {
    await using harness = openWorkflowHarness();
    const { store } = harness;
    createApprovedRun(store, "run-1", { maxOutputBytes: 200_000 });
    const deadline = Date.now() - 1;
    const failing = failingBlobStore(
      "startStagedUpload",
      () => new BlobInvalidInput({ message: "Expired", expiredStagingDeadline: deadline }),
    );
    const source =
      upload === "step"
        ? agentWorkflowSource()
        : workflowSource(
            "agent",
            'const text = await agent("inspect", { profile: "explore" }); return text.padEnd(70000, "x");',
          );
    let notices = 0;
    let runs = 0;
    let waited = 0;
    const engine = harness.engine({
      subscriptionId: "expiry-notice",
      retryClock: {
        now: () => waited,
        sleep: async (ms) => {
          waited += ms;
        },
      },
      loadSnapshot: async () => source,
      blobStore: failing.blobStore,
      recordDisruption() {
        notices++;
        return Result.err(Object.assign(new Error("Cannot store notice"), { code }));
      },
      async dispatchAgentRequest() {
        runs++;
        const output = upload === "step" ? code.padEnd(70_000, "x") : code;
        return { state: "resolved", output, detail: null, usage: null };
      },
    });
    await engine.start();
    const ended = hasEnded(store);
    await waitFor(() => ended() || notices > limit);
    expect(notices).toBe(limit);
    expect(waited).toBe(limit === 1 ? 0 : 15_000);
    expect(endOf(store).state).toBe("failed");
    expect(endOf(store).detail).toContain(
      `Workflow artifact upload expired at ${new Date(deadline).toISOString()}`,
    );
    expect(store.countActiveRuns()).toBe(0);
    expect(runs).toBe(1);
  },
);

describe("WorkflowEngine with a temporary failure", () => {
  it.each([
    ["upload", "startStagedUpload", () => new BlobUploadReservationFailed({ message: "busy" })],
    ["adoption", "adopt", unavailable],
    ["read", "open", unavailable],
    ["adoption of an expired upload", "adopt", () => new BlobObjectExpired({ message: "expired" })],
  ] as const)("stores a large answer again after a failed %s", async (_name, method, failure) => {
    await using harness = openWorkflowHarness();
    const { store } = harness;
    createApprovedRun(store, "run-1", { maxOutputBytes: 200_000 });
    const failing = failingBlobStore(method, failure);
    // The memory store is shared, and equal bytes would be there already.
    const large = `${method}${failure().message}`.padEnd(70_000, "x");
    const engine = harness.engine({
      subscriptionId: "blob-write",
      unavailableRetryMs: 1,
      blobStore: failing.blobStore,
      dispatchAgentRequest: answers(large),
    });
    await engine.start();
    await waitFor(hasEnded(store));
    expect(endOf(store)).toMatchObject({ state: "succeeded", detail: "Workflow completed" });
    expect(failing.failures()).toBe(1);
  });

  it("ends a run at once when a stored answer is gone", async () => {
    await using harness = openWorkflowHarness();
    const { store } = harness;
    createApprovedRun(store, "run-1", { maxOutputBytes: 200_000 });
    const source = workflowSource(
      "agent, sleep",
      'const first = await agent("inspect", { profile: "explore" }); await sleep(60000); return first;',
    );
    const first = harness.engine({
      subscriptionId: "blob-gone-first",
      loadSnapshot: async () => source,
      dispatchAgentRequest: answers("gone".padEnd(70_000, "x")),
    });
    await first.start();
    await waitFor(() =>
      store
        .listOperations("run-1")
        .unwrap()
        .some(({ kind, state }) => kind === "wait" && state === "blocked"),
    );
    await first.stop();
    store.releaseClaimsOfEndedProcess();
    const failing = failingBlobStore("open", () => new BlobObjectAbsent({ message: "absent" }));
    const second = harness.engine({
      subscriptionId: "blob-gone-second",
      loadSnapshot: async () => source,
      blobStore: failing.blobStore,
    });
    await second.start();
    await waitFor(hasEnded(store));
    expect(endOf(store)).toMatchObject({
      state: "failed",
      detail: expect.stringContaining("Workflow artifact open-artifact failed"),
    });
  });

  it("starts a run again whose source could not be read", async () => {
    await using harness = openWorkflowHarness();
    const { store } = harness;
    const source = agentWorkflowSource("read the source again");
    const snapshotArtifact = (
      await writeWorkflowSourceArtifact({
        blobStore,
        workflowStore: store,
        source,
        sourceSha256: sha256(source),
        maxBytes: 10_000,
      })
    ).unwrap();
    createApprovedRun(store);
    const stored = store.getRevision(revision().revisionId).unwrap()!;
    spyOn(store, "getRevision").mockReturnValue(Result.ok({ ...stored, snapshotArtifact }));
    const failing = failingBlobStore("open", unavailable);
    const engine = harness.engine({
      subscriptionId: "blob-source",
      unavailableRetryMs: 1,
      loadSnapshot: undefined,
      blobStore: failing.blobStore,
      dispatchAgentRequest: answers("read"),
    });
    await engine.start();
    await waitFor(hasEnded(store));
    expect(endOf(store)).toMatchObject({ state: "succeeded", result: "read" });
    expect(failing.failures()).toBe(1);
  });

  it("starts a run again whose program could not start", async () => {
    await using harness = openWorkflowHarness();
    const { store } = harness;
    createApprovedRun(store);
    const spawn = spyOn(Bun, "spawn").mockImplementationOnce(() => {
      throw Object.assign(new Error("Resource temporarily unavailable"), { code: "EAGAIN" });
    });
    try {
      const engine = harness.engine({
        subscriptionId: "spawn",
        unavailableRetryMs: 1,
        dispatchAgentRequest: answers("started"),
      });
      await engine.start();
      await waitFor(hasEnded(store));
    } finally {
      spawn.mockRestore();
    }
    expect(endOf(store)).toMatchObject({ state: "succeeded", result: "started" });
  });

  it.each([
    "createOperation",
    "getWorkflowRequestDispatchHandoff",
    "authorizeAgentDispatch",
    "terminalizeOperationAndExpireRequest",
    "terminalizeRun",
  ] as const)("does not tell the program that the database refused %s once", async (method) => {
    await using harness = openWorkflowHarness();
    const { store } = harness;
    createApprovedRun(store);
    const refused = spyOn(store, method).mockImplementationOnce(databaseIsFull);
    const engine = harness.engine({
      subscriptionId: `refused-${method}`,
      unavailableRetryMs: 1,
      loadSnapshot: async () =>
        workflowSource(
          "agent",
          'try { return await agent("inspect", { profile: "explore" }); } catch { return "caught"; }',
        ),
      dispatchAgentRequest: answers("found it"),
    });
    await engine.start();
    await waitFor(hasEnded(store));
    expect(endOf(store)).toMatchObject({ state: "succeeded", result: "found it" });
    expect(refused.mock.calls.length).toBeGreaterThan(1);
  });

  it("keeps the place of an agent that still works when the database refused to dispatch it again", async () => {
    await using harness = openWorkflowHarness();
    const { store } = harness;
    createApprovedRun(store);
    const loadSnapshot = async () =>
      workflowSource(
        "agent, parallel",
        'return await parallel([agent("one", { profile: "explore" }), agent("two", { profile: "explore" }), agent("three", { profile: "explore" })]);',
      );
    const first = harness.engine({
      subscriptionId: "place-first",
      loadSnapshot,
      dispatchAgentRequest: ({ signal }) => cancelledOnAbort(signal, "stopped"),
    });
    await first.start();
    const agents = () =>
      store
        .listOperations("run-1")
        .unwrap()
        .filter(({ kind }) => kind === "agent");
    await waitFor(() => agents().length === 3 && store.listDispatchedAgents("run-1").length === 2);
    await first.stop();
    store.releaseClaimsOfEndedProcess();
    const working = store.listDispatchedAgents("run-1");
    expect(working).toHaveLength(2);
    const waiting = agents().find(({ operationId }) => !working.includes(operationId))?.operationId;

    const read = spyOn(store, "getOperation");
    const refused = spyOn(store, "authorizeAgentDispatch").mockImplementationOnce(databaseIsFull);
    const end = Promise.withResolvers<void>();
    const asked: string[] = [];
    const second = harness.engine({
      subscriptionId: "place-second",
      unavailableRetryMs: 1,
      loadSnapshot,
      // The database refuses the dispatch only once the third agent waits for a place.
      resolveAgentFallbacks: async () => {
        await waitFor(() => read.mock.calls.some(([, operationId]) => operationId === waiting));
        return [];
      },
      dispatchAgentRequest: async ({ operation, signal }) => {
        if (signal.aborted)
          return { state: "cancelled", output: "", detail: "launch ended", usage: null };
        asked.push(operation.operationId);
        await Promise.race([cancelledOnAbort(signal, "launch ended"), end.promise]);
        return { state: "resolved", output: "done", detail: null, usage: null };
      },
    });
    await second.start();
    await waitFor(() => refused.mock.calls.length > 2 && working.every((id) => asked.includes(id)));
    expect(store.listDispatchedAgents("run-1").toSorted()).toEqual(working.toSorted());
    end.resolve();
    await waitFor(hasEnded(store));
    expect(endOf(store)).toMatchObject({ state: "succeeded", result: ["done", "done", "done"] });
  });

  it("goes on when the database refuses to note that a cancel was sent", async () => {
    await using harness = openWorkflowHarness();
    const { store } = harness;
    createApprovedRun(store);
    const first = harness.engine({
      subscriptionId: "cancel-first",
      dispatchAgentRequest: ({ signal }) => cancelledOnAbort(signal, "stopped"),
    });
    await first.start();
    await waitFor(() => store.listDispatchedAgents("run-1").length === 1);
    await first.stop();
    store.cancelRunAndChildren({ runId: "run-1", now: Date.now(), detail: "cancelled" });
    expect(store.pendingCancellations()).toHaveLength(1);
    const refused = spyOn(store, "completeCancellation").mockImplementationOnce(databaseIsFull);
    const fatal: Error[] = [];
    const second = harness.engine({
      subscriptionId: "cancel-second",
      reportFatalError: (error) => fatal.push(error),
    });
    await second.start();
    await waitFor(() => store.pendingCancellations().length === 0);
    expect(refused.mock.calls.length).toBeGreaterThan(1);
    expect(fatal).toEqual([]);
  });

  it("starts a run again while its clock has gone back", async () => {
    await using harness = openWorkflowHarness();
    const { store } = harness;
    createApprovedRun(store);
    let now = 10_000_000;
    spyOn(store, "terminalizeRun").mockImplementationOnce(() => {
      now = 5_000_000;
      return databaseIsFull();
    });
    const engine = harness.engine({
      subscriptionId: "clock-back",
      unavailableRetryMs: 1,
      now: () => now,
      dispatchAgentRequest: answers("done"),
    });
    await engine.start();
    await waitFor(hasEnded(store));
    expect(endOf(store)).toMatchObject({ state: "succeeded", result: "done" });
  });

  it("reads the receipt of an agent again when the database refused it", async () => {
    await using harness = openWorkflowHarness({ raw: new LiveCapturingRawBus() });
    const { store } = harness;
    createApprovedRun(store);
    const engine = harness.engine({
      subscriptionId: "refused-receipt",
      unavailableRetryMs: 1,
      receiptPollMs: 5,
    });
    await engine.start();
    const requestId = () => store.listOperations("run-1").unwrap()[0]?.requestId ?? "";
    const dispatch = () =>
      store.getWorkflowRequestDispatchHandoff({
        requestId: requestId(),
        runId: "run-1",
        operationId: firstOperationId(agentWorkflowSource()),
      });
    await waitFor(() => requestId() !== "" && dispatch().status === "sent");
    const sent = dispatch();
    if (sent.status !== "sent") throw new Error(`The request is ${sent.status}`);
    const owner = { requestId: requestId(), dispatchEpoch: sent.dispatchEpoch, ownerId: "runner" };
    expect(store.claimWorkflowRequest({ ...owner, now: Date.now() })).toBe(true);
    spyOn(store, "getWorkflowRequestTerminalReceipt").mockImplementationOnce(() =>
      Result.err(new DurableWorkflowSqliteDriverFailure({ code: "SQLITE_IOERR", message: "io" })),
    );
    store.recordWorkflowRequestTerminal({
      ...owner,
      runId: "run-1",
      operationId: firstOperationId(agentWorkflowSource()),
      state: "resolved",
      output: "read again",
      now: Date.now(),
    });
    await waitFor(hasEnded(store));
    expect(endOf(store)).toMatchObject({ state: "succeeded", result: "read again" });
  });

  it("goes on when the database refuses the tick of a start or of a wake", async () => {
    await using harness = openWorkflowHarness({ raw: new LiveCapturingRawBus() });
    const { store, bus } = harness;
    const refuseTick = () =>
      spyOn(store, "listRunsWithExpiredClaims").mockImplementationOnce(databaseIsFull);
    refuseTick();
    const engine = harness.engine({ subscriptionId: "refused-tick", pollMs: 1_000_000 });
    await engine.start();
    const refused = refuseTick();
    const published = await bus.publish(lilacEventTypes.EvtWorkflowProgressRequested, {
      runId: "missing-run",
      revisionId: "missing-revision",
      reason: "operation_changed",
      ts: 1,
    });
    expect(published.isOk()).toBe(true);
    expect(refused).toHaveBeenCalled();
  });

  it.each(["resolved", "failed", "cancelled"] as const)(
    "fails a subagent that %s without a receipt, so that its parent hears of it",
    async (state) => {
      await using harness = openWorkflowHarness();
      const { store } = harness;
      createApprovedRun(store, "run-1", { completionTarget: subagentTarget });
      const engine = harness.engine({
        subscriptionId: `in-doubt-${state}`,
        dispatchAgentRequest: async () => ({
          state,
          output: "",
          detail: "the agent ended",
          usage: null,
          source: "terminal_without_receipt",
        }),
      });
      await engine.start();
      await waitFor(hasEnded(store));
      expect(endOf(store)).toMatchObject({ state: "failed" });
      expect(store.getManualReconciliationDetail("run-1").unwrap()).toBeNull();
    },
  );
});

describe("DurableWorkflowStore that cannot be read", () => {
  it.each([
    "countOperations",
    "summarizeMeaningfulOperations",
    "getManualReconciliationDetail",
  ] as const)("returns the failure of %s", async (method) => {
    await using harness = openWorkflowHarness();
    const { store, dbPath } = harness;
    createApprovedRun(store);
    const other = new Database(dbPath);
    other.run("ALTER TABLE workflow_operations RENAME TO unreadable");
    other.close();
    const caller = Result.gen(function* () {
      return Result.ok(yield* store[method]("run-1"));
    });
    expect(caller).toMatchObject({
      status: "error",
      error: { _tag: "DurableWorkflowSqliteDriverFailure" },
    });
  });
});

describe("DurableWorkflowStore while another process writes", () => {
  it("keeps claims that it cannot refresh, and stores the end of a request afterwards", async () => {
    await using harness = openWorkflowHarness();
    const { store, dbPath } = harness;
    createApprovedRun(store);
    store.tryClaimRun({ runId: "run-1", claimerId: "engine", now: 2 });
    const input = persistedAgentInput("inspect");
    store.createOperation(
      {
        ...operation("run-1", "agent-1"),
        input,
        inputSha256: canonicalJsonSha256(input),
        state: "queued",
        requestId: null,
      },
      "engine",
    );
    const requestId = "request-1";
    const dispatch: Parameters<AgentDispatcher>[0]["policy"] = {
      runId: "run-1",
      operationId: "agent-1",
      dispatchEpoch: "epoch-1",
      profile: "explore",
      model: null,
      reasoning: null,
      resolvedModelRequest: {
        spec: "provider/model",
        provider: "provider",
        modelId: "model",
        reasoningDisplay: "simple",
      },
      cwd: process.cwd(),
      originSession: {
        requestId: "origin-1",
        sessionId: "channel-1",
        client: "discord",
        userId: "user-1",
      },
    };
    expect(
      store.authorizeAgentDispatch({
        requestId,
        runId: "run-1",
        operationId: "agent-1",
        runOwnerId: "engine",
        sessionId: "session-1",
        platform: "unknown",
        policy: dispatch,
        now: 3,
      }),
    ).toMatchObject({ state: "dispatched" });
    const owned = claimDispatch(
      store,
      {
        requestId,
        dispatchEpoch: "epoch-1",
        run: store.getRun("run-1").unwrap()!,
        operation: store.getOperation("run-1", "agent-1").unwrap()!,
      } as Parameters<AgentDispatcher>[0],
      "runner",
      4,
    );
    store["db"].run("PRAGMA busy_timeout = 0");
    const other = new Database(dbPath);
    other.run("BEGIN IMMEDIATE");
    expect(store.refreshRunClaim("run-1", "engine", 5)).toBe(true);
    expect(store.refreshWorkflowRequestClaim(requestId, "runner", 5)).toBe(true);
    const end = { ...owned, ownerId: "runner", state: "resolved", output: "done", now: 6 } as const;
    expect(() => store.recordWorkflowRequestTerminal(end)).toThrow();
    const recorded = store.recordWorkflowRequestEnd(end, 1);
    other.run("ROLLBACK");
    other.close();
    expect(await recorded).toBe(true);
    expect(store.getWorkflowRequestTerminalReceipt(requestId).unwrap()?.output).toBe("done");
    expect(store.refreshRunClaim("run-1", "somebody else", 7)).toBe(false);
  });
});
