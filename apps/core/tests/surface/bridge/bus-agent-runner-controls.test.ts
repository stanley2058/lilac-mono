import { describe, expect, it } from "bun:test";
import { type ModelMessage, type ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { AiSdkPiAgent } from "@stanley2058/lilac-agent";
import { applyToRunningAgent } from "../../../src/surface/bridge/bus-agent-runner/controls";
import type {
  Enqueued,
  SessionQueue,
} from "../../../src/surface/bridge/bus-agent-runner/session-queue";
import { level1TextStep } from "./bus-agent-runner-test-support";

function countingAgent() {
  const calls = { count: 0 };
  const agent = new AiSdkPiAgent({
    system: "test",
    tools: {},
    model: new MockLanguageModelV4({
      modelId: "controls",
      doStream: async () => {
        calls.count += 1;
        return level1TextStep("done");
      },
    }),
  });
  return { agent, calls };
}

/** An agent whose model says nothing until it is told to stop. */
function workingAgent() {
  const asked = Promise.withResolvers<AbortSignal>();
  const agent = new AiSdkPiAgent({
    system: "test",
    tools: {},
    model: new MockLanguageModelV4({
      modelId: "controls",
      doStream: async ({ abortSignal }) => {
        const stopped = Promise.withResolvers<never>();
        abortSignal!.addEventListener("abort", () => stopped.reject(abortSignal!.reason));
        asked.resolve(abortSignal!);
        return await stopped.promise;
      },
    }),
  });
  return { agent, asked: asked.promise };
}

/** Applies the controls of one session, each after those before it, as the runner does. */
function sessionControls(agent: AiSdkPiAgent<ToolSet>, activeRun: SessionQueue["activeRun"]) {
  let settled = Promise.resolve();
  const order = (operation: () => Promise<void>): void => {
    settled = settled.then(operation).catch(() => undefined);
  };
  const apply = (entry: Enqueued) =>
    applyToRunningAgent(agent, entry, new Set(), activeRun, () => undefined, order, {
      isCurrent: () => true,
      acceptsInput: () => true,
      dropEnded: async () => undefined,
    });
  return { apply, settled: () => settled };
}

const CANCEL = { ...controlEntry("interrupt", ""), raw: { cancel: true } } as Enqueued;

function controlEntry(queue: Enqueued["queue"], text: string): Enqueued {
  return {
    requestId: "request",
    queue,
    messages: [{ role: "user", content: text }],
    storedMessages: [{ role: "user", content: text }],
    raw: undefined,
  } as unknown as Enqueued;
}

function fakeActiveRun(
  materializeStoredMessages: (() => Promise<ModelMessage[]>) | null,
): SessionQueue["activeRun"] {
  return {
    flushOutput: () => undefined,
    materializeStoredMessages,
    rememberStoredMessages: () => undefined,
    setCurrentTurnContext: () => undefined,
    notifyWaiters: () => undefined,
    runProfile: "subagent",
    cancelled: Promise.withResolvers(),
  } as unknown as SessionQueue["activeRun"];
}

describe("applyToRunningAgent", () => {
  it("leaves the agent alone when its run ends while the control's messages load", async () => {
    const { agent, calls } = countingAgent();
    const materializing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let current = true;
    const retained: string[] = [];
    const applied = applyToRunningAgent(
      agent,
      controlEntry("steer", "late steer"),
      new Set(),
      fakeActiveRun(async () => {
        materializing.resolve(undefined);
        await release.promise;
        return [{ role: "user", content: "late steer" }];
      }),
      (checkpoint) => retained.push(checkpoint.kind),
      (operation) => void operation(),
      { isCurrent: () => current, acceptsInput: () => true, dropEnded: async () => undefined },
    );
    await materializing.promise;
    current = false;
    release.resolve(undefined);

    const outcome = await applied;
    await agent.waitForIdle();
    expect(calls.count).toBe(0);
    expect(retained).toEqual([]);
    expect(outcome).toBe("target-ended");
  });

  it("routes input away from a finalizing run but still applies a cancel", async () => {
    const { agent, calls } = countingAgent();
    const cancelled = new Set<string>();
    const target = {
      isCurrent: () => true,
      acceptsInput: () => false,
      dropEnded: async () => undefined,
    };
    const apply = (entry: Enqueued) =>
      applyToRunningAgent(
        agent,
        entry,
        cancelled,
        fakeActiveRun(null),
        () => undefined,
        (operation) => void operation(),
        target,
      );

    const steered = await apply(controlEntry("steer", "late steer"));
    const cancel = { ...controlEntry("interrupt", ""), raw: { cancel: true } } as Enqueued;
    const cancelOutcome = await apply(cancel);
    await agent.waitForIdle();

    expect(steered).toBe("target-ended");
    expect(calls.count).toBe(0);
    expect(cancelOutcome).toBe("applied");
    expect([...cancelled]).toEqual(["request"]);
  });

  it("drops a deferred idle interrupt whose run ended before it ran", async () => {
    const { agent, calls } = countingAgent();
    let current = true;
    let dropped = 0;
    const retained: string[] = [];
    const pending: { operation?: () => Promise<void> } = {};
    const applied = await applyToRunningAgent(
      agent,
      controlEntry("interrupt", "late interrupt"),
      new Set(),
      fakeActiveRun(null),
      (checkpoint) => retained.push(checkpoint.kind),
      (operation) => {
        pending.operation = operation;
      },
      {
        isCurrent: () => current,
        acceptsInput: () => true,
        dropEnded: async () => {
          dropped += 1;
        },
      },
    );
    current = false;
    expect(pending.operation).toBeDefined();
    await pending.operation?.();
    await agent.waitForIdle();

    expect(calls.count).toBe(0);
    expect(retained).toEqual([]);
    expect(dropped).toBe(1);
    expect(applied).toBe("applied");
  });

  it.each(["steer", "followUp", "interrupt"] as const)(
    "does not count a %s as read when it starts an idle agent",
    async (queue) => {
      const { agent, calls } = countingAgent();
      const retained: string[] = [];
      let callsAtRetention = -1;
      await applyToRunningAgent(
        agent,
        controlEntry(queue, "news"),
        new Set(),
        fakeActiveRun(null),
        (checkpoint) => {
          retained.push(checkpoint.kind);
          callsAtRetention = calls.count;
        },
        (operation) => void operation(),
        { isCurrent: () => true, acceptsInput: () => true, dropEnded: async () => undefined },
      );
      await agent.waitForIdle();
      expect(calls.count).toBe(1);
      expect(callsAtRetention).toBe(0);
      expect(retained).toEqual(["prompted"]);
    },
  );

  it("steers with an idle interrupt when another input started the agent first", async () => {
    const { agent, calls } = countingAgent();
    const retained: string[] = [];
    const pending: { operation?: () => Promise<void> } = {};
    const apply = (queue: Enqueued["queue"]) =>
      applyToRunningAgent(
        agent,
        controlEntry(queue, queue),
        new Set(),
        fakeActiveRun(null),
        (checkpoint) => retained.push(checkpoint.kind),
        (operation) => {
          pending.operation = operation;
        },
        { isCurrent: () => true, acceptsInput: () => true, dropEnded: async () => undefined },
      );
    await apply("interrupt");
    await apply("steer");
    await pending.operation?.();
    await agent.waitForIdle();

    expect(retained).toEqual(["prompted", "queued"]);
    expect(calls.count).toBeGreaterThan(0);
    expect(agent.state.messages.filter(({ role }) => role === "user")).toHaveLength(2);
  });

  it("lets later controls through while the turn of an idle interrupt goes on", async () => {
    const { agent, asked } = workingAgent();
    const controls = sessionControls(agent, fakeActiveRun(null));
    await controls.apply(controlEntry("interrupt", "do this"));
    await asked;
    await controls.settled();

    expect(agent.state.isStreaming).toBe(true);
    agent.cancel();
    await agent.waitForIdle();
  });

  it("stops the agent at a cancel while an earlier control still settles", async () => {
    const { agent, asked } = workingAgent();
    const activeRun = fakeActiveRun(null);
    const running = agent.prompt("work");
    const signal = await asked;
    const earlier = Promise.withResolvers<void>();
    await applyToRunningAgent(
      agent,
      CANCEL,
      new Set(),
      activeRun,
      () => undefined,
      (operation) => void earlier.promise.then(operation),
      { isCurrent: () => true, acceptsInput: () => true, dropEnded: async () => undefined },
    );

    expect(signal.aborted).toBe(true);
    await running;
    earlier.resolve();
  });

  it("stops the agent at a cancel when its children cannot be ended", async () => {
    const { agent, asked } = workingAgent();
    const activeRun = Object.assign(fakeActiveRun(null)!, {
      liveParent: {
        snapshot: () => ({ hasPendingCompletions: false }),
        cancelAll: async () => Promise.reject(new Error("the store is full")),
      },
    });
    const controls = sessionControls(agent, activeRun);
    const running = agent.prompt("work");
    const signal = await asked;
    await controls.apply(CANCEL);
    await controls.settled();

    expect(signal.aborted).toBe(true);
    await running;
  });
});
