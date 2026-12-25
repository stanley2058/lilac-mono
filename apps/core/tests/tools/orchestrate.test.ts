import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { asSchema } from "ai";
import { Result } from "better-result";

import { parseCoreConfigV2ToUniversal } from "@stanley2058/lilac-utils";
import type { LilacBus } from "@stanley2058/lilac-event-bus";

import { corePreparedRequestEnvelopeSchema } from "@stanley2058/lilac-request-delivery/core-integration";
import { SurfaceUnavailable } from "@stanley2058/lilac-surface-contracts/adapter";
import type { SurfaceThreadControlPort } from "@stanley2058/lilac-surface-contracts/thread-control";
import { createOrchestrateTool, type OrchestrateToolOptions } from "../../src/tools/orchestrate";
import type { SubagentDelegationRegistration } from "@stanley2058/lilac-workflow/subagent-delegation";
import { sha256 } from "@stanley2058/lilac-workflow/workflow-definition";
import {
  createRealCoreBusFixture,
  requireBusOk,
  withBusDeadline,
} from "../../../../packages/request-delivery/tests/helpers/real-core-bus";
import { authFailure } from "../../../../packages/surface-native/src/auth";
import { linkedDiscordIds } from "../../../../packages/surface-native/src/auth-clerk";
import {
  CONFIG,
  createTargetFixture,
  PARENT_SESSION,
  primaryContext,
} from "./agent-target-fixture";

type Published = { type: string; data: Record<string, unknown>; headers?: Record<string, string> };

function fakeBus(published: Published[]): LilacBus {
  return {
    publish: async (
      type: string,
      data: Record<string, unknown>,
      options?: { headers?: Record<string, string> },
    ) => {
      published.push({ type, data, ...(options?.headers ? { headers: options.headers } : {}) });
      return Result.ok({ id: String(published.length) });
    },
  } as unknown as LilacBus;
}

