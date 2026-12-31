import { afterEach, expect, it, spyOn } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import type { ToolSet } from "ai";
import { AiSdkPiAgent, type AiSdkPiAgentOptions } from "@stanley2058/lilac-agent";
import {
  createLilacBus,
  lilacEventTypes,
  type LilacMessageForTopic,
} from "@stanley2058/lilac-event-bus";
import {
  parseCoreConfigV1ToUniversal,
  parseCoreConfigV3ToUniversal,
  toDurableResolvedModelPlan,
} from "@stanley2058/lilac-utils";

import { createCoreToolPluginManager } from "../../src/plugins";
import {
  resolveAgentRunModel,
  startBusAgentRunner,
} from "../../src/surface/bridge/bus-agent-runner";
import { createOrchestrateTool } from "../../src/tools/orchestrate";
import { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import { Result } from "better-result";
import { WorkflowEngine } from "@stanley2058/lilac-workflow/workflow-engine";
import { WorkflowSubagentDispatcher } from "@stanley2058/lilac-workflow/workflow-subagent-dispatcher";
import { createInMemoryDeliveryBus } from "../../../../packages/event-bus/tests/helpers/in-memory-delivery-bus";
import { createWorkflowTestBlobStore } from "../../../../packages/workflow/tests/workflow-test-blob-store";
import { migratedWorkflowDb } from "../../../../packages/workflow/tests/helpers/migrated-workflow-db";

const blobStore = await createWorkflowTestBlobStore();
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

function textStep(text: string) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "text-start" as const, id: "text" },
        { type: "text-delta" as const, id: "text", delta: text },
        { type: "text-end" as const, id: "text" },
        {
          type: "finish" as const,
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage: {
            inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 0, text: 0, reasoning: 0 },
          },
        },
      ],
    }),
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the subagent");
    // test-wait-justification: polls durable workflow state written by the engine's own worker loop
    await Bun.sleep(10);
  }
}

/** A running "audit" subagent whose first answer waits for `releaseFirst`. */
async function startAuditSubagent(input: { followUpAnswer: string; idleTimeoutMs: number }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-subagent-steer-"));
  roots.push(root);
  const projectRoot = path.join(root, "project");
  const dataDir = path.join(root, "data");
  await fs.mkdir(projectRoot, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });
  const store = new DurableWorkflowStore(migratedWorkflowDb(path.join(root, "workflow.sqlite")));
  const bus = createLilacBus(createInMemoryDeliveryBus());
  const config = parseCoreConfigV1ToUniversal({});
  config.models.main = { model: "openai/subagent-steer" };
  const pluginManager = createCoreToolPluginManager({ runtime: { config }, dataDir });
  const initialized = await pluginManager.init();
  if (initialized.status === "error") throw initialized.error;

  const firstCall = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const prompts: string[] = [];
  const dispatcher = await WorkflowSubagentDispatcher.create({ store, blobStore, dataDir });
  const runner = await startBusAgentRunner({
    bus,
    blobStore,
    subscriptionId: "subagent-steer-runner",
    config,
    pluginManager,
    durableWorkflowStore: store,
    workflowSubagentDispatcher: dispatcher,
    reportFatalPanic: (panic) => {
      throw panic;
    },
    issueControlCapability: () => ({ capability: "subagent-steer", principal: null }),
    createAgent: (options: AiSdkPiAgentOptions<ToolSet>) =>
      new AiSdkPiAgent({
        ...options,
        model: new MockLanguageModelV4({
          modelId: "subagent-steer",
          doStream: async ({ prompt }) => {
            prompts.push(JSON.stringify(prompt));
            if (prompts.length === 1) {
              firstCall.resolve();
              await releaseFirst.promise;
              return textStep("Looking.");
            }
            return textStep(input.followUpAnswer);
          },
        }),
      }),
  });
  const engine = new WorkflowEngine({
    bus,
    store,
    blobStore,
    dataDir,
    subscriptionId: "subagent-steer-engine",
    pollMs: 5,
    validateAgentSelection: ({ profile, model, reasoning }) => {
      const resolved = resolveAgentRunModel({
        cfg: config,
        runProfile: profile,
        ...(model ? { requestModelOverride: model } : {}),
        ...(reasoning ? { reasoningOverride: reasoning } : {}),
      });
      return {
        model: resolved.head.spec,
        reasoning: resolved.head.reasoning ?? null,
        request: toDurableResolvedModelPlan(resolved, config.agent.reasoningDisplay),
      };
    },
  });
  await engine.start();
  const handle = await dispatcher.delegate({
    mode: "deferred",
    profile: "full",
    sessionName: "audit",
    stableNamedContinuation: true,
    task: "Audit the login flow",
    idleTimeoutMs: input.idleTimeoutMs,
    depth: 1,
    parentRequestId: "parent:1",
    parentSessionId: "channel:1",
    parentToolCallId: "tool:delegate",
    childRequestId: "sub:child:1",
    childSessionId: "sub:channel:1:named:audit",
    projectRoot,
    fallbackSurface: { platform: "discord", userId: "user-1", sessionId: "channel:1" },
  });
  await firstCall.promise;

  const tool = createOrchestrateTool({
    config: parseCoreConfigV3ToUniversal({ configVersion: 3 }),
    cwd: projectRoot,
    runProfile: "primary",
    idleTimeoutMs: input.idleTimeoutMs,
    maxDepth: 1,
    workflows: store,
    bus,
    liveSubagents: () => runner,
    delegate: (registration) =>
      dispatcher.delegate({
        ...registration,
        projectRoot,
        fallbackSurface: { platform: "discord", userId: "user-1", sessionId: "channel:1" },
      }),
    requestContext: {
      requestId: "parent:1",
      sessionId: "channel:1",
      requestClient: "discord",
      subagentDepth: 0,
      subagentProfile: "primary",
    },
  });
  return {
    bus,
    store,
    prompts,
    projectRoot,
    runId: handle.runId,
    releaseFirst: () => releaseFirst.resolve(),
    send: async (args: { message: string; mode?: "queue" }) =>
      (await tool.execute!(
        { action: "send", ref: handle.runId, ...args } as never,
        { toolCallId: `tool:${crypto.randomUUID()}`, messages: [] } as never,
      )) as { disposition: string; runId: string },
    async [Symbol.asyncDispose]() {
      releaseFirst.resolve();
      await engine.stop();
      await runner.stop();
      await pluginManager.destroy();
      await bus.close();
      store.close();
    },
  };
}

