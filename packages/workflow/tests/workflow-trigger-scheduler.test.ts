import { describe, expect, it, spyOn } from "bun:test";
import { Logger } from "@stanley2058/simple-module-logger";
import { Panic, Result, TaggedError } from "better-result";
import {
  type FetchOptions,
  type Message,
  type PublishOptions,
  type RawBus,
  type RawDeliveryHandler,
  type SubscriptionOptions,
} from "@stanley2058/lilac-event-bus";
import { computeNextCronAtMsResult } from "../src/cron";
import type { WorkflowProgressCardService } from "../src/workflow-progress-projector";
import { formatWorkflowErrorForLog } from "../src/workflow-error-log";
import { WorkflowTriggerScheduler } from "../src/workflow-trigger-scheduler";

import { openWorkflowHarness } from "./helpers/workflow-harness";
import { run } from "./helpers/workflow-records";
import { createRevision, trigger } from "./helpers/workflow-trigger";

class SchedulerLogFailure extends TaggedError("SchedulerLogFailure")<{
  readonly cause: unknown;
  readonly message: string;
}> {}
class CapturingRawBus implements RawBus {
  readonly messages: Array<Omit<Message<unknown>, "id" | "ts">> = [];
  async publish<TData>(message: Omit<Message<TData>, "id" | "ts">, _options: PublishOptions) {
    this.messages.push(message);
    return { id: `${this.messages.length}-0`, cursor: `${this.messages.length}-0` };
  }
  async subscribe(_topic: string, _options: SubscriptionOptions, _handler: RawDeliveryHandler) {
    return Result.ok({
      done: Promise.resolve(Result.ok(undefined)),
      stop: async () => Result.ok(undefined),
    });
  }
  async fetch(_topic: string, _options: FetchOptions) {
    return { messages: [] };
  }
  async close() {}
}
describe("workflow trigger scheduler", () => {
  it("redacts TaggedError catch-all logging without exposing cause", () => {
    const projected = formatWorkflowErrorForLog(
      new SchedulerLogFailure({
        cause: new Error("private cause"),
        message: "token=secret-scheduler-token",
      }),
    );
    expect(projected).toEqual({
      errorTag: "SchedulerLogFailure",
      errorMessage: "token=<redacted>",
    });
    expect(JSON.stringify(projected)).not.toContain("private cause");
    expect(JSON.stringify(projected)).not.toContain("secret-scheduler-token");
  });

  it("computes the next cron time and returns invalid schedules as values", () => {
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    expect(computeNextCronAtMsResult({ expr: "*/5 * * * *" }, now)).toEqual(Result.ok(now));
    expect(computeNextCronAtMsResult({ expr: "0 9 * * *", tz: "Asia/Taipei" }, now)).toEqual(
      Result.ok(Date.UTC(2026, 0, 2, 1, 0, 0)),
    );
    const invalid = computeNextCronAtMsResult({ expr: "* * *" }, now);
    expect(invalid.status).toBe("error");
    if (invalid.status === "error") expect(invalid.error._tag).toBe("WorkflowCronInvalid");
  });

  it("fires the immutable trusted owner snapshot directly into the queue", async () => {
    const raw = new CapturingRawBus();
    await using harness = openWorkflowHarness({ raw });
    const { store, bus } = harness;
    createRevision(store);
    store.createTrigger(trigger());
    const scheduler = new WorkflowTriggerScheduler({ bus, store, now: () => 100 });
    await scheduler.tick();
    const storedTrigger = store.getTrigger("trigger-1").unwrap();
    const fired = storedTrigger?.lastRunId ? store.getRun(storedTrigger.lastRunId).unwrap() : null;
    expect(fired).toMatchObject({
      state: "queued",
      revisionId: "revision-1",
      origin: { client: "discord", userId: "owner-1" },
    });
    expect(raw.messages.some((message) => message.type === "evt.workflow.run.changed")).toBe(true);
  });
  it("preserves progress-card Panic after atomically firing the trigger", async () => {
    await using harness = openWorkflowHarness({ raw: new CapturingRawBus() });
    const { store, bus } = harness;
    const panic = new Panic({ message: "progress card defect" });
    const progressCards: WorkflowProgressCardService = {
      resolveTarget: () => "discord",
      ensureInitialCard: async () => {
        throw panic;
      },
      requestProjection: () => {},
    };
    createRevision(store);
    store.createTrigger({
      ...trigger(),
      progressTarget: {
        platform: "discord",
        channelId: "scheduled-channel",
        replyToMessageId: null,
      },
    });
    const scheduler = new WorkflowTriggerScheduler({
      bus,
      store,
      progressCards,
      now: () => 100,
    });
    await expect(scheduler.tick()).rejects.toBe(panic);
    const storedTrigger = store.getTrigger("trigger-1").unwrap();
    expect(storedTrigger).toMatchObject({ state: "active", nextFireAt: null });
    expect(
      storedTrigger?.lastRunId ? store.getRun(storedTrigger.lastRunId).unwrap() : null,
    ).toMatchObject({ state: "queued", terminalAt: null });
  });
  it("logs scheduled progress-card failures with run context and redaction", async () => {
    await using harness = openWorkflowHarness({ raw: new CapturingRawBus() });
    const { store, bus } = harness;
    const warning = spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const progressCards: WorkflowProgressCardService = {
      resolveTarget: () => "discord",
      ensureInitialCard: async () => {
        throw new Error("token=secret-scheduled-card");
      },
      requestProjection: () => {},
    };
    try {
      createRevision(store);
      store.createTrigger({
        ...trigger(),
        progressTarget: {
          platform: "discord",
          channelId: "scheduled-channel",
          replyToMessageId: null,
        },
      });
      const scheduler = new WorkflowTriggerScheduler({
        bus,
        store,
        progressCards,
        now: () => 100,
      });

      await scheduler.tick();

      const runId = store.getTrigger("trigger-1").unwrap()?.lastRunId;
      const logged = JSON.stringify(warning.mock.calls);
      expect(runId).toBeTruthy();
      expect(logged).toContain(runId ?? "missing-run-id");
      expect(logged).toContain("token=<redacted>");
      expect(logged).not.toContain("secret-scheduled-card");
    } finally {
      warning.mockRestore();
    }
  });
  it("warns when a cron trigger loses its slot because all run slots are taken", async () => {
    await using harness = openWorkflowHarness({ raw: new CapturingRawBus() });
    const { store, bus } = harness;
    const warning = spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const info = spyOn(Logger.prototype, "info").mockImplementation(() => {});
    const definition = { kind: "cron", expression: "* * * * *", timezone: "UTC" } as const;
    try {
      createRevision(store);
      for (const triggerId of ["trigger-1", "trigger-2"])
        store.createTrigger({ ...trigger(), triggerId, definition });
      let now = 100;
      const scheduler = new WorkflowTriggerScheduler({
        bus,
        store,
        now: () => now,
        getMaxActiveRuns: () => 1,
      });

      await scheduler.tick();
      expect(warning.mock.calls).toEqual([
        [
          "Workflow trigger skipped a run because all run slots are taken",
          { triggerId: "trigger-2", fireAt: 100, nextFireAt: 60_000, maxActiveRuns: 1 },
        ],
      ]);

      // The first trigger has a run that is still active, which its policy lets skip the slot.
      now = 60_000;
      await scheduler.tick();
      expect(warning.mock.calls.map(([, context]) => context)).toMatchObject([
        { triggerId: "trigger-2", fireAt: 100 },
        { triggerId: "trigger-2", fireAt: 60_000 },
      ]);
      expect(info.mock.calls).toEqual([
        [
          "Workflow trigger skipped a run because its previous run is still active",
          {
            triggerId: "trigger-1",
            fireAt: 60_000,
            nextFireAt: 120_000,
            lastRunId: store.getTrigger("trigger-1").unwrap()?.lastRunId,
          },
        ],
      ]);
    } finally {
      warning.mockRestore();
      info.mockRestore();
    }
  });
  it("defers a timestamp trigger at global capacity and fires after capacity is released", async () => {
    const raw = new CapturingRawBus();
    await using harness = openWorkflowHarness({ raw });
    const { store, bus } = harness;
    createRevision(store);
    store.createRun(run("ordinary-active-run"));
    store.createTrigger(trigger());
    const scheduler = new WorkflowTriggerScheduler({
      bus,
      store,
      now: () => 100,
      getMaxActiveRuns: () => 1,
    });
    await scheduler.tick();
    expect(store.getTrigger("trigger-1").unwrap()).toMatchObject({
      state: "active",
      nextFireAt: 100,
      lastFireAt: null,
      lastRunId: null,
    });
    expect(store.listRuns().unwrap()).toHaveLength(1);
    expect(
      store.transitionRun({
        runId: "ordinary-active-run",
        from: "queued",
        to: "cancelled",
        now: 101,
      }),
    ).toBe(true);
    await scheduler.tick();
    const storedTrigger = store.getTrigger("trigger-1").unwrap();
    expect(storedTrigger).toMatchObject({ state: "active", nextFireAt: null });
    expect(storedTrigger?.lastRunId).toBeTruthy();
    expect(store.countActiveRuns()).toBe(1);
  });
});

