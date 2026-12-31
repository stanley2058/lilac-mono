import { describe, expect, it, spyOn } from "bun:test";
import * as utils from "@stanley2058/lilac-utils";
import type { CoreConfig } from "@stanley2058/lilac-utils";
import { Logger } from "@stanley2058/simple-module-logger";
import { Panic, Result } from "better-result";

import {
  createLilacBus,
  lilacEventTypes,
  type CmdRequestMessageData,
  type Message,
  type RawDeliveryAction,
  type RawBus,
} from "@stanley2058/lilac-event-bus";

import { computeNextCronAtMs } from "@stanley2058/lilac-workflow/cron";
import { startHeartbeatServiceResult } from "../../src/heartbeat/heartbeat-service";
import { getHeartbeatQuietState } from "@stanley2058/lilac-surface-contracts/heartbeat-session";
import { createInMemoryDeliveryBus } from "../../../../packages/event-bus/tests/helpers/in-memory-delivery-bus";
import {
  startResultForTest,
  stopResultForTest,
} from "../../../../packages/event-bus/tests/helpers/result-raw-bus";

async function startHeartbeatService(
  params: Omit<
    Parameters<typeof startHeartbeatServiceResult>[0],
    "reportFatalError" | "hasUnfinishedRequest"
  > &
    Partial<
      Pick<
        Parameters<typeof startHeartbeatServiceResult>[0],
        "reportFatalError" | "hasUnfinishedRequest"
      >
    >,
) {
  const started = await startHeartbeatServiceResult({
    reportFatalError: (error) => {
      throw error;
    },
    hasUnfinishedRequest: () => Result.ok(true),
    ...params,
  });
  if (started.status === "error") {
    if (started.error._tag === "EventDeliveryStartFailed") {
      throw new Error(`Heartbeat lifecycle subscription start failed: ${started.error.message}`, {
        cause: started.error,
      });
    }
    throw started.error;
  }
  return {
    ...started.value,
    async stop(): Promise<void> {
      const stopped = await started.value.stopOutcome();
      if (stopped.kind === "panic") throw stopped.panic;
      if (stopped.result.status === "error") {
        switch (stopped.result.error._tag) {
          case "HeartbeatServiceStopFailed":
            throw stopped.result.error;
          case "EventDeliveryStopFailed":
            throw new Error(
              `Heartbeat lifecycle subscription stop failed: ${stopped.result.error.message}`,
              { cause: stopped.result.error },
            );
          case "EventDeliveryStopped":
          case "EventDeliveryTransportFailed":
            throw new Error(
              `Heartbeat lifecycle subscription done failed: ${stopped.result.error.message}`,
              { cause: stopped.result.error },
            );
        }
      }
    },
  };
}

function createHeartbeatRawBus(options: {
  onDeliveryAction?: (action: RawDeliveryAction) => void;
  publishFailure?: Error | null;
}): RawBus {
  const rawBus = createInMemoryDeliveryBus();
  return {
    ...rawBus,
    publish: async (message, opts) => {
      if (options.publishFailure) throw options.publishFailure;
      return rawBus.publish(message, opts);
    },
    subscribe: (topic, opts, handler) =>
      rawBus.subscribe(topic, opts, async (message, context) => {
        const action = await handler(message, context);
        options.onDeliveryAction?.(action);
        return action;
      }),
  };
}

