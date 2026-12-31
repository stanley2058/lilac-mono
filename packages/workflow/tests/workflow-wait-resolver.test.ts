import { describe, expect, it, spyOn } from "bun:test";
import {
  lilacEventTypes,
  type FetchOptions,
  type Message,
  type PublishOptions,
  type RawBus,
  type SubscriptionOptions,
} from "@stanley2058/lilac-event-bus";
import { Panic } from "better-result";
import {
  subscribeForTest,
  testDeliveriesRemainOpenOnPolicyStop,
  testDeliveryActions,
  type TestRawMessageHandler,
} from "../../event-bus/tests/helpers/result-raw-bus";
import {
  DurableWorkflowSqliteDriverFailure,
  DurableWorkflowStore,
} from "../src/durable-workflow-store";
import { shouldSuppressRouterForWorkflowReply } from "../src/workflow-router-suppression";
import { openWorkflowHarness } from "./helpers/workflow-harness";
import { createRunAndWait, pendingWait, replyMatch, waitFor } from "./helpers/workflow-wait";
class IdleRawBus implements RawBus {
  readonly subscribe = subscribeForTest;
  private sequence = 0;
  private readonly watermarks = new Map<string, string>();
  private readonly history: Message<unknown>[];
  private readonly subscriptions: Array<{
    topic: string;
    handler: TestRawMessageHandler;
  }> = [];
  constructor(history: readonly Message<unknown>[] = []) {
    this.history = [...history];
  }
  async publish<TData>(message: Omit<Message<TData>, "id" | "ts">, _options: PublishOptions) {
    const id = `${++this.sequence}-0`;
    this.watermarks.set(message.topic, id);
    const stored: Message<unknown> = { ...message, id, ts: Date.now() };
    this.history.push(stored);
    for (const subscription of this.subscriptions) {
      if (subscription.topic !== message.topic) continue;
      await subscription.handler(stored, id);
    }
    return { id, cursor: id };
  }
  async openTestSubscription(
    topic: string,
    options: SubscriptionOptions,
    handler: TestRawMessageHandler,
  ) {
    const subscription = { topic, handler };
    this.subscriptions.push(subscription);
    const offset = options.mode === "tail" ? options.offset : undefined;
    if (offset?.type === "begin" || offset?.type === "cursor") {
      const topicHistory = this.history.filter((message) => message.topic === topic);
      const requestedCursor = offset.type === "cursor" ? offset.cursor : null;
      const start =
        requestedCursor !== null
          ? topicHistory.findIndex((message) => message.id === requestedCursor) + 1
          : 0;
      for (const message of topicHistory.slice(Math.max(0, start))) {
        await subscription.handler(message, message.id);
      }
    }
    return {
      stop: async () => {
        const index = this.subscriptions.indexOf(subscription);
        if (index >= 0) this.subscriptions.splice(index, 1);
      },
    };
  }
  async fetch(topic: string, _options: FetchOptions) {
    return {
      messages: this.history
        .filter((message) => message.topic === topic)
        .map((message) => ({ msg: message, cursor: message.id })),
    };
  }
  async watermark(topic: string) {
    return this.watermarks.get(topic) ?? null;
  }
  async close() {}
}
class ConfigurablePublicationFailureRawBus extends IdleRawBus {
  barrierFailure: Error | null = null;
  override async publish<TData>(
    message: Omit<Message<TData>, "id" | "ts">,
    options: PublishOptions,
  ) {
    if (message.type === lilacEventTypes.EvtWorkflowWaitResolverBarrier && this.barrierFailure) {
      throw this.barrierFailure;
    }
    return await super.publish(message, options);
  }
}
class StopFailingRawBus extends IdleRawBus {
  subscriptionStops = 0;
  subscriptionStopFailure: Error | null = null;
  override async openTestSubscription(
    topic: string,
    options: SubscriptionOptions,
    handler: TestRawMessageHandler,
  ) {
    const subscription = await super.openTestSubscription(topic, options, handler);
    return {
      stop: async () => {
        this.subscriptionStops += 1;
        if (this.subscriptionStopFailure) throw this.subscriptionStopFailure;
        await subscription.stop();
      },
    };
  }
}
class HeartbeatTrackingWaitStore extends DurableWorkflowStore {
  readonly resolverLeaseRefreshes: number[] = [];
  override refreshWorkflowWaitResolverLease(ownerId: string, now: number): boolean {
    this.resolverLeaseRefreshes.push(now);
    return super.refreshWorkflowWaitResolverLease(ownerId, now);
  }
}
class LeaseTrackingWaitStore extends DurableWorkflowStore {
  resolverLeaseReleases = 0;
  private nextLeaseClaimObserver: (() => void) | null = null;
  observeNextLeaseClaim(): Promise<void> {
    return new Promise((resolve) => {
      this.nextLeaseClaimObserver = resolve;
    });
  }
  override claimWorkflowWaitResolverLease(
    input: Parameters<DurableWorkflowStore["claimWorkflowWaitResolverLease"]>[0],
  ): boolean {
    const claimed = super.claimWorkflowWaitResolverLease(input);
    const observer = this.nextLeaseClaimObserver;
    this.nextLeaseClaimObserver = null;
    observer?.();
    return claimed;
  }
  override releaseWorkflowWaitResolverLease(ownerId: string): void {
    this.resolverLeaseReleases += 1;
    super.releaseWorkflowWaitResolverLease(ownerId);
  }
}
class LeaseLosingWaitStore extends LeaseTrackingWaitStore {
  override isWorkflowWaitResolverLeaseOwner(): boolean {
    return false;
  }
}
class CheckpointRejectingWaitStore extends DurableWorkflowStore {
  checkpointAttempts = 0;
  override advanceWorkflowWaitResolverCheckpoint(): boolean {
    this.checkpointAttempts += 1;
    return false;
  }
}
class CompletingRawBus extends IdleRawBus {
  subscriptionCount = 0;
  subscriptionAttempts = 0;
  private failingSubscriptions = 0;
  private readonly completions: Array<{
    promise: Promise<void>;
    resolve: () => void;
    reject: (reason?: unknown) => void;
  }> = [];
  private nextSubscriptionObserver: (() => void) | null = null;
  observeNextSubscription(): Promise<void> {
    return new Promise((resolve) => {
      this.nextSubscriptionObserver = resolve;
    });
  }
  failNextSubscriptions(count: number): void {
    this.failingSubscriptions = count;
  }
  terminate(index: number, error?: unknown): void {
    const completion = this.completions[index];
    if (!completion) throw new Error(`Missing subscription completion ${index}`);
    if (error === undefined) completion.resolve();
    else completion.reject(error);
  }
  override async openTestSubscription(
    topic: string,
    options: SubscriptionOptions,
    handler: TestRawMessageHandler,
  ) {
    this.subscriptionAttempts += 1;
    if (this.failingSubscriptions > 0) {
      this.failingSubscriptions -= 1;
      throw new Error("simulated subscription startup failure");
    }
    const subscription = await super.openTestSubscription(topic, options, handler);
    const completion = Promise.withResolvers<void>();
    this.completions.push(completion);
    this.subscriptionCount += 1;
    const observer = this.nextSubscriptionObserver;
    this.nextSubscriptionObserver = null;
    observer?.();
    return {
      done: completion.promise,
      stop: async () => {
        completion.resolve();
        await subscription.stop();
      },
    };
  }
}
function refuse(): never {
  throw new DurableWorkflowSqliteDriverFailure({ code: "SQLITE_FULL", message: "full" });
}
describe("WorkflowWaitResolver", () => {
  it("paces lease heartbeats independently of timer polls and adapter events", async () => {
    await using harness = openWorkflowHarness({
      Store: HeartbeatTrackingWaitStore,
      raw: new IdleRawBus(),
    });
    const { store, bus } = harness;
    let now = 100;
    const resolver = harness.resolver({
      now: () => now,
      pollMs: 1000000,
      leaseHeartbeatMs: 1000,
    });
    const publishAdapterEvent = async (messageId: string): Promise<void> => {
      await bus.publish(lilacEventTypes.EvtAdapterMessageCreated, {
        platform: "discord",
        channelId: "unused-channel",
        messageId,
        userId: "user-1",
        text: "unused",
        ts: now,
        raw: {},
      });
    };
    await resolver.start();
    expect(store.resolverLeaseRefreshes).toEqual([]);
    now = 350;
    await resolver.reconcileTimers();
    now = 600;
    await publishAdapterEvent("early-event");
    now = 1099;
    await resolver.reconcileTimers();
    expect(store.resolverLeaseRefreshes).toEqual([]);
    now = 1100;
    await publishAdapterEvent("due-event");
    await publishAdapterEvent("same-time-event");
    expect(store.resolverLeaseRefreshes).toEqual([1100]);
    now = 2100;
    await resolver.reconcileTimers();
    expect(store.resolverLeaseRefreshes).toEqual([1100, 2100]);
  });
  it("checks lease ownership without refreshing before timer side effects", async () => {
    await using harness = openWorkflowHarness({ raw: new IdleRawBus() });
    const { store } = harness;
    let now = 50;
    const resolver = harness.resolver({
      now: () => now,
      pollMs: 1000000,
      leaseHeartbeatMs: 1000,
    });
    createRunAndWait(store, {
      runId: "lease-lost-sleep",
      operationId: "sleep-1",
      wait: pendingWait({ match: { kind: "sleep" }, dueAt: 100 }),
    });
    await resolver.start();
    expect(
      store.claimWorkflowWaitResolverLease({
        ownerId: "successor",
        now: 60,
        staleBefore: Number.MAX_SAFE_INTEGER,
      }),
    ).toBe(true);
    now = 100;
    await resolver.reconcileTimers();
    expect(store.getWait("lease-lost-sleep", "sleep-1").unwrap()?.state).toBe("pending");
    expect(store.isWorkflowWaitResolverLeaseOwner("successor")).toBe(true);
  });

  for (const termination of ["completion", "failure"] as const) {
    it(`releases its lease and resubscribes after unexpected subscription ${termination}`, async () => {
      const raw = new CompletingRawBus();
      await using harness = openWorkflowHarness({ Store: LeaseTrackingWaitStore, raw });
      const { store } = harness;
      const resolver = harness.resolver({
        pollMs: 1000000,
        subscriptionRecoveryRetryMs: 0,
      });
      await resolver.start();
      const resubscribed = raw.observeNextSubscription();
      raw.terminate(0, termination === "failure" ? new Error("subscription failed") : undefined);
      await resubscribed;
      expect(raw.subscriptionCount).toBe(2);
      expect(store.resolverLeaseReleases).toBe(1);
      expect(
        store.claimWorkflowWaitResolverLease({
          ownerId: "competing-resolver",
          now: Date.now(),
          staleBefore: Number.MIN_SAFE_INTEGER,
        }),
      ).toBe(false);
    });
  }
  it("continues subscription recovery beyond transient startup failures", async () => {
    const raw = new CompletingRawBus();
    await using harness = openWorkflowHarness({ Store: LeaseTrackingWaitStore, raw });
    const { store } = harness;
    const resolver = harness.resolver({
      pollMs: 1000000,
      subscriptionRecoveryRetryMs: 0,
    });
    await resolver.start();
    raw.failNextSubscriptions(6);
    const resubscribed = raw.observeNextSubscription();
    raw.terminate(0, new Error("subscription failed"));
    await resubscribed;
    expect(raw.subscriptionAttempts).toBe(8);
    expect(raw.subscriptionCount).toBe(2);
    expect(store.resolverLeaseReleases).toBe(7);
  });
  it("keeps the startup failure primary when subscription cleanup returns an error", async () => {
    const raw = new StopFailingRawBus();
    raw.subscriptionStopFailure = new Error("cleanup unavailable");
    await using harness = openWorkflowHarness({ Store: LeaseLosingWaitStore, raw });
    const { store } = harness;
    const resolver = harness.resolver();
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(resolver.start()).rejects.toMatchObject({
        message: "Ordered workflow wait resolver lease was lost during startup",
      });
      expect(raw.subscriptionStops).toBe(1);
      expect(store.resolverLeaseReleases).toBe(0);
    } finally {
      logged.mockRestore();
    }
  });
  it("releases its lease when it is stopped while its subscription starts", async () => {
    const raw = new CompletingRawBus();
    await using harness = openWorkflowHarness({ Store: LeaseTrackingWaitStore, raw });
    const { store } = harness;
    const resolver = harness.resolver();
    const successor = harness.resolver({ leaseAcquireTimeoutMs: 0 });
    const stopped = raw.observeNextSubscription().then(() => resolver.stop());
    await expect(resolver.start()).rejects.toMatchObject({
      message: "Ordered workflow wait resolver lease was lost during startup",
    });
    await stopped;
    expect(store.resolverLeaseReleases).toBe(1);
    await successor.start();
  });
  it("releases its lease when the public stop adapter rejects a cleanup Result", async () => {
    const raw = new StopFailingRawBus();
    await using harness = openWorkflowHarness({ Store: LeaseTrackingWaitStore, raw });
    const { store } = harness;
    const resolver = harness.resolver();
    try {
      await resolver.start();
      raw.subscriptionStopFailure = new Error("cleanup unavailable");
      await expect(resolver.stop()).rejects.toMatchObject({ _tag: "EventDeliveryStopFailed" });
      expect(store.resolverLeaseReleases).toBe(1);
    } finally {
      raw.subscriptionStopFailure = null;
    }
  });
  it("does not recover a subscription completed by intentional stop", async () => {
    const raw = new CompletingRawBus();
    await using harness = openWorkflowHarness({ raw });

    const resolver = harness.resolver({
      pollMs: 1000000,
      subscriptionRecoveryRetryMs: 0,
    });
    await resolver.start();
    await resolver.stop();
    await Promise.resolve();
    expect(raw.subscriptionCount).toBe(1);
  });
  it("clears reconciliation state and preserves barrier publication Panic identity", async () => {
    const raw = new ConfigurablePublicationFailureRawBus();
    await using harness = openWorkflowHarness({ raw });
    const { store } = harness;
    const panic = new Panic({ message: "barrier publication defect" });
    let now = 50;
    const resolver = harness.resolver({
      now: () => now,
      pollMs: 1000000,
    });
    try {
      createRunAndWait(store, {
        runId: "barrier-panic-run",
        operationId: "barrier-panic-wait",
        wait: pendingWait({ match: replyMatch(), deadlineAt: 100 }),
      });
      await resolver.start();
      now = 100;
      raw.barrierFailure = panic;
      await expect(resolver.reconcileTimers()).rejects.toBe(panic);
      expect(store.getWait("barrier-panic-run", "barrier-panic-wait").unwrap()?.state).toBe(
        "pending",
      );
      raw.barrierFailure = null;
      now = 5101;
      await resolver.reconcileTimers();
      await resolver.reconcileTimers();
      expect(store.getWait("barrier-panic-run", "barrier-panic-wait").unwrap()?.state).toBe(
        "expired",
      );
    } finally {
      raw.barrierFailure = null;
    }
  });
  it("enforces one ordered resolver consumer and releases its durable lease", async () => {
    const raw = new IdleRawBus();
    await using harness = openWorkflowHarness({ raw });

    const first = harness.resolver({ now: () => 100 });
    const second = harness.resolver({
      now: () => 100,
      leaseAcquireTimeoutMs: 10,
      leaseRetryMs: 2,
    });
    await first.start();
    await expect(second.start()).rejects.toThrow("ordered workflow wait resolver");
    await first.stop();
    await second.start();
    await second.stop();
  });
  it("waits for and takes over a crashed resolver lease after it becomes stale", async () => {
    await using harness = openWorkflowHarness({
      Store: LeaseTrackingWaitStore,
      raw: new IdleRawBus(),
    });
    const { store } = harness;
    let now = 100;
    const crashed = harness.resolver({
      now: () => now,
      leaseStaleMs: 20,
    });
    const replacement = harness.resolver({
      now: () => now,
      leaseStaleMs: 20,
      leaseAcquireTimeoutMs: 200,
      leaseRetryMs: 0,
    });
    await crashed.start();
    const acquisitionAttempted = store.observeNextLeaseClaim();
    const takeover = replacement.start();
    await acquisitionAttempted;
    now = 121;
    await takeover;
  });
  it("resumes after its durable checkpoint and processes replies published during downtime", async () => {
    const raw = new IdleRawBus([
      {
        topic: "evt.adapter",
        id: "checkpoint-1",
        ts: 10,
        type: lilacEventTypes.EvtAdapterMessageCreated,
        key: "irrelevant",
        data: {
          platform: "discord",
          channelId: "other-channel",
          messageId: "irrelevant",
          userId: "user-1",
          text: "ignore",
          ts: 10,
        },
      },
    ]);
    await using harness = openWorkflowHarness({ raw });
    const { store, bus } = harness;
    const first = harness.resolver({ now: () => 15 });
    const restarted = harness.resolver({ now: () => 200 });
    createRunAndWait(store, {
      runId: "checkpoint-run",
      operationId: "checkpoint-wait",
      wait: pendingWait({ match: replyMatch({ messageId: "anchor-1" }), deadlineAt: 20 }),
    });
    await first.start();
    await first.stop();
    expect(store.getWorkflowWaitResolverCheckpoint("evt.adapter")).toBe("checkpoint-1");
    await bus.publish(lilacEventTypes.EvtAdapterMessageCreated, {
      platform: "discord",
      channelId: "channel-1",
      messageId: "reply-during-downtime",
      userId: "user-1",
      text: "resume",
      ts: 19,
      raw: { discord: { replyToMessageId: "anchor-1" } },
    });
    expect(store.getWait("checkpoint-run", "checkpoint-wait").unwrap()?.state).toBe("pending");
    await restarted.start();
    expect(store.getWait("checkpoint-run", "checkpoint-wait").unwrap()).toMatchObject({
      state: "resolved",
      result: { messageId: "reply-during-downtime", text: "resume" },
    });
  });
  it("does not advance the tail when the SQLite checkpoint cannot advance", async () => {
    const raw = new IdleRawBus([
      {
        topic: "evt.adapter",
        id: "checkpoint-rejected",
        ts: 10,
        type: lilacEventTypes.EvtAdapterMessageCreated,
        key: "irrelevant",
        data: {
          platform: "discord",
          channelId: "other-channel",
          messageId: "irrelevant",
          userId: "user-1",
          text: "ignore",
          ts: 10,
        },
      },
    ]);
    const actions: string[] = [];
    testDeliveryActions.set(raw, actions);
    testDeliveriesRemainOpenOnPolicyStop.add(raw);
    await using harness = openWorkflowHarness({ Store: CheckpointRejectingWaitStore, raw });
    const { store } = harness;
    const resolver = harness.resolver({ now: () => 20 });
    await resolver.start();
    expect(store.checkpointAttempts).toBe(1);
    expect(store.getWorkflowWaitResolverCheckpoint("evt.adapter")).toBeNull();
    expect(actions).toEqual(["stop"]);
  });
  it("takes its lease again after the database refused it", async () => {
    const raw = new CompletingRawBus();
    await using harness = openWorkflowHarness({ raw });
    const { store } = harness;
    const resolver = harness.resolver({ pollMs: 1000000, subscriptionRecoveryRetryMs: 0 });
    await resolver.start();
    const claimed = spyOn(store, "claimWorkflowWaitResolverLease").mockImplementationOnce(refuse);
    const resubscribed = raw.observeNextSubscription();
    raw.terminate(0, new Error("subscription failed"));
    await resubscribed;
    expect(claimed).toHaveBeenCalledTimes(2);
  });
  it("stops the tail before a reply whose decision the database refused", async () => {
    const raw = new IdleRawBus([
      {
        topic: "evt.adapter",
        id: "refused-reply",
        ts: 10,
        type: lilacEventTypes.EvtAdapterMessageCreated,
        key: "reply",
        data: {
          platform: "discord",
          channelId: "channel-1",
          messageId: "reply-1",
          userId: "user-1",
          text: "resume",
          ts: 10,
          raw: {},
        },
      },
    ]);
    const actions: string[] = [];
    testDeliveryActions.set(raw, actions);
    testDeliveriesRemainOpenOnPolicyStop.add(raw);
    await using harness = openWorkflowHarness({ raw });
    const { store } = harness;
    spyOn(store, "decideAdapterReply").mockImplementationOnce(refuse);
    const resolver = harness.resolver({ now: () => 20 });
    await resolver.start();
    expect(actions).toEqual(["park-pending"]);
    expect(store.getWorkflowWaitResolverCheckpoint("evt.adapter")).toBeNull();
  });
  it("resolves a sleep whose end the database refused at the next look", async () => {
    await using harness = openWorkflowHarness({ raw: new IdleRawBus() });
    const { store } = harness;
    createRunAndWait(store, {
      runId: "refused-sleep",
      operationId: "sleep-1",
      wait: pendingWait({ match: { kind: "sleep" }, dueAt: 100 }),
    });
    const resolver = harness.resolver({ now: () => 200, pollMs: 1000000 });
    spyOn(store, "transitionWait").mockImplementationOnce(refuse);
    await resolver.start();
    expect(store.getWait("refused-sleep", "sleep-1").unwrap()?.state).toBe("claimed");
    await resolver.reconcileTimers();
    expect(store.getWait("refused-sleep", "sleep-1").unwrap()?.state).toBe("resolved");
  });
  it("replays an offline reply, persists its cursor, and suppresses the router for a week", async () => {
    await using harness = openWorkflowHarness({ raw: new IdleRawBus() });
    const { store } = harness;
    const event = {
      platform: "discord" as const,
      channelId: "channel-1",
      messageId: "reply-1",
      userId: "user-1",
      text: "continue",
      ts: 20,
      raw: { discord: { replyToMessageId: "anchor-1" } },
    };
    createRunAndWait(store, {
      runId: "reply-wait",
      operationId: "wait-1",
      wait: pendingWait({ match: replyMatch({ messageId: "anchor-1" }), deadlineAt: 1000 }),
    });
    const resolver = harness.resolver({
      now: () => 20,
      pollMs: 10,
    });
    await resolver.start();
    await resolver.resolveAdapterEvent({ ...event, messageId: "historical", ts: 2 }, "0-1");
    await resolver.resolveAdapterEvent({ ...event, messageId: "late", ts: 1001 }, "0-2");
    expect(store.getWait("reply-wait", "wait-1").unwrap()?.state).toBe("pending");
    expect(
      shouldSuppressRouterForWorkflowReply({
        store,
        event: { ...event, messageId: "exact", ts: 1000 },
        now: 20,
      }).suppress,
    ).toBe(false);
    await resolver.resolveAdapterEvent(event, "1-0");
    await waitFor(() => store.getWait("reply-wait", "wait-1").unwrap()?.state === "resolved");
    const resolved = store.getWait("reply-wait", "wait-1").unwrap();
    expect(resolved).toMatchObject({
      resolverCursor: "1-0",
      result: { text: "continue", messageId: "reply-1" },
    });
    expect(shouldSuppressRouterForWorkflowReply({ store, event, now: 21 }).suppress).toBe(true);
    expect(shouldSuppressRouterForWorkflowReply({ store, event, now: 22 }).suppress).toBe(true);
    expect(
      shouldSuppressRouterForWorkflowReply({ store, event, now: 19 + 7 * 24 * 60 * 60_000 })
        .suppress,
    ).toBe(true);
    expect(
      shouldSuppressRouterForWorkflowReply({ store, event, now: 20 + 7 * 24 * 60 * 60_000 })
        .suppress,
    ).toBe(false);
  });

  it("expires an exact-deadline reply deterministically regardless of resolver order", async () => {
    await using harness = openWorkflowHarness({ raw: new IdleRawBus() });
    const { store } = harness;
    const resolver = harness.resolver({
      now: () => 100,
    });
    const event = {
      platform: "discord" as const,
      channelId: "channel-1",
      messageId: "reply-at-deadline",
      userId: "user-1",
      text: "continue",
      ts: 100,
      raw: { discord: { replyToMessageId: "anchor-1" } },
    };
    createRunAndWait(store, {
      runId: "exact-deadline",
      operationId: "wait-1",
      wait: pendingWait({ match: replyMatch({ messageId: "anchor-1" }), deadlineAt: 100 }),
    });
    await resolver.start();
    await resolver.resolveAdapterEvent(event, "1-0");
    expect(store.getWait("exact-deadline", "wait-1").unwrap()?.state).toBe("pending");
    await resolver.reconcileTimers();
    expect(store.getWait("exact-deadline", "wait-1").unwrap()?.state).toBe("expired");
    await resolver.resolveAdapterEvent(event, "1-1");
    expect(store.getWait("exact-deadline", "wait-1").unwrap()?.state).toBe("expired");
  });
  it("resolves sleeps once, expires reply deadlines, and recovers both after restart", async () => {
    await using harness = openWorkflowHarness({ raw: new IdleRawBus() });
    let { store } = harness;
    let now = 50;
    const resolver = harness.resolver({
      now: () => now,
      pollMs: 5,
    });
    createRunAndWait(store, {
      runId: "sleep-wait",
      operationId: "sleep-1",
      wait: pendingWait({ match: { kind: "sleep" }, dueAt: 100 }),
    });
    createRunAndWait(store, {
      runId: "timeout-wait",
      operationId: "reply-2",
      wait: pendingWait({ match: replyMatch(), deadlineAt: 90 }),
    });
    await resolver.start();
    await resolver.stop();
    expect(store.getWait("sleep-wait", "sleep-1").unwrap()?.state).toBe("pending");
    store.close();
    store = harness.reopenStore();
    now = 100;
    const restarted = harness.resolver({
      store,
      now: () => now,
      pollMs: 5,
    });
    await restarted.start();
    await waitFor(() => store.getWait("sleep-wait", "sleep-1").unwrap()?.state === "resolved");
    await waitFor(() => store.getWait("timeout-wait", "reply-2").unwrap()?.state === "expired");
    expect(store.getWait("sleep-wait", "sleep-1").unwrap()?.result).toMatchObject({
      dueAt: 100,
    });
  });
});