it("awaits an active trigger tick during stop", async () => {
  await using harness = openWorkflowHarness({ raw: new CapturingRawBus() });
  const { store, bus } = harness;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<number>();
  createRevision(store);
  store.createTrigger(trigger());
  const scheduler = new WorkflowTriggerScheduler({
    bus,
    store,
    now: () => 100,
    getMaxActiveRuns: () => {
      entered.resolve();
      return release.promise;
    },
  });
  const tick = scheduler.tick();
  await entered.promise;
  let stopped = false;
  const stop = scheduler.stop().then(() => {
    stopped = true;
  });
  await Promise.resolve();
  expect(stopped).toBe(false);
  release.resolve(100);
  await tick;
  await stop;
  expect(stopped).toBe(true);
});

it("lists only timestamp triggers awaiting completion", async () => {
  await using harness = openWorkflowHarness({ raw: new CapturingRawBus() });
  const { store, bus } = harness;
  createRevision(store);
  store.createTrigger(trigger());
  await new WorkflowTriggerScheduler({ bus, store, now: () => 100 }).tick();
  const fired = store.getTrigger("trigger-1").unwrap();
  if (!fired?.lastRunId) throw new Error("Missing scheduled run");
  store.transitionTrigger({ triggerId: "trigger-1", from: "active", to: "completed", now: 101 });
  const base = { ...trigger(), nextFireAt: null, lastRunId: fired.lastRunId };
  store.createTrigger({ ...base, triggerId: "awaiting" });
  store.createTrigger({ ...base, triggerId: "scheduled", nextFireAt: 200 });
  store.createTrigger({ ...base, triggerId: "unfired", lastRunId: null });
  store.createTrigger({
    ...base,
    triggerId: "recurring",
    definition: { kind: "cron", expression: "* * * * *", timezone: null },
  });
  expect(
    store
      .listTriggers({ state: "active", awaitingTimestampCompletion: true })
      .unwrap()
      .map((item) => item.triggerId),
  ).toEqual(["awaiting"]);
});