function createFakeTimers() {
  let nextId = 1;
  const timeouts = new Map<number, { ms: number; fn: () => void }>();
  const intervals = new Map<number, { ms: number; fn: () => void }>();

  return {
    timeouts,
    intervals,
    timers: {
      setInterval(fn: () => void, ms: number) {
        const id = nextId++;
        intervals.set(id, { ms, fn });
        return id as unknown as ReturnType<typeof setInterval>;
      },
      clearInterval(handle: ReturnType<typeof setInterval>) {
        intervals.delete(handle as unknown as number);
      },
      setTimeout(fn: () => void, ms: number) {
        const id = nextId++;
        timeouts.set(id, {
          ms,
          fn: () => {
            timeouts.delete(id);
            fn();
          },
        });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout(handle: ReturnType<typeof setTimeout>) {
        timeouts.delete(handle as unknown as number);
      },
    },
  };
}

function listTimeoutsMs(fakeTimers: ReturnType<typeof createFakeTimers>): number[] {
  return [...fakeTimers.timeouts.values()].map((entry) => entry.ms).sort((a, b) => a - b);
}

function createHeartbeatConfig(input?: {
  defaultOutputSession?: string;
  sessionModes?: Record<string, { model?: string }>;
}): CoreConfig {
  return {
    surface: {
      router: {
        defaultMode: "mention",
        sessionModes: input?.sessionModes ?? {},
        activeDebounceMs: 3000,
        activeGate: { enabled: false, timeoutMs: 2500 },
      },
      heartbeat: {
        enabled: true,
        cron: "*/30 * * * *",
        ...(input?.defaultOutputSession
          ? { defaultOutputSession: input.defaultOutputSession }
          : {}),
        quietAfterActivityMs: 300000,
        retryBusyMs: 60000,
      },
    },
  } as unknown as CoreConfig;
}

async function startHeartbeatWithRequests(
  params: Partial<Omit<Parameters<typeof startHeartbeatServiceResult>[0], "bus">> = {},
) {
  const bus = createLilacBus(createInMemoryDeliveryBus());
  const requests: Array<Message<CmdRequestMessageData>> = [];
  const sub = await startResultForTest(
    bus.subscribeTopic(
      "cmd.request",
      {
        mode: "fanout",
        subscriptionId: "hb-test-requests",
        consumerId: "hb-test-requests",
      },
      async (msg) => {
        if (msg.type === lilacEventTypes.CmdRequestMessage) {
          requests.push(msg);
        }
        return Result.ok(undefined);
      },
      () => "commit",
    ),
  );
  const service = await startHeartbeatService({
    bus,
    subscriptionId: "hb-test",
    config: createHeartbeatConfig(),
    now: () => Date.UTC(2026, 2, 11, 10, 0, 0),
    ...params,
  });
  return {
    bus,
    requests,
    service,
    stop: async () => {
      await service.stop();
      await stopResultForTest(sub.stop());
    },
  };
}

describe("heartbeat service", () => {
  it("falls back gracefully when quiet-hours timezone is invalid", () => {
    const quietState = getHeartbeatQuietState({
      nowMs: Date.UTC(2026, 2, 11, 10, 0, 0),
      quietHours: {
        start: "23:00",
        end: "08:00",
        timezone: "Asia/Taipai",
      },
    });

    expect(quietState.label).toBe("outside");
  });

  it("commits unrelated and valid events while dead-lettering lifecycle events without IDs", async () => {
    const actions: RawDeliveryAction[] = [];
    const rawBus = createHeartbeatRawBus({
      onDeliveryAction: (action) => actions.push(action),
    });
    const bus = createLilacBus(rawBus);
    const service = await startHeartbeatService({
      bus,
      subscriptionId: "hb-delivery-policy",
      config: createHeartbeatConfig(),
      now: () => Date.UTC(2026, 2, 11, 10, 0, 0),
    });

    await bus.publish(
      lilacEventTypes.EvtRequestReply,
      {},
      {
        headers: { request_id: "unrelated-request" },
      },
    );
    await bus.publish(
      lilacEventTypes.EvtRequestLifecycleChanged,
      { state: "running" },
      { headers: { request_id: "valid-request", session_id: "discord-session" } },
    );
    await bus.publish(
      lilacEventTypes.EvtRequestLifecycleChanged,
      { state: "running" },
      { headers: { request_id: "missing-session" } },
    );
    await rawBus.publish(
      {
        topic: "evt.request",
        type: lilacEventTypes.EvtRequestLifecycleChanged,
        data: { state: "running" },
        headers: { session_id: "missing-request" },
      },
      {
        topic: "evt.request",
        type: lilacEventTypes.EvtRequestLifecycleChanged,
      },
    );

    expect(actions.map((action) => action.disposition)).toEqual([
      "commit",
      "commit",
      "dead-letter",
      "dead-letter",
    ]);
    const missingSessionAction = actions[2];
    expect(missingSessionAction?.disposition).toBe("dead-letter");
    if (missingSessionAction?.disposition === "dead-letter") {
      expect(missingSessionAction.reason).toMatchObject({
        kind: "handler-error",
        errorTag: "HeartbeatLifecycleEventInvalid",
      });
    }
    const missingRequestAction = actions[3];
    expect(missingRequestAction?.disposition).toBe("dead-letter");
    if (missingRequestAction?.disposition === "dead-letter") {
      expect(missingRequestAction.reason).toMatchObject({
        kind: "contract-invalid",
        stage: "headers",
      });
    }

    await service.stop();
  });

  it("schedules the next heartbeat wake from the cron expression", async () => {
    const bus = createLilacBus(createInMemoryDeliveryBus());
    const fakeTimers = createFakeTimers();
    const service = await startHeartbeatService({
      bus,
      subscriptionId: "hb-test",
      config: createHeartbeatConfig(),
      now: () => Date.UTC(2026, 2, 11, 10, 5, 0),
      timers: fakeTimers.timers,
    });

    expect(listTimeoutsMs(fakeTimers)).toEqual([25 * 60 * 1000]);

    await service.stop();
  });

  it.each([true, false])(
    "waits for a wake that is further away than a timer reaches (enabled: %p)",
    async (enabled) => {
      const fakeTimers = createFakeTimers();
      const config = createHeartbeatConfig();
      config.surface.heartbeat.enabled = enabled;
      config.surface.heartbeat.cron = "0 0 1 1 *";
      let nowMs = Date.UTC(2025, 10, 20);
      const wakeAtMs = computeNextCronAtMs({ expr: "0 0 1 1 *" }, nowMs);
      const { requests, service, stop } = await startHeartbeatWithRequests({
        config,
        now: () => nowMs,
        timers: fakeTimers.timers,
      });

      const delays: number[] = [];
      while (nowMs < wakeAtMs) {
        const [wake] = fakeTimers.timeouts.values();
        if (!wake || wake.ms <= 0) throw new Error("Heartbeat has no timer for its next wake");
        expect(requests).toEqual([]);
        delays.push(wake.ms);
        nowMs += wake.ms;
        wake.fn();
      }
      expect(delays).toHaveLength(2);
      expect(Math.max(...delays)).toBeLessThanOrEqual(2_147_483_647);
      expect(nowMs).toBe(wakeAtMs);
      if (enabled) {
        await service.tick("interval");
        expect(requests).toHaveLength(1);
      }
      await stop();
      expect(requests).toHaveLength(enabled ? 1 : 0);
    },
  );

  it("does not skip a wake that a late timer passed", async () => {
    const fakeTimers = createFakeTimers();
    const config = createHeartbeatConfig();
    config.surface.heartbeat.cron = "0 0 1 1 *";
    let nowMs = Date.UTC(2025, 10, 20);
    const wakeAtMs = computeNextCronAtMs({ expr: "0 0 1 1 *" }, nowMs);
    const { requests, service, stop } = await startHeartbeatWithRequests({
      config,
      now: () => nowMs,
      timers: fakeTimers.timers,
    });

    const [wake] = fakeTimers.timeouts.values();
    nowMs = wakeAtMs + 60_000;
    wake!.fn();
    await service.tick("retry");
    await stop();

    expect(requests.map(({ data }) => data.origin)).toEqual([
      { kind: "heartbeat", reason: "interval" },
    ]);
  });

  it("publishes an internal heartbeat request when idle", async () => {
    const { requests, service, stop } = await startHeartbeatWithRequests();

    await service.tick("interval");

    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers?.session_id).toBe("__heartbeat__");
    expect(requests[0]?.data.runPolicy).toBe("idle_only_global");
    expect(requests[0]?.data.origin).toEqual({ kind: "heartbeat", reason: "interval" });
    expect(requests[0]?.data.messages[0]).toEqual({
      role: "user",
      content: expect.stringContaining("Last observed activity: none recorded."),
    });
    expect(String(requests[0]?.data.messages[0]?.content)).toContain(
      "Normal assistant output is discarded.",
    );
    expect(String(requests[0]?.data.messages[0]?.content)).toContain(
      "Default proactive output session: none configured; do not guess a destination.",
    );
    expect(String(requests[0]?.data.messages[0]?.content)).toContain(
      "When you are done, reply exactly HEARTBEAT_OK.",
    );

    await stop();
  });

  it("releases the outstanding heartbeat request after publish Err and Panic", async () => {
    const rawOptions: { publishFailure: Error | null } = {
      publishFailure: new Error("heartbeat transport unavailable"),
    };
    const bus = createLilacBus(createHeartbeatRawBus(rawOptions));
    const service = await startHeartbeatService({
      bus,
      subscriptionId: "hb-publish-failure",
      config: createHeartbeatConfig(),
      now: () => Date.UTC(2026, 2, 11, 10, 0, 0),
    });

    await expect(service.tick("interval")).rejects.toMatchObject({
      _tag: "EventPublishTransportFailed",
    });

    const panic = new Panic({ message: "heartbeat publish invariant failed" });
    rawOptions.publishFailure = panic;
    await expect(service.tick("retry")).rejects.toBe(panic);

    rawOptions.publishFailure = null;
    await service.tick("retry");
    const fetched = await bus.fetchTopic("cmd.request", { offset: { type: "begin" }, limit: 10 });
    expect(fetched.status).toBe("ok");
    if (fetched.status === "ok") expect(fetched.value.messages).toHaveLength(1);

    await service.stop();
  });

  it("keeps waking after the request of a timer wake is refused", async () => {
    const logged = spyOn(Logger.prototype, "error");
    const rawOptions: { publishFailure: Error | null } = {
      publishFailure: new Error("heartbeat transport unavailable"),
    };
    const bus = createLilacBus(createHeartbeatRawBus(rawOptions));
    const fakeTimers = createFakeTimers();
    const fatal: Error[] = [];
    let nowMs = Date.UTC(2026, 2, 11, 10, 0, 0);
    const service = await startHeartbeatService({
      bus,
      subscriptionId: "hb-timer-publish-failure",
      config: createHeartbeatConfig(),
      now: () => nowMs,
      timers: fakeTimers.timers,
      reportFatalError: (error) => fatal.push(error),
    });
    const wake = async () => {
      nowMs += 30 * 60 * 1000;
      [...fakeTimers.timeouts.values()].find((entry) => entry.ms === 30 * 60 * 1000)?.fn();
      // Bun fails the running test when nobody handles a rejection.
      await new Promise<void>((resolve) => setImmediate(resolve));
    };

    try {
      await wake();
      expect(logged.mock.calls.map((call) => call[0])).toContain("heartbeat wake failed");
      expect(fatal).toEqual([]);

      const panic = new Panic({ message: "heartbeat publish invariant failed" });
      rawOptions.publishFailure = panic;
      await wake();
      expect(fatal).toEqual([panic]);

      rawOptions.publishFailure = null;
      await wake();
      const fetched = await bus.fetchTopic("cmd.request", { offset: { type: "begin" }, limit: 10 });
      expect(fetched.unwrap().messages).toHaveLength(1);
    } finally {
      logged.mockRestore();
      await service.stop();
    }
  });

  it("includes configured default output session in the heartbeat prompt", async () => {
    const { requests, service, stop } = await startHeartbeatWithRequests({
      config: createHeartbeatConfig({ defaultOutputSession: "discord/ops" }),
    });

    await service.tick("interval");

    expect(requests).toHaveLength(1);
    expect(String(requests[0]?.data.messages[0]?.content)).toContain(
      "Default proactive output target: client=discord, session=ops.",
    );

    await stop();
  });

  it("uses the canonical heartbeat session model override when configured", async () => {
    const { requests, service, stop } = await startHeartbeatWithRequests({
      config: createHeartbeatConfig({
        sessionModes: {
          __heartbeat__: {
            model: "sonnet",
          },
          heartbeat: {
            model: "haiku",
          },
        },
      }),
    });

    await service.tick("interval");

    expect(requests).toHaveLength(1);
    expect(requests[0]?.data.modelOverride).toBe("sonnet");

    await stop();
  });

  it("uses the heartbeat alias model override when canonical key is absent", async () => {
    const { requests, service, stop } = await startHeartbeatWithRequests({
      config: createHeartbeatConfig({
        sessionModes: {
          heartbeat: {
            model: "haiku",
          },
        },
      }),
    });

    await service.tick("interval");

    expect(requests).toHaveLength(1);
    expect(requests[0]?.data.modelOverride).toBe("haiku");

    await stop();
  });

  it("suppresses while busy and retries later", async () => {
    const fakeTimers = createFakeTimers();
    let nowMs = Date.UTC(2026, 2, 11, 10, 0, 0);

    const { bus, requests, service, stop } = await startHeartbeatWithRequests({
      now: () => nowMs,
      timers: fakeTimers.timers,
    });

    await bus.publish(
      lilacEventTypes.EvtRequestLifecycleChanged,
      { state: "running", ts: nowMs },
      {
        headers: {
          request_id: "req:1",
          session_id: "discord-session",
          request_client: "discord",
        },
      },
    );

    await service.tick("interval");

    expect(requests).toHaveLength(0);
    expect(listTimeoutsMs(fakeTimers)).toEqual([60000, 30 * 60 * 1000]);

    await bus.publish(
      lilacEventTypes.EvtRequestLifecycleChanged,
      { state: "resolved", ts: nowMs },
      {
        headers: {
          request_id: "req:1",
          session_id: "discord-session",
          request_client: "discord",
        },
      },
    );

    nowMs += 300001;
    const retry = [...fakeTimers.timeouts.values()].find((entry) => entry.ms === 60000);
    retry?.fn();
    await Promise.resolve();

    expect(requests).toHaveLength(1);
    expect(requests[0]?.data.origin).toEqual({ kind: "heartbeat", reason: "retry" });
    expect(String(requests[0]?.data.messages[0]?.content)).toContain(
      "Last observed activity: 2026-03-11T10:00:00.000Z (5m ago).",
    );

    await stop();
  });

  it("treats restored active external requests as busy until lifecycle settles", async () => {
    const fakeTimers = createFakeTimers();
    let nowMs = Date.UTC(2026, 2, 11, 10, 0, 0);

    const { bus, requests, service, stop } = await startHeartbeatWithRequests({
      initialExternalState: {
        activeRequestIds: ["restored:req"],
      },
      now: () => nowMs,
      timers: fakeTimers.timers,
    });

    await service.tick("interval");

    expect(requests).toHaveLength(0);
    expect(listTimeoutsMs(fakeTimers)).toEqual([60000, 30 * 60 * 1000]);

    await bus.publish(
      lilacEventTypes.EvtRequestLifecycleChanged,
      { state: "resolved", ts: nowMs },
      {
        headers: {
          request_id: "restored:req",
          session_id: "discord-session",
          request_client: "discord",
        },
      },
    );

    nowMs += 300001;
    const retry = [...fakeTimers.timeouts.values()].find((entry) => entry.ms === 60000);
    retry?.fn();
    await Promise.resolve();

    expect(requests).toHaveLength(1);
    expect(requests[0]?.data.origin).toEqual({ kind: "heartbeat", reason: "retry" });

    await stop();
  });

  it.each(["discord-session", "__heartbeat__"])(
    "does not wait for an ended request of %s whose start Redis delivers late",
    async (sessionId) => {
      const open = new Set(["late"]);
      const { bus, requests, service, stop } = await startHeartbeatWithRequests({
        now: () => Date.UTC(2026, 2, 11, 10, 0, 0),
        timers: createFakeTimers().timers,
        hasUnfinishedRequest: (requestId) => Result.ok(open.has(requestId)),
      });
      await bus.publish(
        lilacEventTypes.EvtRequestLifecycleChanged,
        { state: "running", ts: 1 },
        {
          headers: { request_id: "late", session_id: sessionId, request_client: "discord" },
        },
      );
      await service.tick("interval");
      expect(requests).toHaveLength(0);

      open.clear();
      await service.tick("interval");
      expect(requests).toHaveLength(1);

      await stop();
    },
  );

  it("coalesces concurrent ticks into a single heartbeat request", async () => {
    const fakeTimers = createFakeTimers();

    const { requests, service, stop } = await startHeartbeatWithRequests({
      timers: fakeTimers.timers,
    });

    const [first, second] = await Promise.all([service.tick("interval"), service.tick("retry")]);
    void first;
    void second;

    expect(requests).toHaveLength(1);

    await stop();
  });

  it("logs each distinct reason that a config reload or a cron failed", async () => {
    const warning = spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const config = createHeartbeatConfig();
    config.surface.heartbeat.enabled = false;
    config.surface.heartbeat.cron = "61 * * * *";
    const loadConfig = spyOn(utils, "getCoreConfig")
      .mockResolvedValueOnce(config)
      .mockRejectedValueOnce(new Error("Unsupported core config version: 99"))
      .mockRejectedValueOnce(new Error("Unsupported core config version: 99"))
      .mockRejectedValueOnce(new Error("YAML Parse error: Unexpected token"));
    try {
      const service = await startHeartbeatService({
        bus: createLilacBus(createInMemoryDeliveryBus()),
        subscriptionId: "hb-reload-reasons",
        now: () => Date.UTC(2026, 2, 11, 10, 0, 0),
        timers: createFakeTimers().timers,
      });
      for (let attempt = 0; attempt < 3; attempt += 1) await service.tick("interval");
      await service.stop();

      const reasonsOf = (message: string) =>
        warning.mock.calls
          .filter(([logged]) => String(logged).startsWith(message))
          .map(([, context]) => Object(context).errorMessage);
      expect(reasonsOf("core-config reload failed")).toEqual([
        "Unsupported core config version: 99",
        "YAML Parse error: Unexpected token",
      ]);
      expect(reasonsOf("invalid heartbeat cron")[0]).toContain("61");
    } finally {
      loadConfig.mockRestore();
      warning.mockRestore();
    }
  });
});
