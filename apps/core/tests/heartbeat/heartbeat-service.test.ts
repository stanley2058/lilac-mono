import { describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as utils from "@stanley2058/lilac-utils";
import type { CoreConfig } from "@stanley2058/lilac-utils";
import { Logger } from "@stanley2058/simple-module-logger";
import { Panic, Result } from "better-result";
import {
  SqliteRequestDeliveryStore,
  coreRequestDeliveryCodecs,
} from "@stanley2058/lilac-request-delivery";

import {
  createLilacBus,
  lilacEventTypes,
  type CmdRequestMessageData,
  type Message,
  type RawDeliveryAction,
  type RawBus,
} from "@stanley2058/lilac-event-bus";

import {
  HEARTBEAT_DISCOVERY_ID,
  HEARTBEAT_OWNER,
  SCHEDULE_LIMITS,
  type ScheduleCheck,
  type ScheduleTiming,
} from "@stanley2058/lilac-workflow/schedules/schedule-domain";
import {
  ScheduleService,
  type RunScheduleCheck,
} from "@stanley2058/lilac-workflow/schedules/schedule-service";
import { SqliteScheduleStore } from "@stanley2058/lilac-workflow/schedules/schedule-store";
import { startHeartbeatServiceResult } from "../../src/heartbeat/heartbeat-service";
import { createSchedulePort } from "../../src/runtime/schedule-port";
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

const START = Date.UTC(2026, 2, 11, 10, 0, 0);
const WAKE_MS = 30 * 60_000;

/** The heartbeat on the schedules that production gives it. */
async function startHeartbeatWithRequests(
  params: Partial<Omit<Parameters<typeof startHeartbeatServiceResult>[0], "schedules" | "now">> & {
    isSessionBusy?: (sessionId: string) => boolean;
    deliveries?: Parameters<typeof createSchedulePort>[0]["requests"];
    runCheck?: RunScheduleCheck;
    reportPanic?: (panic: Panic) => void;
  } = {},
) {
  const clock = { now: START };
  const now = () => clock.now;
  const bus = params.bus ?? createLilacBus(createInMemoryDeliveryBus());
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
  const store = new SqliteScheduleStore({ dbPath: ":memory:" });
  const schedules = new ScheduleService({
    store,
    now,
    runCheck: params.runCheck ?? (async () => ({ exitCode: 0, output: "" })),
    reportPanic: params.reportPanic,
  });
  const service = await startHeartbeatService({
    subscriptionId: "hb-test",
    config: createHeartbeatConfig(),
    hasUnfinishedRequest: () => Result.ok(false),
    hasFinishedWake: () => true,
    ...params,
    bus,
    schedules,
    now,
  });
  const lifecycle = (
    requestId: string,
    state: "running" | "resolved",
    sessionId = "discord-session",
  ) =>
    bus.publish(
      lilacEventTypes.EvtRequestLifecycleChanged,
      { state, ts: clock.now },
      { headers: { request_id: requestId, session_id: sessionId, request_client: "discord" } },
    );
  schedules.start(
    createSchedulePort({
      requests: params.deliveries,
      runner: () => ({ isSessionBusy: params.isSessionBusy ?? (() => false) }),
      isBashDisabled: () => false,
      safetyMode: () => "trusted",
      native: () => null,
      discord: () => null,
      heartbeat: () => service,
    }),
  );
  await schedules.tick();
  return {
    bus,
    clock,
    lifecycle,
    requests,
    schedules,
    scheduleStore: store,
    texts: () => requests.map(({ data }) => String(data.messages[0]?.content)),
    /** Keep polling while a busy session finishes or its quiet period passes. */
    async poll(ms: number) {
      const end = clock.now + ms;
      while (clock.now < end) {
        clock.now = Math.min(end, clock.now + SCHEDULE_LIMITS.pollMs);
        await schedules.tick();
      }
    },
    /** Moves the time and does what is due then. */
    async pass(ms: number) {
      clock.now += ms;
      await schedules.tick();
    },
    followUp: (timing: ScheduleTiming, check?: ScheduleCheck) =>
      schedules
        .create({
          owner: HEARTBEAT_OWNER,
          launchKey: crypto.randomUUID(),
          title: "Passport",
          note: "Check the passport office. Send to client=discord, session=ops.",
          timing,
          ...(check ? { check } : {}),
        })
        .unwrap(),
    stop: async () => {
      await schedules.stop();
      await service.stop();
      await stopResultForTest(sub.stop());
      store.close();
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
      schedules: { syncHeartbeatDiscovery: () => Result.ok(undefined) },
      hasFinishedWake: () => true,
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

  it("wakes at the times of the configured cron expression, one request for each", async () => {
    const { clock, lifecycle, pass, requests, stop } = await startHeartbeatWithRequests();
    expect(requests).toHaveLength(0);
    await pass(WAKE_MS - 1);
    expect(requests).toHaveLength(0);
    await pass(1);

    expect(requests).toHaveLength(1);
    const [first] = requests;
    expect(first?.headers?.session_id).toBe("__heartbeat__");
    expect(first?.data).toMatchObject({
      runPolicy: "idle_only_global",
      origin: { kind: "heartbeat", reason: "interval" },
    });

    await pass(1);
    expect(requests).toHaveLength(1);
    await lifecycle(first!.headers!.request_id!, "resolved", "__heartbeat__");
    await pass(WAKE_MS);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.data.requestDeliveryId).not.toBe(first!.data.requestDeliveryId);
    expect(clock.now).toBe(START + 2 * WAKE_MS + 1);
    await stop();
  });

  it("starts no run while it is off, and keeps the follow-ups for later", async () => {
    const config = createHeartbeatConfig();
    config.surface.heartbeat.enabled = false;
    let checks = 0;
    const { followUp, pass, requests, schedules, stop, texts } = await startHeartbeatWithRequests({
      config,
      runCheck: async () => {
        checks += 1;
        return { exitCode: 1, output: "" };
      },
    });
    followUp({ kind: "at", at: START + 60_000 });
    followUp({ kind: "at", at: START + 60_000 }, { command: "changed", cwd: "/" });
    await pass(2 * WAKE_MS);
    expect(requests).toHaveLength(0);
    expect(checks).toBe(0);

    config.surface.heartbeat.enabled = true;
    await pass(5_000);
    await schedules.checksSettled();
    expect(texts()).toEqual([expect.stringContaining('Scheduled run of "Passport"')]);
    expect(checks).toBe(1);
    await stop();
  });

  it("says what a wake is for and what the heartbeat needs to know", async () => {
    const { pass, stop, texts } = await startHeartbeatWithRequests({
      config: createHeartbeatConfig({ defaultOutputSession: "discord/ops" }),
    });
    await pass(WAKE_MS);
    const [text] = texts();
    for (const part of [
      "HEARTBEAT.md",
      "First tidy your active schedules.",
      "Current time: 2026-03-11T10:30:00.000Z.",
      "Last activity in other conversations: none seen since Core started.",
      "Default destination: client=discord, session=ops.",
      "reply exactly HEARTBEAT_OK",
    ])
      expect(text).toContain(part);
    expect(text).not.toContain("No wake of this session has finished yet");
    await stop();
  });

  it("asks the first wake without a history to move the tracked topics to schedules", async () => {
    const { pass, stop, texts } = await startHeartbeatWithRequests({
      hasFinishedWake: () => false,
    });
    await pass(WAKE_MS);
    expect(texts()[0]).toContain("No wake of this session has finished yet.");
    expect(texts()[0]).toContain("Default destination: none is set.");
    await stop();
  });

  it("runs a follow-up at its time while other conversations work, but not the look for work", async () => {
    const { clock, followUp, lifecycle, pass, poll, requests, stop, texts } =
      await startHeartbeatWithRequests();
    await lifecycle("req:1", "running");
    followUp({ kind: "at", at: START + WAKE_MS });
    await pass(WAKE_MS);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.data.runPolicy).toBeUndefined();
    expect(texts()[0]).toContain("Check the passport office.");
    await lifecycle(requests[0]!.headers!.request_id!, "resolved", "__heartbeat__");

    await lifecycle("req:1", "resolved");
    const endedAt = new Date(clock.now).toISOString();
    await poll(299_000);
    expect(requests).toHaveLength(1);
    await poll(60_000);
    expect(requests).toHaveLength(2);
    expect(texts()[1]).toContain(`Last activity in other conversations: ${endedAt}.`);
    await stop();
  });

  it("steers the wake that is running at the time of a follow-up, and starts one when none runs", async () => {
    let hasFinishedWake = false;
    const { followUp, lifecycle, pass, requests, stop, texts } = await startHeartbeatWithRequests({
      hasUnfinishedRequest: () => Result.ok(true),
      hasFinishedWake: () => hasFinishedWake,
    });
    await pass(WAKE_MS);
    const lookForWork = requests[0]!.headers!.request_id!;
    await lifecycle(lookForWork, "running", "__heartbeat__");
    followUp({ kind: "at", at: START + WAKE_MS + 60_000 });
    await pass(60_000);

    expect(requests).toHaveLength(2);
    expect(requests[1]?.headers?.request_id).toBe(lookForWork);
    expect(requests[1]?.data.queue).toBe("steer");
    expect(requests[1]?.data.runPolicy).toBeUndefined();
    expect(texts()[0]).toContain("No wake of this session has finished yet");
    expect(texts()[1]).not.toContain("No wake of this session has finished yet");

    hasFinishedWake = true;
    await lifecycle(lookForWork, "resolved", "__heartbeat__");
    followUp({ kind: "at", at: START + WAKE_MS + 120_000 });
    await pass(60_000);
    expect(requests).toHaveLength(3);
    expect(requests[2]?.data.queue).toBe("prompt");
    expect(requests[2]?.headers?.request_id).not.toBe(lookForWork);
    await stop();
  });

  it("does not look for work while a wake runs", async () => {
    let busy = true;
    const { pass, requests, stop } = await startHeartbeatWithRequests({
      isSessionBusy: (sessionId) => busy && sessionId === "__heartbeat__",
    });
    await pass(WAKE_MS);
    expect(requests).toHaveLength(0);
    busy = false;
    await pass(5_000);
    expect(requests).toHaveLength(1);
    await stop();
  });

  it.each(["accepted", "terminal", "completed"])(
    "reconciles the %s wake after a lost acknowledgement and reports only a lost reminder",
    async (stage) => {
      const rawOptions: { publishFailure: Error | null } = {
        publishFailure: new Error("acknowledgement lost"),
      };
      const directory = mkdtempSync(path.join(tmpdir(), "damaged-wake-"));
      const dbPath = path.join(directory, "delivery.db");
      const store = new SqliteRequestDeliveryStore({
        dbPath,
        codecs: coreRequestDeliveryCodecs,
      });
      const { followUp, schedules, scheduleStore, pass, poll, requests, stop } =
        await startHeartbeatWithRequests({
          bus: createLilacBus(createHeartbeatRawBus(rawOptions)),
          deliveries: store,
        });
      try {
        const reminder = followUp({ kind: "at", at: START + WAKE_MS });
        await pass(WAKE_MS);
        expect(requests).toHaveLength(0);
        const sessionId = HEARTBEAT_OWNER.sessionId;
        for (const id of [reminder.scheduleId, HEARTBEAT_DISCOVERY_ID]) {
          const requestDeliveryId = scheduleStore.get(id).unwrap()!.pendingRun!.wakeId;
          const requestId = `heartbeat:${requestDeliveryId}`;
          const headers = {
            request_id: requestId,
            session_id: sessionId,
            request_client: "unknown",
          };
          const data = { requestDeliveryId, queue: "prompt" as const, messages: [] };
          store
            .prepare({
              requestDeliveryId,
              requestId,
              envelope: { headers, data },
              inputHandles: [],
              createdAt: START,
            })
            .unwrap();
          store
            .accept({
              requestDeliveryId,
              work: {
                requestDeliveryId,
                requestId,
                requestClient: "unknown",
                sessionId,
                headers,
                data,
              },
              inputReferences: [],
              acceptedAt: START,
            })
            .unwrap();
          if (stage !== "accepted")
            store
              .terminalize({
                requestDeliveryId,
                outcome:
                  stage === "completed"
                    ? { kind: "completed" }
                    : { kind: "failed", code: "record-damaged" },
                terminalAt: START + WAKE_MS,
                transportCommitRequired: false,
              })
              .unwrap();
        }
        const database = new Database(dbPath);
        if (stage === "accepted")
          database.run("UPDATE request_delivery_records SET accepted_work_json = '{'");
        if (stage === "completed")
          database.run("UPDATE request_delivery_records SET input_cleanup_json = '{'");
        database.close();
        rawOptions.publishFailure = null;
        // One accepted wake per session per tick. The reminder and discovery share this session.
        await poll(2 * SCHEDULE_LIMITS.pollMs);
        expect(requests).toHaveLength(0);
        expect(scheduleStore.get(HEARTBEAT_DISCOVERY_ID).unwrap()?.pendingRun).toBeNull();
        expect(schedules.find(reminder.scheduleId).unwrap()).toMatchObject({
          pendingRun: null,
          lastError: stage === "completed" ? null : expect.stringContaining("damaged"),
          lastRunAt: stage === "completed" ? START + WAKE_MS : null,
        });
        expect(store.answers.pendingDisruptions(HEARTBEAT_OWNER.sessionId).unwrap()).toEqual(
          stage === "completed"
            ? []
            : [
                {
                  key: expect.stringContaining("schedule:"),
                  text: expect.stringContaining(reminder.scheduleId),
                },
              ],
        );
        await pass(WAKE_MS - 2 * SCHEDULE_LIMITS.pollMs);
        expect(requests).toHaveLength(1);
        expect(requests[0]?.data.runPolicy).toBe("idle_only_global");
      } finally {
        await stop();
        store.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("sends a wake again after the bus refused it, and reports a Panic", async () => {
    const rawOptions: { publishFailure: Error | null } = {
      publishFailure: new Error("heartbeat transport unavailable"),
    };
    const panics: Panic[] = [];
    const { followUp, pass, requests, stop } = await startHeartbeatWithRequests({
      bus: createLilacBus(createHeartbeatRawBus(rawOptions)),
      reportPanic: (panic) => panics.push(panic),
    });
    followUp({ kind: "at", at: START + 60_000 });
    await pass(60_000);
    expect(requests).toHaveLength(0);
    expect(panics).toEqual([]);

    const panic = new Panic({ message: "heartbeat publish invariant failed" });
    rawOptions.publishFailure = panic;
    await pass(30_000);
    expect(panics).toEqual([panic]);

    rawOptions.publishFailure = null;
    await pass(30_000);
    expect(requests).toHaveLength(1);
    await stop();
  });

  it.each([
    [{ __heartbeat__: { model: "sonnet" }, heartbeat: { model: "haiku" } }, "sonnet"],
    [{ heartbeat: { model: "haiku" } }, "haiku"],
  ])("uses the model that the settings give its session: %j", async (sessionModes, model) => {
    const { pass, requests, stop } = await startHeartbeatWithRequests({
      config: createHeartbeatConfig({ sessionModes }),
    });
    await pass(WAKE_MS);
    expect(requests[0]?.data.modelOverride).toBe(model);
    await stop();
  });

  it("treats restored active external requests as busy until lifecycle settles", async () => {
    const { lifecycle, pass, poll, requests, stop } = await startHeartbeatWithRequests({
      initialExternalState: { activeRequestIds: ["restored:req"] },
      hasUnfinishedRequest: () => Result.ok(true),
    });
    await pass(WAKE_MS);
    expect(requests).toHaveLength(0);
    await lifecycle("restored:req", "resolved");
    await poll(300_001);
    expect(requests).toHaveLength(1);
    await stop();
  });

  it.each(["discord-session", "__heartbeat__"])(
    "does not wait for an ended request of %s whose start Redis delivers late",
    async (sessionId) => {
      const open = new Set(["late"]);
      const { lifecycle, pass, poll, requests, stop } = await startHeartbeatWithRequests({
        hasUnfinishedRequest: (requestId) => Result.ok(open.has(requestId)),
      });
      await lifecycle("late", "running", sessionId);
      await pass(WAKE_MS);
      expect(requests).toHaveLength(0);

      open.clear();
      await poll(60_000);
      expect(requests).toHaveLength(1);
      await stop();
    },
  );

  it("follows the configuration, and logs each distinct reason that it is unusable", async () => {
    const warning = spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const config = createHeartbeatConfig();
    config.surface.heartbeat.cron = "61 * * * *";
    const loadConfig = spyOn(utils, "getCoreConfig")
      .mockResolvedValueOnce(config)
      .mockRejectedValueOnce(new Error("Unsupported core config version: 99"))
      .mockRejectedValueOnce(new Error("Unsupported core config version: 99"))
      .mockRejectedValueOnce(new Error("YAML Parse error: Unexpected token"));
    try {
      const { pass, requests, stop } = await startHeartbeatWithRequests({ config: undefined });
      await pass(1);
      expect(requests).toHaveLength(0);
      await pass(WAKE_MS);
      expect(requests).toHaveLength(1);

      const reasonsOf = (message: string) =>
        warning.mock.calls
          .filter(([logged]) => String(logged).startsWith(message))
          .map(([, context]) => Object(context).errorMessage);
      expect(reasonsOf("core-config reload failed")).toEqual([
        "Unsupported core config version: 99",
        "YAML Parse error: Unexpected token",
      ]);
      const cronReasons = reasonsOf("heartbeat cron is unusable");
      expect(cronReasons).toHaveLength(1);
      expect(cronReasons[0]).toContain("61");
      await stop();
    } finally {
      loadConfig.mockRestore();
      warning.mockRestore();
    }
  });
});
