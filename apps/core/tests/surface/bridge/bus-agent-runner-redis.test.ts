import { describe, expect, it } from "bun:test";
import { AiSdkPiAgent } from "@stanley2058/lilac-agent";
import { lilacEventTypes, outReqTopic } from "@stanley2058/lilac-event-bus";
import { parseCoreConfigV2ToUniversal } from "@stanley2058/lilac-utils";
import { MockLanguageModelV4 } from "ai/test";
import { Result } from "better-result";
import {
  createRealCoreBusFixture,
  withBusDeadline,
} from "../../../../../packages/request-delivery/tests/helpers/real-core-bus";
import {
  FICTIONAL_OPENAI_MODELS,
  corePrimaryTestPluginManager,
  level1TestToolset,
  level1TextStep,
  observeRequestLifecycle,
  startBusAgentRunner,
} from "./bus-agent-runner-test-support";

type Transport = Awaited<ReturnType<typeof createRealCoreBusFixture>>;

async function fixture(
  model: MockLanguageModelV4,
  toolset = level1TestToolset(),
  beforeStart?: (transport: Transport) => Promise<void>,
) {
  const transport = await createRealCoreBusFixture();
  await beforeStart?.(transport);
  const config = parseCoreConfigV2ToUniversal({});
  config.models.main = { model: "openai/redis-contract" };
  config.models.capability = FICTIONAL_OPENAI_MODELS;
  config.agent.retry = { enabled: false, maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 };
  const pluginManager = corePrimaryTestPluginManager(undefined, toolset);
  const runner = await startBusAgentRunner({
    bus: transport.bus,
    blobStore: transport.blobs,
    requestDelivery: transport.coordinator,
    subscriptionId: "runner-contract",
    config,
    pluginManager,
    cwd: transport.directory,
    reportFatalPanic: (panic) => {
      throw panic;
    },
    issueControlCapability: () => ({ capability: "synthetic", principal: null }),
    createAgent: (options) => new AiSdkPiAgent({ ...options, model }),
  });
  const observations: Array<{ stop(): Promise<void> }> = [];
  async function observe(requestId: string) {
    const lifecycle = await observeRequestLifecycle(transport.bus, requestId);
    observations.push(lifecycle);
    const output = Promise.withResolvers<string>();
    const deltas: string[] = [];
    const subscription = (
      await transport.bus.subscribeTopic(
        outReqTopic(requestId),
        { mode: "tail", offset: { type: "begin" } },
        async (message) => {
          if (message.type === lilacEventTypes.EvtAgentOutputDeltaText)
            deltas.push(message.data.delta);
          if (message.type === lilacEventTypes.EvtAgentOutputResponseText)
            output.resolve(message.data.finalText);
          return Result.ok(undefined);
        },
        () => "dead-letter",
      )
    ).unwrap();
    observations.push({
      stop: async () => {
        (await subscription.stop()).unwrap();
      },
    });
    return { lifecycle, output: output.promise, deltas };
  }
  async function publish(
    requestId: string,
    options: {
      deliveryId?: string;
      queue?: "prompt" | "interrupt" | "followUp" | "steer";
      raw?: unknown;
      text?: string;
    } = {},
  ) {
    const deliveryId = options.deliveryId ?? crypto.randomUUID();
    const receipt = (
      await transport.bus.publish(
        lilacEventTypes.CmdRequestMessage,
        {
          requestDeliveryId: deliveryId,
          queue: options.queue ?? "prompt",
          messages: [{ role: "user", content: options.text ?? "Synthetic request" }],
          ...(options.raw === undefined ? {} : { raw: options.raw }),
        },
        {
          headers: { request_id: requestId, session_id: "redis-session", request_client: "github" },
        },
      )
    ).unwrap();
    return { deliveryId, receipt };
  }
  async function close() {
    await runner.stop();
    for (const observation of observations.reverse()) await observation.stop();
    (await pluginManager.destroy()).unwrap();
    await transport.close();
  }
  return { ...transport, runner, observe, publish, close };
}

