import { expect, it } from "bun:test";
import { join } from "node:path";

import { lilacEventTypes, type LilacMessageForTopic } from "@stanley2058/lilac-event-bus";
import { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import { WorkflowTriggerScheduler } from "@stanley2058/lilac-workflow/workflow-trigger-scheduler";
import { WorkflowWaitResolver } from "@stanley2058/lilac-workflow/workflow-wait-resolver";
import { Result } from "better-result";

import {
  createRealCoreBusFixture,
  requireBusOk,
  withBusDeadline,
} from "../../../../packages/request-delivery/tests/helpers/real-core-bus";
import { migratedWorkflowDb } from "../../../../packages/workflow/tests/helpers/migrated-workflow-db";
import {
  createRevision,
  trigger,
} from "../../../../packages/workflow/tests/helpers/workflow-trigger";
import {
  createRunAndWait,
  waitFor,
} from "../../../../packages/workflow/tests/helpers/workflow-wait";
import { workflowStoreValue } from "../../../../packages/workflow/tests/workflow-store-test-helpers";

it("delivers scheduled run and progress events through Redis exactly once across repeated ticks", async () => {
  const f = await createRealCoreBusFixture();
  const store = new DurableWorkflowStore(migratedWorkflowDb(join(f.directory, "workflow.sqlite")));
  const received: LilacMessageForTopic<"evt.workflow">[] = [];
  const delivered = Promise.withResolvers<void>();
  const subscription = requireBusOk(
    await f.bus.subscribeTopic(
      "evt.workflow",
      { mode: "fanout", subscriptionId: "scheduler-contract", startFrom: "beginning" },
      async (message) => {
        received.push(message);
        if (received.length === 2) delivered.resolve();
        return Result.ok(undefined);
      },
      () => "stop",
    ),
  );
  const scheduler = new WorkflowTriggerScheduler({ bus: f.bus, store, now: () => 100 });
  try {
    createRevision(store);
    store.createTrigger(trigger());
    await scheduler.tick();
    await withBusDeadline(delivered.promise, "scheduled workflow events");
    const storedTrigger = workflowStoreValue(store.getTrigger("trigger-1"));
    expect(received.map((message) => message.type)).toEqual([
      lilacEventTypes.EvtWorkflowRunChanged,
      lilacEventTypes.EvtWorkflowProgressRequested,
    ]);
    expect(received[0]?.data).toMatchObject({
      runId: storedTrigger?.lastRunId,
      revisionId: "revision-1",
      state: "queued",
      ts: 100,
    });
    expect(received[1]?.data).toMatchObject({
      runId: storedTrigger?.lastRunId,
      reason: "created",
    });
    const watermark = requireBusOk(await f.bus.getTopicWatermark("evt.workflow"));
    await scheduler.tick();
    expect(requireBusOk(await f.bus.getTopicWatermark("evt.workflow"))).toBe(watermark);
    expect(workflowStoreValue(store.listRuns())).toHaveLength(1);
  } finally {
    await scheduler.stop();
    requireBusOk(await subscription.stop());
    store.close();
    await f.close();
  }
});

it("resolves a reply from Redis, publishes progress, and resumes its persisted cursor after restart", async () => {
  const f = await createRealCoreBusFixture();
  const file = join(f.directory, "waits.sqlite");
  let store = new DurableWorkflowStore(migratedWorkflowDb(file));
  const makeResolver = () =>
    new WorkflowWaitResolver({
      bus: f.bus,
      store,
      subscriptionId: "real-reply-resolver",
      now: () => 10,
      pollMs: 60_000,
    });
  let resolver = makeResolver();
  const wakeups: string[] = [];
  let wakeup = Promise.withResolvers<void>();
  const subscription = requireBusOk(
    await f.bus.subscribeTopic(
      "evt.workflow",
      { mode: "fanout", subscriptionId: "reply-progress-observer" },
      async (message) => {
        if (message.type === lilacEventTypes.EvtWorkflowProgressRequested) {
          wakeups.push(message.data.runId);
          wakeup.resolve();
        }
        return Result.ok(undefined);
      },
      () => "commit",
    ),
  );
  const createWait = (index: number) =>
    createRunAndWait(store, {
      runId: `real-reply-${index}`,
      operationId: "reply",
      wait: {
        state: "pending",
        match: {
          kind: "reply",
          platform: "discord",
          channelId: "channel",
          messageId: `anchor-${index}`,
          fromUserId: "user-1",
        },
        matchKey: "discord:channel",
        dueAt: null,
        deadlineAt: 1000,
        resolverCursor: null,
        result: null,
        resolvedBy: null,
        claimedBy: null,
        claimedAt: null,
        createdAt: 3,
        updatedAt: 3,
        resolvedAt: null,
      },
    });
  const publishReply = (index: number) =>
    f.bus.publish(lilacEventTypes.EvtAdapterMessageCreated, {
      platform: "discord",
      channelId: "channel",
      messageId: `reply-${index}`,
      userId: "user-1",
      text: `answer-${index}`,
      ts: 10,
      raw: { discord: { replyToMessageId: `anchor-${index}` } },
    });
  try {
    createWait(1);
    await resolver.start();
    const first = requireBusOk(await publishReply(1));
    await withBusDeadline(wakeup.promise, "first reply progress");
    await waitFor(() => store.getWorkflowWaitResolverCheckpoint("evt.adapter") === first.cursor);
    expect(workflowStoreValue(store.getWait("real-reply-1", "reply"))?.state).toBe("resolved");
    await resolver.stop();
    store.close();
    store = new DurableWorkflowStore(migratedWorkflowDb(file));
    createWait(2);
    wakeup = Promise.withResolvers<void>();
    const second = requireBusOk(await publishReply(2));
    resolver = makeResolver();
    await resolver.start();
    await withBusDeadline(wakeup.promise, "offline reply replay");
    await waitFor(() => store.getWorkflowWaitResolverCheckpoint("evt.adapter") === second.cursor);
    expect(workflowStoreValue(store.getWait("real-reply-2", "reply"))?.state).toBe("resolved");
    expect(wakeups).toEqual(["real-reply-1", "real-reply-2"]);
  } finally {
    await resolver.stop();
    requireBusOk(await subscription.stop());
    store.close();
    await f.close();
  }
}, 15_000);