function steerLate(bus: ReturnType<typeof createLilacBus>, requestId: string) {
  return bus.publish(
    lilacEventTypes.CmdRequestMessage,
    {
      requestDeliveryId: crypto.randomUUID(),
      queue: "steer",
      messages: [{ role: "user", content: "And the logout flow" }],
      raw: {
        requiresActive: true,
        autoFollowUp: { parentRequestId: "parent:2", parentToolCallId: "tool:late-steer" },
        subagent: { profile: "full", depth: 1 },
      },
    },
    {
      headers: {
        request_id: requestId,
        session_id: "sub:channel:1:named:audit",
        request_client: "unknown",
      },
    },
  );
}

it("steers a running subagent, and sends an automatic steer that misses it as a follow-up", async () => {
  await using subagent = await startAuditSubagent({
    followUpAnswer: "Checked the cookies too.",
    idleTimeoutMs: 10_000,
  });
  const { bus, store, prompts, runId } = subagent;
  const sent = await subagent.send({ message: "Also check the session cookies" });
  expect(sent.disposition).toBe("steered");

  subagent.releaseFirst();
  await waitFor(() => store.getRun(runId).unwrap()?.state === "succeeded");
  expect(prompts.at(-1)).toContain("Also check the session cookies");
  expect(store.getRun(runId).unwrap()?.result).toContain("Checked the cookies too.");

  const ended = store
    .listOperations(runId)
    .unwrap()
    .find((operation) => operation.kind === "agent");
  await steerLate(bus, ended!.requestId!);
  const followUp = () =>
    store
      .listSubagentRuns("channel:1")
      .unwrap()
      .find((run) => run.runId !== runId);
  await waitFor(() => followUp()?.state === "succeeded");
  expect(followUp()?.completionTarget).toMatchObject({
    kind: "live_parent",
    parentRequestId: "parent:2",
    parentToolCallId: "tool:late-steer",
    childSessionId: "sub:channel:1:named:audit",
    sessionName: "audit",
  });
  expect(prompts.at(-1)).toContain("And the logout flow");
}, 20_000);