describe("orchestrate tool", () => {
  let fixture: ReturnType<typeof createTargetFixture>;
  let store: typeof fixture.store;
  let seedRun: typeof fixture.seedRun;
  let published: Published[];
  let launches: SubagentDelegationRegistration[];

  beforeEach(() => {
    fixture = createTargetFixture();
    ({ store, seedRun } = fixture);
    published = [];
    launches = [];
  });

  afterEach(() => fixture.close());

  function build(options: Partial<OrchestrateToolOptions> = {}) {
    return createOrchestrateTool({
      config: CONFIG,
      cwd: fixture.dir,
      runProfile: "primary",
      idleTimeoutMs: 60_000,
      maxDepth: 2,
      requestContext: primaryContext(),
      workflows: store,
      bus: fakeBus(published),
      delegate: async (registration) => {
        launches.push(registration);
        return {
          runId: `wfrun:subagent:follow-up-${launches.length}`,
          completion: new Promise(() => {}),
          cancel: async () => {},
        };
      },
      ...options,
    });
  }

  async function call(
    built: ReturnType<typeof build>,
    input: Record<string, unknown>,
  ): Promise<Record<string, any>> {
    return (await built.execute!(
      input as never,
      {
        toolCallId: "tool-call",
        messages: [],
      } as never,
    )) as Record<string, any>;
  }

  it("steers a running child through its active request", async () => {
    const child = seedRun({ id: "steer", subagent: { parentSessionId: PARENT_SESSION } });
    const result = await call(build(), {
      action: "send",
      ref: child.runId,
      message: "Focus on the auth module.",
    });
    expect(result).toEqual({ kind: "subagent", disposition: "steered", runId: child.runId });
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      data: {
        queue: "steer",
        messages: [{ role: "user", content: "Focus on the auth module." }],
        raw: {
          requiresActive: true,
          autoFollowUp: {
            parentRequestId: "native:parent-thread:turn-2",
            parentToolCallId: "tool-call",
          },
        },
      },
      headers: { request_id: child.requestId, session_id: child.childSessionId },
    });
  });

  it("delivers keyed steering and cancellation through the real durable Redis bus", async () => {
    const fixture = await createRealCoreBusFixture();
    const child = seedRun({ id: "real-bus", subagent: { parentSessionId: PARENT_SESSION } });
    const received: Array<{ queue: string; requestDeliveryId: string; requestId?: string }> = [];
    const arrivals = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const subscription = requireBusOk(
      await fixture.bus.subscribeTopic(
        "cmd.request",
        { mode: "fanout", subscriptionId: "orchestrate-controls" },
        async (message) => {
          received.push({
            queue: message.data.queue,
            requestDeliveryId: message.data.requestDeliveryId,
            requestId: message.headers?.request_id,
          });
          arrivals[received.length - 1]?.resolve();
          return Result.ok(undefined);
        },
        () => "commit",
      ),
    );
    try {
      const built = build({ bus: fixture.bus });
      const command = {
        action: "send",
        ref: child.runId,
        message: "Focus on auth",
        commandId: "stable-command",
      };
      expect(await call(built, command)).toMatchObject({ disposition: "steered" });
      await withBusDeadline(arrivals[0]!.promise, "orchestrate steer");
      expect(await call(built, command)).toMatchObject({ disposition: "steered" });
      expect(
        requireBusOk(
          await fixture.bus.fetchTopic("cmd.request", {
            offset: { type: "begin" },
            limit: 10,
          }),
        ).messages,
      ).toHaveLength(1);
      expect(await call(built, { action: "interrupt", ref: child.runId })).toMatchObject({
        status: "cancelled",
      });
      await withBusDeadline(arrivals[1]!.promise, "orchestrate cancellation");
      expect(received.map((message) => message.queue)).toEqual(["steer", "interrupt"]);
      expect(received.map((message) => message.requestId)).toEqual([
        child.requestId,
        child.requestId,
      ]);
      expect(received[1]!.requestDeliveryId).not.toBe(received[0]!.requestDeliveryId);
      for (const message of received) {
        expect(
          requireBusOk(fixture.store.load(message.requestDeliveryId)).publication?.streamId,
        ).toBeString();
      }
    } finally {
      requireBusOk(await subscription.stop());
      await fixture.close();
    }
  });

  it("continues a finished child in its own conversation with its previous model", async () => {
    const child = seedRun({
      id: "done",
      subagent: { parentSessionId: PARENT_SESSION, sessionName: "full-feedc0de" },
      finished: { result: "First answer" },
    });
    const original = store.getWorkflowRequestDispatchPolicy.bind(store);
    store.getWorkflowRequestDispatchPolicy = (requestId) =>
      requestId === child.requestId
        ? Result.ok({ model: "openai/gpt-5.5", reasoning: "high" } as never)
        : original(requestId);

    const result = await call(build(), {
      action: "send",
      ref: child.runId,
      message: "Now check the tests.",
    });

    expect(result).toEqual({
      kind: "subagent",
      disposition: "started",
      runId: "wfrun:subagent:follow-up-1",
      previousRunId: child.runId,
    });
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({
      mode: "deferred",
      profile: "full",
      sessionName: "full-feedc0de",
      childSessionId: child.childSessionId,
      task: "Now check the tests.",
      modelOverride: "openai/gpt-5.5",
      reasoningOverride: "high",
      parentSessionId: PARENT_SESSION,
    });
    expect(store.getRun(child.runId).unwrap()?.result).toBe("First answer");
  });

  it("steers only a child the runner holds as its active run, and follows up otherwise", async () => {
    const child = seedRun({ id: "between", subagent: { parentSessionId: PARENT_SESSION } });
    let active = false;
    const built = build({
      liveSubagents: () => ({
        readSubagentSnapshot: (sessionId, requestId) =>
          active && sessionId === child.childSessionId && requestId === child.requestId
            ? ({ messages: [], streaming: true, title: "Working" } as never)
            : undefined,
      }),
    });

    expect(
      await call(built, { action: "send", ref: child.runId, message: "Now", mode: "steer" }),
    ).toMatchObject({ disposition: "started" });
    expect(await call(built, { action: "send", ref: child.runId, message: "Later" })).toMatchObject(
      {
        disposition: "started",
      },
    );
    expect(launches.map((launch) => launch.task)).toEqual(["Now", "Later"]);

    active = true;
    expect(await call(built, { action: "send", ref: child.runId, message: "Now" })).toMatchObject({
      disposition: "steered",
    });
    expect(
      await call(built, {
        action: "send",
        ref: child.runId,
        message: "Next, faster",
        model: "claude-code/claude-opus-5-5",
        options: { settings: { fastMode: true } },
      }),
    ).toMatchObject({ disposition: "started" });
    await expect(
      call(built, {
        action: "send",
        ref: child.runId,
        message: "Steer with settings",
        mode: "steer",
        model: "claude-code/claude-opus-5-5",
      }),
    ).rejects.toThrow(/apply to a new run/u);
  });

  it("follows up when an explicit steer reaches a finished child", async () => {
    const child = seedRun({
      id: "ended",
      subagent: { parentSessionId: PARENT_SESSION },
      finished: { result: "done" },
    });
    const built = build();
    expect(
      await call(built, { action: "send", ref: child.runId, message: "More", mode: "steer" }),
    ).toMatchObject({ disposition: "started" });
    expect(
      await call(built, {
        action: "send",
        ref: child.runId,
        message: "Faster",
        mode: "steer",
        model: "claude-code/claude-opus-5-5",
      }),
    ).toMatchObject({ disposition: "started" });
    expect(launches.map((launch) => launch.task)).toEqual(["More", "Faster"]);
  });

  it("carries, replaces, and clears model settings across follow-ups", async () => {
    const child = seedRun({
      id: "settings",
      subagent: { parentSessionId: PARENT_SESSION },
      finished: { result: "done" },
    });
    const original = store.getWorkflowRequestDispatchPolicy.bind(store);
    store.getWorkflowRequestDispatchPolicy = (requestId) =>
      requestId === child.requestId
        ? Result.ok({
            model: "claude-code/claude-opus-5-5",
            reasoning: "high",
            options: { settings: { fastMode: true } },
            resolvedModelRequest: { spec: "claude-code/claude-opus-5-5", provider: "claude-code" },
          } as never)
        : original(requestId);
    const built = build();
    const send = (input: Record<string, unknown>) =>
      call(built, { action: "send", ref: child.runId, message: "Again", ...input });

    await send({});
    await send({ options: { taskBudget: { total: 50000 } } });
    await send({ options: {} });
    await send({ model: "claude-code/claude-sonnet-5" });

    expect(
      launches.map(({ modelOverride, reasoningOverride, providerOptionsOverride }) => ({
        modelOverride,
        reasoningOverride,
        providerOptionsOverride,
      })),
    ).toEqual([
      {
        modelOverride: "claude-code/claude-opus-5-5",
        reasoningOverride: "high",
        providerOptionsOverride: { settings: { fastMode: true } },
      },
      {
        modelOverride: "claude-code/claude-opus-5-5",
        reasoningOverride: "high",
        providerOptionsOverride: { taskBudget: { total: 50000 } },
      },
      {
        modelOverride: "claude-code/claude-opus-5-5",
        reasoningOverride: "high",
        providerOptionsOverride: undefined,
      },
      {
        modelOverride: "claude-code/claude-sonnet-5",
        reasoningOverride: undefined,
        providerOptionsOverride: { settings: { fastMode: true } },
      },
    ]);
  });

  it("accepts the model context reports when continuing a v2 alias child", async () => {
    const child = seedRun({
      id: "v2-alias",
      subagent: { parentSessionId: PARENT_SESSION },
      finished: { result: "done" },
    });
    const config = parseCoreConfigV2ToUniversal({});
    config.models.def = { deep: { model: "openai/gpt-5.5", agentCanSelect: true } };
    const original = store.getWorkflowRequestDispatchPolicy.bind(store);
    store.getWorkflowRequestDispatchPolicy = (requestId) =>
      requestId === child.requestId
        ? Result.ok({
            model: "deep",
            reasoning: "high",
            resolvedModelRequest: { alias: "deep", spec: "openai/gpt-5.5", provider: "openai" },
          } as never)
        : original(requestId);
    const built = build({ config });
    await call(built, {
      action: "send",
      ref: child.runId,
      message: "Again, faster",
      model: "openai/gpt-5.5",
      options: { serviceTier: "priority" },
    });
    expect(launches[0]).toMatchObject({
      modelOverride: "deep",
      reasoningOverride: "high",
      providerOptionsOverride: { serviceTier: "priority" },
    });
  });

  it("rejects settings it cannot apply", async () => {
    const child = seedRun({
      id: "bad-settings",
      subagent: { parentSessionId: PARENT_SESSION },
      finished: { result: "done" },
    });
    const workflow = seedRun({ id: "scripted" });
    const built = build();
    await expect(
      call(built, {
        action: "send",
        ref: child.runId,
        message: "Go",
        model: "claude-code/claude-opus-5-5",
        options: { previousResponseId: "resp_1" },
      }),
    ).rejects.toThrow(/previousResponseId is not a supported option/u);
    await expect(
      call(built, {
        action: "interrupt",
        ref: workflow.runId,
        model: "claude-code/claude-opus-5-5",
      }),
    ).rejects.toThrow(/apply only to send to a subagent/u);
    expect(launches).toHaveLength(0);
  });

  it("names the live follow-up when interrupting an ended run", async () => {
    const old = seedRun({
      id: "old",
      subagent: { parentSessionId: PARENT_SESSION, sessionName: "full-shared" },
      finished: { result: "done" },
    });
    const next = seedRun({
      id: "next",
      subagent: { parentSessionId: PARENT_SESSION, sessionName: "full-shared" },
    });
    seedRun({
      id: "later",
      subagent: { parentSessionId: PARENT_SESSION, sessionName: "full-shared" },
      queued: true,
      createdAt: Date.now() + 1_000,
    });
    expect(await call(build(), { action: "interrupt", ref: old.runId })).toMatchObject({
      status: "ended",
      liveRunId: next.runId,
    });
  });

  it("only lets the launching conversation message or stop a child", async () => {
    const child = seedRun({ id: "sibling", subagent: { parentSessionId: PARENT_SESSION } });
    const fromChild = build({
      runProfile: "full",
      requestContext: primaryContext({
        sessionId: "sub:native:parent-thread:named:other",
        subagentDepth: 1,
        subagentProfile: "full",
        serverOwnedRequest: undefined,
      }),
    });
    await expect(
      call(fromChild, { action: "send", ref: child.runId, message: "Stop that" }),
    ).rejects.toThrow(/Only the conversation that launched/u);
    await expect(call(fromChild, { action: "interrupt", ref: child.runId })).rejects.toThrow(
      /Only the conversation that launched/u,
    );
    expect(published).toHaveLength(0);
  });

  it("interrupts the exact run, leaving a newer follow-up alone", async () => {
    const old = seedRun({
      id: "old",
      subagent: { parentSessionId: PARENT_SESSION, sessionName: "full-same" },
      finished: { result: "old" },
    });
    const newer = seedRun({
      id: "newer",
      subagent: { parentSessionId: PARENT_SESSION, sessionName: "full-same" },
    });

    const stale = await call(build(), { action: "interrupt", ref: old.runId });
    expect(stale).toMatchObject({ kind: "subagent", status: "ended", state: "succeeded" });
    expect(store.getRun(newer.runId).unwrap()?.state).toBe("running");

    const stopped = await call(build(), { action: "interrupt", ref: newer.runId });
    expect(stopped).toMatchObject({ kind: "subagent", status: "cancelled", state: "cancelled" });
    expect(published[0]).toMatchObject({
      data: { queue: "interrupt", raw: { cancel: true } },
      headers: { request_id: newer.requestId },
    });
  });

  it("interrupts scripted workflows but never messages them", async () => {
    const workflow = seedRun({ id: "nightly" });
    const built = build();
    await expect(
      call(built, { action: "send", ref: workflow.runId, message: "hi" }),
    ).rejects.toThrow(/do not accept messages/u);
    expect(await call(built, { action: "interrupt", ref: workflow.runId })).toMatchObject({
      kind: "workflow",
      status: "cancelled",
    });
  });

  it("routes thread targets through the caller's surface port as its principal", async () => {
    const calls: unknown[] = [];
    const port: SurfaceThreadControlPort = {
      read: async (caller, threadId, input) => {
        calls.push({ op: "read", caller, threadId, input });
        return Result.ok({
          threadId,
          title: "Other",
          activeRunId: null,
          items: [],
          hasMore: false,
        });
      },
      send: async (caller, threadId, input) => {
        calls.push({ op: "send", caller, threadId, input });
        return Result.ok({ disposition: "started", messageId: "m1", runId: "r1" });
      },
      interrupt: async (caller, threadId, input) => {
        calls.push({ op: "interrupt", caller, threadId, input });
        return Result.ok({ status: "idle" });
      },
    };
    const built = build({
      threadControl: { resolve: (platform) => (platform === "native" ? port : null) },
    });
    expect(
      await call(built, { action: "send", ref: "native:other-thread", message: "Hello" }),
    ).toEqual({
      kind: "thread",
      disposition: "started",
      messageId: "m1",
      runId: "r1",
    });
    expect(calls[0]).toEqual({
      op: "send",
      caller: { userId: "owner", sourceThreadId: PARENT_SESSION },
      threadId: "other-thread",
      input: { text: "Hello", mode: "auto" },
    });

    const unverified = build({
      requestContext: primaryContext({ serverOwnedRequest: undefined }),
      threadControl: { resolve: () => port },
    });
    await expect(
      call(unverified, { action: "interrupt", ref: "native:other-thread" }),
    ).rejects.toThrow(/cannot reach native threads/u);

    const fromChild = build({
      runProfile: "full",
      threadControl: { resolve: () => port },
      requestContext: primaryContext({
        sessionId: "sub:native:parent-thread:named:helper",
        subagentDepth: 1,
        subagentProfile: "full",
        serverOwnedRequest: undefined,
      }),
    });
    await expect(
      call(fromChild, { action: "send", ref: "native:other-thread", message: "Hi" }),
    ).rejects.toThrow(/Only a primary run/u);
    await expect(
      call(fromChild, { action: "interrupt", ref: "native:other-thread" }),
    ).rejects.toThrow(/Only a primary run/u);
    expect(calls).toHaveLength(1);
  });

  it("starts a native thread as the run's user and sends its first message", async () => {
    const calls: unknown[] = [];
    const port: SurfaceThreadControlPort = {
      read: async () =>
        Result.ok({ threadId: "", title: "", activeRunId: null, items: [], hasMore: false }),
      send: async (caller, threadId, input) => {
        calls.push({ op: "send", caller, threadId, input });
        return Result.ok({ disposition: "started", messageId: "m1", runId: "r1" });
      },
      interrupt: async () => Result.ok({ status: "idle" }),
      create: async (caller, input) => {
        calls.push({ op: "create", caller, input });
        return Result.ok({ threadId: "new-thread", title: input.title ?? "New thread" });
      },
    };
    const built = build({
      threadControl: { resolve: (platform) => (platform === "native" ? port : null) },
    });
    expect(
      await call(built, { action: "create", title: "Plan", message: "Start", commandId: "k1" }),
    ).toEqual({
      kind: "thread",
      ref: "native:new-thread",
      title: "Plan",
      disposition: "started",
      messageId: "m1",
      runId: "r1",
    });
    const caller = { userId: "owner", sourceThreadId: PARENT_SESSION };
    expect(calls).toEqual([
      { op: "create", caller, input: { title: "Plan", commandId: "k1" } },
      {
        op: "send",
        caller,
        threadId: "new-thread",
        input: { text: "Start", mode: "auto", commandId: "create:new-thread:k1" },
      },
    ]);

    await expect(call(built, { action: "create" })).rejects.toThrow(/create requires message/u);
    await expect(call(built, { action: "create", ref: "native:x", message: "Hi" })).rejects.toThrow(
      /create does not take a ref/u,
    );
    await expect(
      call(built, { action: "send", ref: "native:other-thread", message: "Hi", title: "Plan" }),
    ).rejects.toThrow(/title applies only to create/u);

    const fromChild = build({
      runProfile: "full",
      threadControl: { resolve: () => port },
      requestContext: primaryContext({
        sessionId: "sub:native:parent-thread:named:helper",
        subagentDepth: 1,
        subagentProfile: "full",
        serverOwnedRequest: undefined,
      }),
    });
    await expect(call(fromChild, { action: "create", message: "Hi" })).rejects.toThrow(
      /Only a native primary run can start a thread/u,
    );

    const fromDiscord = build({
      threadControl: { resolve: () => port },
      requestContext: primaryContext({ requestClient: "discord", sessionId: "111" }),
    });
    await expect(call(fromDiscord, { action: "create", message: "Hi" })).rejects.toThrow(
      /Only a native primary run can start a thread/u,
    );

    const { create: _create, ...withoutCreate } = port;
    const unsupported = build({ threadControl: { resolve: () => withoutCreate } });
    await expect(call(unsupported, { action: "create", message: "Hi" })).rejects.toThrow(
      /cannot start native threads/u,
    );
    expect(calls).toHaveLength(2);

    const failing = build({
      threadControl: {
        resolve: () => ({
          ...port,
          send: async () =>
            Result.err(
              new SurfaceUnavailable({
                platform: "native",
                operation: "send-message",
                message: "no model",
              }),
            ),
        }),
      },
    });
    await expect(call(failing, { action: "create", message: "Hi" })).rejects.toThrow(
      /Started thread native:new-thread, but its first message failed: no model/u,
    );
  });

  it("does not send a keyed message twice", async () => {
    const running = seedRun({ id: "keyed-steer", subagent: { parentSessionId: PARENT_SESSION } });
    const built = build();
    const steer = { action: "send", ref: running.runId, message: "Focus", commandId: "k1" };
    await call(built, steer);
    await call(built, steer);
    expect(published).toHaveLength(2);
    expect(published[0]!.data.requestDeliveryId).toBe(published[1]!.data.requestDeliveryId);
    // The durable request bus accepts the steer only if it meets the prepared-envelope contract.
    expect(
      corePreparedRequestEnvelopeSchema.safeParse({
        headers: published[0]!.headers,
        data: published[0]!.data,
      }).success,
    ).toBe(true);

    const finished = seedRun({
      id: "keyed-follow-up",
      subagent: { parentSessionId: PARENT_SESSION, sessionName: "full-keyed" },
      finished: { result: "done" },
    });
    const followUp = { action: "send", ref: finished.runId, message: "Next", commandId: "k2" };
    const first = await call(
      build({
        delegate: async (registration) => {
          launches.push(registration);
          // The dispatcher stores the follow-up so a retry can find it.
          seedRun({
            id: "keyed-follow-up-run",
            subagent: {
              parentSessionId: PARENT_SESSION,
              sessionName: "full-keyed",
              childRequestId: registration.childRequestId,
            },
          });
          return {
            runId: "wfrun:subagent:keyed-follow-up-run",
            completion: new Promise(() => {}),
            cancel: async () => {},
          };
        },
      }),
      followUp,
    );
    const retried = await call(built, followUp);
    expect(retried).toEqual(first);
    expect(launches).toHaveLength(1);
  });

  it("replays a keyed send even after the child changed state", async () => {
    const child = seedRun({ id: "keyed-cross", subagent: { parentSessionId: PARENT_SESSION } });
    const built = build({
      requestDeliveryKnown: (id) => published.some((item) => item.data.requestDeliveryId === id),
    });
    const send = { action: "send", ref: child.runId, message: "Focus", commandId: "k3" };
    expect(await call(built, send)).toMatchObject({ disposition: "steered" });
    store.transitionRun({ runId: child.runId, from: "running", to: "succeeded", now: Date.now() });

    expect(await call(built, send)).toMatchObject({ disposition: "steered", runId: child.runId });
    expect(launches).toHaveLength(0);
  });

  it("finds a keyed follow-up beyond the newest page of subagent runs", async () => {
    const suffix = `:cmd-${sha256(`${PARENT_SESSION}:k9`).slice(0, 40)}`;
    const target = seedRun({
      id: "aaa-old-follow-up",
      subagent: {
        parentSessionId: PARENT_SESSION,
        sessionName: "full-paged",
        childRequestId: `sub:x${suffix}`,
      },
    });
    for (let index = 0; index < 101; index += 1)
      seedRun({ id: `zzz-${index}`, subagent: { parentSessionId: PARENT_SESSION } });
    const finished = seedRun({
      id: "aab-finished",
      subagent: { parentSessionId: PARENT_SESSION, sessionName: "full-paged" },
      finished: { result: "done" },
    });

    const result = await call(build(), {
      action: "send",
      ref: finished.runId,
      message: "Next",
      commandId: "k9",
    });
    expect(result).toMatchObject({ disposition: "started", runId: target.runId });
    expect(launches).toHaveLength(0);
  });

  it("sends to and interrupts a Discord thread from native as the linked account", async () => {
    const sends: unknown[] = [];
    const interrupts: unknown[] = [];
    const discordPort: SurfaceThreadControlPort = {
      read: async (_caller, threadId) =>
        Result.ok({ threadId, title: "#dev", activeRunId: null, items: [], hasMore: false }),
      send: async (caller, threadId, input) => {
        sends.push({ caller, threadId, input });
        return Result.ok({ disposition: "steered", messageId: "m1", runId: "discord:111:9" });
      },
      interrupt: async (caller, threadId) => {
        interrupts.push({ caller, threadId });
        return Result.ok({ status: "cancelled", runId: "discord:111:9" });
      },
    };
    const linked = build({
      threadControl: { resolve: (platform) => (platform === "discord" ? discordPort : null) },
      native: { linkedDiscordIds: async () => Result.ok(["d-owner"]) },
    });

    expect(
      await call(linked, {
        action: "send",
        ref: "discord:111",
        message: "use the retry path",
        mode: "steer",
        commandId: "cmd-1",
      }),
    ).toEqual({ kind: "thread", disposition: "steered", messageId: "m1", runId: "discord:111:9" });
    expect(sends).toEqual([
      {
        caller: {
          userId: "d-owner",
          sourceThreadId: PARENT_SESSION,
          source: { platform: "native", userId: "owner" },
        },
        threadId: "111",
        input: { text: "use the retry path", mode: "steer", commandId: "cmd-1" },
      },
    ]);
    expect(await call(linked, { action: "interrupt", ref: "discord:111" })).toEqual({
      kind: "thread",
      status: "cancelled",
      runId: "discord:111:9",
    });
    expect(interrupts).toEqual([
      {
        caller: {
          userId: "d-owner",
          sourceThreadId: PARENT_SESSION,
          source: { platform: "native", userId: "owner" },
        },
        threadId: "111",
      },
    ]);
  });

  it("says when the account provider is down instead of calling the user unlinked", async () => {
    const lookupUser = async () =>
      Result.err(authFailure("unavailable", "Provider user is unavailable"));
    const built = build({
      threadControl: { resolve: () => null },
      native: { linkedDiscordIds: (userId) => linkedDiscordIds({ lookupUser }, userId) },
    });
    await expect(
      call(built, { action: "send", ref: "discord:111", message: "Hi" }),
    ).rejects.toThrow(/account provider is unavailable/u);
  });

  it("takes the thread or run in a ref, and refuses a place in a channel", async () => {
    const child = seedRun({ id: "positioned", subagent: { parentSessionId: PARENT_SESSION } });
    const sent: string[] = [];
    const port: SurfaceThreadControlPort = {
      read: async () =>
        Result.err(
          new SurfaceUnavailable({
            platform: "native",
            operation: "list-messages",
            message: "unused",
          }),
        ),
      send: async (_caller, threadId) => {
        sent.push(threadId);
        return Result.ok({ disposition: "started", messageId: "m1" });
      },
      interrupt: async () => Result.ok({ status: "idle" }),
    };
    const built = build({
      threadControl: { resolve: () => port },
      native: { linkedDiscordIds: async () => Result.ok(["d-owner"]) },
    });
    const send = (ref: string) => call(built, { action: "send", ref, message: "Hi" });

    expect(await send(`${child.runId}#m3`)).toMatchObject({ runId: child.runId });
    await send("native:t1#m4");
    await send("discord:111:222");
    expect(sent).toEqual(["t1", "discord:111:222"]);

    await expect(send("discord:111#222")).rejects.toThrow(/place in a channel/u);
    await expect(send("t1")).rejects.toThrow(/not a ref/u);
    expect(sent).toHaveLength(2);
  });

  it("offers create only to native primary runs, and no reading actions", () => {
    const actions = (options: Partial<OrchestrateToolOptions>) =>
      (
        asSchema(build(options).inputSchema as never).jsonSchema as {
          properties: { action: { enum: string[] } };
        }
      ).properties.action.enum;
    expect(actions({})).toEqual(["send", "interrupt", "create"]);
    expect(actions({ runProfile: "full" })).toEqual(["send", "interrupt"]);
    expect(
      actions({ requestContext: primaryContext({ requestClient: "discord", sessionId: "111" }) }),
    ).toEqual(["send", "interrupt"]);
  });
});
