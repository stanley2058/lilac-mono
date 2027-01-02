import { afterEach, expect, it, setSystemTime } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createLilacBus, lilacEventTypes, type RawBus } from "@stanley2058/lilac-event-bus";
import {
  adaptDiscordRequestRouterStartOutcomeToHost,
  startDiscordRequestRouter,
} from "@stanley2058/lilac-surface-discord/discord-request-router";
import { DiscordRequestDeliveryFailed } from "@stanley2058/lilac-surface-discord/discord-request-router/publish";
import { parseCoreConfigV1ToUniversal } from "@stanley2058/lilac-utils";
import { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import { WORKFLOW_MANUAL_RECONCILIATION_DETAIL } from "@stanley2058/lilac-workflow/workflow-domain";
import { shouldSuppressRouterForWorkflowReply } from "@stanley2058/lilac-workflow/workflow-router-suppression";
import { WorkflowWaitResolver } from "@stanley2058/lilac-workflow/workflow-wait-resolver";

import { getTestBlobStore } from "../../../../packages/blob-storage/tests/helpers/blob-store";
import { createInMemoryDeliveryBus } from "../../../../packages/event-bus/tests/helpers/in-memory-delivery-bus";
import { createTestResourceRegistry } from "../../../../packages/transcript/tests/helpers/resource-registry";
import { migratedWorkflowDb } from "../../../../packages/workflow/tests/helpers/migrated-workflow-db";
import { createRunAndWait } from "../../../../packages/workflow/tests/helpers/workflow-wait";
import { ProductionPathDiscordAdapter } from "../surface/bridge/bus-agent-runner-test-support";
import { withMessages } from "../../../../packages/surface-discord/tests/helpers/request-delivery";

const roots: string[] = [];
afterEach(async () => {
  setSystemTime();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** A run that waits for a reply, and the two consumers of its channel. A test chooses their order. */
async function replyWait(deadlineAt: number | null = null) {
  const root = await mkdtemp(path.join(tmpdir(), "lilac-reply-routing-"));
  roots.push(root);
  const dbPath = migratedWorkflowDb(path.join(root, "workflow.sqlite"));
  let store = new DurableWorkflowStore(dbPath);
  // The Discord router checks the age of an unclaimed reply against the wall clock.
  let now = 100;
  setSystemTime(now);
  createRunAndWait(store, {
    runId: "run",
    operationId: "reply",
    wait: {
      state: "pending",
      match: {
        kind: "reply",
        platform: "discord",
        channelId: "channel",
        messageId: null,
        fromUserId: "user",
      },
      matchKey: "discord:channel",
      dueAt: null,
      deadlineAt,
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
  const raw: RawBus = {
    ...createInMemoryDeliveryBus(),
  };
  const bus = createLilacBus(raw);
  const routed: string[] = [];
  const stops: Array<() => Promise<unknown>> = [];

  const startRouter = async () => {
    const router = adaptDiscordRequestRouterStartOutcomeToHost(
      await startDiscordRequestRouter({
        adapter: new ProductionPathDiscordAdapter(),
        bus,
        blobStore: await getTestBlobStore(),
        resourceRegistry: createTestResourceRegistry(),
        requestDelivery: withMessages({
          async prepareAndPublish({ envelope }) {
            routed.push(envelope.headers.request_id!.split(":").at(-1)!);
            return (
              await bus.publish(lilacEventTypes.CmdRequestMessage, envelope.data, {
                headers: envelope.headers,
              })
            )
              .map(() => undefined)
              .mapError(
                (cause) =>
                  new DiscordRequestDeliveryFailed({ cause, message: "Publication failed" }),
              );
          },
        }),
        subscriptionId: "reply-routing-router",
        config: parseCoreConfigV1ToUniversal({}),
        shouldSuppressAdapterEvent: async ({ evt }) =>
          shouldSuppressRouterForWorkflowReply({ store, event: evt, now }),
      }),
      () => {},
      () => {},
    );
    stops.push(() => router.stop());
    return router;
  };
  const startResolver = async () => {
    const resolver = new WorkflowWaitResolver({
      bus,
      store,
      now: () => now,
      pollMs: 60_000,
    });
    await resolver.start();
    stops.push(() => resolver.stop());
    return resolver;
  };
  const send = async (messageId: string, ts = 50) => {
    const published = await bus.publish(lilacEventTypes.EvtAdapterMessageCreated, {
      platform: "discord",
      channelId: "channel",
      messageId,
      userId: "user",
      text: `<@bot> ${messageId}`,
      ts,
      raw: {
        discord: { isDMBased: false, mentionsBot: true, replyToBot: false, botUserId: "bot" },
      },
    });
    expect(published.isOk()).toBe(true);
  };

  return {
    routed,
    startRouter,
    startResolver,
    send,
    store: () => store,
    wait: () => store.getWait("run", "reply").unwrap(),
    setNow: (value: number) => {
      now = value;
      setSystemTime(now);
    },
    reopenStore: () => {
      store.close();
      store = new DurableWorkflowStore(dbPath);
    },
    async [Symbol.asyncDispose]() {
      for (const stop of stops.toReversed()) await stop();
      await bus.close();
      store.close();
    },
  };
}

it("answers the wait with the first reply and routes the second when the router reads both first", async () => {
  await using fixture = await replyWait();
  await fixture.startRouter();
  await fixture.send("first");
  await fixture.send("second");
  await fixture.startResolver();

  expect(fixture.wait()?.result).toMatchObject({ messageId: "first" });
  expect(fixture.routed).toEqual(["second"]);
});

it("answers the wait with the first reply and routes the second when the resolver reads each first", async () => {
  await using fixture = await replyWait();
  await fixture.startResolver();
  await fixture.startRouter();
  await fixture.send("first");
  await fixture.send("second");

  expect(fixture.wait()?.result).toMatchObject({ messageId: "first" });
  expect(fixture.routed).toEqual(["second"]);
});

it("keeps a reply that the router read before the run was paused", async () => {
  await using fixture = await replyWait();
  await fixture.startRouter();
  await fixture.send("reply");
  fixture.store().pauseRunAndChildren({ runId: "run", now: 100, detail: "paused" });
  await fixture.startResolver();

  expect(fixture.wait()).toMatchObject({ state: "resolved", result: { messageId: "reply" } });
  expect(fixture.routed).toEqual([]);
});

it("answers the wait of a paused run, which hears of it when it goes on", async () => {
  await using fixture = await replyWait();
  await fixture.startRouter();
  const store = fixture.store();
  store.pauseRunAndChildren({ runId: "run", now: 100, detail: "paused" });
  await fixture.send("reply");
  expect(store.transitionRun({ runId: "run", from: "paused", to: "queued", now: 101 })).toBe(true);
  store.tryClaimRun({ runId: "run", claimerId: "engine", now: 102 });
  await fixture.startResolver();

  expect(fixture.routed).toEqual([]);
  expect(fixture.wait()).toMatchObject({ state: "resolved", result: { messageId: "reply" } });
});

it.each(["cancelled", "in need of a person"])("routes a reply to a run that is %s", async (why) => {
  await using fixture = await replyWait();
  await fixture.startRouter();
  const store = fixture.store();
  if (why === "cancelled") store.cancelRunAndChildren({ runId: "run", now: 100, detail: why });
  else
    store.pauseRunAndChildren({
      runId: "run",
      now: 100,
      detail: WORKFLOW_MANUAL_RECONCILIATION_DETAIL,
    });
  await fixture.send("reply");

  expect(fixture.routed).toEqual(["reply"]);
  expect(fixture.wait()?.state).not.toBe("resolved");
});

it("lets an open workflow wait consume an eight-day-old reply", async () => {
  const day = 24 * 60 * 60_000;
  await using fixture = await replyWait(9 * day);
  fixture.setNow(100 + 8 * day);
  await fixture.startRouter();
  await fixture.send("reply");

  expect(fixture.wait()).toMatchObject({ state: "resolved", result: { messageId: "reply" } });
  expect(fixture.routed).toEqual([]);
});

it("does not route a consumed reply that is delivered again after an hour of downtime", async () => {
  await using fixture = await replyWait();
  const resolver = await fixture.startResolver();
  await fixture.send("reply");
  expect(fixture.wait()?.state).toBe("resolved");
  await resolver.stop();

  fixture.reopenStore();
  fixture.setNow(100 + 60 * 60_000);
  await fixture.startRouter();
  await fixture.send("reply");
  expect(fixture.routed).toEqual([]);
});

it("prefers a reply from before the deadline to the timeout, and routes one from after it", async () => {
  await using fixture = await replyWait(60);
  await fixture.startRouter();
  await fixture.send("late", 60);
  await fixture.send("in-time", 59);
  const resolver = await fixture.startResolver();
  await resolver.reconcileTimers();

  expect(fixture.wait()).toMatchObject({ state: "resolved", result: { messageId: "in-time" } });
  expect(fixture.routed).toEqual(["late"]);
});