it("continues a missed steer after the store has failed once", async () => {
  await using subagent = await startAuditSubagent({
    followUpAnswer: "Checked.",
    idleTimeoutMs: 10_000,
  });
  const { bus, store, prompts, runId } = subagent;
  subagent.releaseFirst();
  await waitFor(() => store.getRun(runId).unwrap()?.state === "succeeded");
  const [ended] = store.listOperations(runId).unwrap();
  using failed = spyOn(store, "getOperationByRequestId").mockReturnValueOnce(
    Result.err(new Error("database is locked") as never),
  );
  await steerLate(bus, ended!.requestId!);
  await waitFor(() => prompts.at(-1)!.includes("And the logout flow"));
  expect(failed).toHaveBeenCalled();
}, 20_000);

it("tells the sender of a steer that no run of the subagent can read", async () => {
  await using subagent = await startAuditSubagent({ followUpAnswer: "", idleTimeoutMs: 10_000 });
  const { bus, store, projectRoot, runId } = subagent;
  subagent.releaseFirst();
  await waitFor(() => store.getRun(runId).unwrap()?.state === "succeeded");
  const [ended] = store.listOperations(runId).unwrap();
  await fs.rm(projectRoot, { recursive: true });
  await steerLate(bus, ended!.requestId!);
  const reports = () => store.listPendingLiveParentCompletions("parent:2").unwrap();
  await waitFor(() => reports().length === 1);
  expect(reports()[0]).toMatchObject({
    state: "failed",
    completionTarget: { parentToolCallId: "tool:late-steer" },
  });
  expect(reports()[0]?.terminalDetail).toContain("And the logout flow");
}, 20_000);

it("runs a queued follow-up after a long child, also when it was paused or timed while it waited", async () => {
  const idleTimeoutMs = 7_654;
  const idleTimers: Array<() => void> = [];
  const schedule = globalThis.setTimeout;
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(
    Object.assign((callback: () => void, delay?: number) => {
      if (delay === idleTimeoutMs) idleTimers.push(callback);
      return schedule(callback, delay);
    }, schedule),
  );
  await using _timers = { [Symbol.asyncDispose]: async () => timers.mockRestore() };
  await using subagent = await startAuditSubagent({
    followUpAnswer: "Wrote the report.",
    idleTimeoutMs,
  });
  const { bus, store, prompts, runId } = subagent;
  const lifecycle: LilacMessageForTopic<"evt.request">[] = [];
  const observed = await bus.subscribeTopic(
    "evt.request",
    { mode: "tail", offset: { type: "now" } },
    async (message) => {
      lifecycle.push(message);
      return Result.ok(undefined);
    },
    () => "commit",
  );
  expect(observed.isOk()).toBe(true);
  const countOf = (state: string) =>
    lifecycle.filter(
      (message) =>
        message.type === lilacEventTypes.EvtRequestLifecycleChanged && message.data.state === state,
    ).length;
  const stateOf = (id: string) => store.getRun(id).unwrap()?.state;

  const report = await subagent.send({ message: "Then write the report", mode: "queue" });
  await waitFor(() => countOf("queued") === 1);
  idleTimers.at(-1)!();

  const now = Date.now();
  store.pauseRunAndChildren({ runId: report.runId, now, detail: "paused" });
  await waitFor(() => countOf("cancelled") === 1);
  expect(store.transitionRun({ runId: report.runId, from: "paused", to: "queued", now })).toBe(
    true,
  );
  await waitFor(() => countOf("queued") === 2);
  idleTimers.at(-1)!();

  const unwanted = await subagent.send({ message: "Then mail it", mode: "queue" });
  await waitFor(() => countOf("queued") === 3);
  store.cancelRunAndChildren({ runId: unwanted.runId, now, detail: "cancelled" });
  await waitFor(() => countOf("cancelled") === 2);

  subagent.releaseFirst();
  await waitFor(() => stateOf(report.runId) === "succeeded");
  expect(stateOf(runId)).toBe("succeeded");
  expect(stateOf(unwanted.runId)).toBe("cancelled");
  expect(prompts).toHaveLength(2);
  expect(prompts.at(-1)).toContain("Then write the report");
  expect(store.countActiveRuns()).toBe(0);
}, 20_000);