describe("runner contracts through Redis", () => {
  it("answers a request that came before its first subscription", async () => {
    const model = new MockLanguageModelV4({ doStream: async () => level1TextStep("early answer") });
    const f = await fixture(model, undefined, async ({ bus }) => {
      const published = await bus.publish(
        lilacEventTypes.CmdRequestMessage,
        {
          requestDeliveryId: crypto.randomUUID(),
          queue: "prompt",
          messages: [{ role: "user", content: "Synthetic request" }],
        },
        {
          headers: {
            request_id: "request-early",
            session_id: "redis-session",
            request_client: "github",
          },
        },
      );
      published.unwrap();
    });
    try {
      const observed = await f.observe("request-early");
      expect(await withBusDeadline(observed.output, "early output")).toBe("early answer");
      await withBusDeadline(f.runner.waitForIdle(), "runner idle");
    } finally {
      await f.close();
    }
  }, 15_000);

  it("queues another prompt while a session is running and executes it after the first settles", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const f = await fixture(
      new MockLanguageModelV4({
        doStream: async () => {
          calls += 1;
          if (calls === 1) {
            started.resolve();
            await release.promise;
          }
          return level1TextStep(`answer ${calls}`);
        },
      }),
    );
    try {
      const first = await f.observe("request-first");
      const second = await f.observe("request-second");
      await f.publish("request-first");
      await withBusDeadline(started.promise, "first model call");
      await f.publish("request-second");
      expect(await withBusDeadline(second.lifecycle.first, "queued lifecycle")).toBe("queued");
      expect(calls).toBe(1);
      release.resolve();
      expect(await withBusDeadline(first.lifecycle.terminal, "first resolved")).toBe("resolved");
      expect(await withBusDeadline(second.lifecycle.terminal, "second resolved")).toBe("resolved");
      expect(await withBusDeadline(second.output, "second output")).toBe("answer 2");
      expect(second.lifecycle.states).toEqual(["queued", "running", "resolved"]);
    } finally {
      release.resolve();
      await f.close();
    }
  }, 15_000);

  it("consumes a durable prompt, delivers streamed and final output, and deduplicates redelivery", async () => {
    let calls = 0;
    const f = await fixture(
      new MockLanguageModelV4({
        doStream: async () => {
          calls += 1;
          return level1TextStep("Redis response");
        },
      }),
    );
    try {
      const observed = await f.observe("request-success");
      const published = await f.publish("request-success");
      expect(await withBusDeadline(observed.lifecycle.terminal, "resolved lifecycle")).toBe(
        "resolved",
      );
      expect(await withBusDeadline(observed.output, "final output")).toBe("Redis response");
      await withBusDeadline(f.runner.waitForIdle(), "runner idle");
      expect(observed.deltas.join("")).toBe("Redis response");
      expect(observed.lifecycle.states).toEqual(["running", "resolved"]);
      expect(f.store.load(published.deliveryId).unwrap()).toMatchObject({
        state: "terminal",
        outcome: { kind: "completed" },
      });
      const duplicate = await f.publish("request-success", { deliveryId: published.deliveryId });
      expect(duplicate.receipt.duplicate).toBe(true);
      expect(await f.redis.xlen(`${f.keyPrefix}:v2:cmd.request`)).toBe(1);
      expect(calls).toBe(1);
    } finally {
      await f.close();
    }
  }, 15_000);

  it("delivers an interrupt to an active model and terminalizes the durable prompt", async () => {
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const f = await fixture(
      new MockLanguageModelV4({
        doStream: async ({ abortSignal }) => {
          abortSignal?.addEventListener("abort", () => aborted.resolve(), { once: true });
          started.resolve();
          await aborted.promise;
          throw Object.assign(new Error("Synthetic cancellation"), { name: "AbortError" });
        },
      }),
    );
    try {
      const observed = await f.observe("request-cancel");
      const prompt = await f.publish("request-cancel");
      await withBusDeadline(started.promise, "active model call");
      const interrupt = await f.publish("request-cancel", {
        queue: "interrupt",
        raw: { cancel: true, requiresActive: true },
      });
      await withBusDeadline(aborted.promise, "model abort");
      expect(await withBusDeadline(observed.lifecycle.terminal, "cancelled lifecycle")).toBe(
        "cancelled",
      );
      await withBusDeadline(f.runner.waitForIdle(), "cancelled runner idle");
      expect(f.store.load(prompt.deliveryId).unwrap()).toMatchObject({
        state: "terminal",
        outcome: { kind: "cancelled" },
      });
      expect(f.store.load(interrupt.deliveryId).unwrap()).toMatchObject({ state: "terminal" });
    } finally {
      aborted.resolve();
      await f.close();
    }
  }, 15_000);
});
