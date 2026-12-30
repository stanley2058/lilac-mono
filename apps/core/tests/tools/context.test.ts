import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { asSchema } from "ai";
import { Result } from "better-result";

import type { SurfaceThreadControlPort } from "@stanley2058/lilac-surface-contracts/thread-control";
import { createContextTool, type ContextToolOptions } from "../../src/tools/context";
import { authFailure, type NativeAuthError } from "../../../../packages/surface-native/src/auth";
import {
  CONFIG,
  createTargetFixture,
  PARENT_SESSION,
  primaryContext,
} from "./agent-target-fixture";

describe("context tool", () => {
  let fixture: ReturnType<typeof createTargetFixture>;
  let store: typeof fixture.store;
  let seedRun: typeof fixture.seedRun;

  beforeEach(() => {
    fixture = createTargetFixture();
    ({ store, seedRun } = fixture);
  });

  afterEach(() => fixture.close());

  function build(options: Partial<ContextToolOptions> = {}) {
    return createContextTool({
      config: CONFIG,
      cwd: fixture.dir,
      runProfile: "primary",
      canControl: true,
      requestContext: primaryContext(),
      workflows: store,
      directory: {},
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

  it("reads a running child's transcript as messages or activity", async () => {
    const child = seedRun({ id: "reader", subagent: { parentSessionId: PARENT_SESSION } });
    const built = build({
      transcripts: {
        getRequestTranscript: ({ requestId }) =>
          Result.ok(
            requestId === child.requestId
              ? ({
                  messages: [
                    { role: "user", content: "Research the bug" },
                    {
                      role: "assistant",
                      content: [
                        { type: "text", text: "Checking the logs." },
                        {
                          type: "tool-call",
                          toolCallId: "t1",
                          toolName: "bash",
                          input: { command: "cat log" },
                        },
                      ],
                    },
                    {
                      role: "tool",
                      content: [
                        {
                          type: "tool-result",
                          toolCallId: "t1",
                          toolName: "bash",
                          output: { type: "text", value: "ERROR at line 4" },
                        },
                      ],
                    },
                  ],
                } as never)
              : null,
          ),
      },
    });

    const messages = await call(built, { action: "read", ref: child.runId });
    expect(messages).toMatchObject({ kind: "subagent", state: "running", running: true });
    expect(messages.items.map((item: { text: string }) => item.text)).toEqual([
      "Research the bug",
      "Checking the logs.",
    ]);

    const latest = await call(built, { action: "read", ref: child.runId, limit: 1 });
    expect(latest).toMatchObject({ before: "1", after: "2" });
    expect(latest.items.map((item: { text: string }) => item.text)).toEqual(["Checking the logs."]);

    const activity = await call(built, { action: "read", ref: child.runId, view: "activity" });
    expect(activity.items.some((item: { kind: string }) => item.kind === "activity")).toBe(true);
  });

  it("does not let another conversation read a child it cannot reach", async () => {
    const child = seedRun({ id: "private", subagent: { parentSessionId: "native:someone-else" } });
    const built = build();
    await expect(call(built, { action: "read", ref: child.runId })).rejects.toThrow(/cannot read/u);
  });

  it("reads effective settings and the rest of a truncated result", async () => {
    const child = seedRun({
      id: "long",
      subagent: { parentSessionId: PARENT_SESSION },
      finished: { result: "0123456789abcdef" },
    });
    const original = store.getWorkflowRequestDispatchPolicy.bind(store);
    store.getWorkflowRequestDispatchPolicy = (requestId) =>
      requestId === child.requestId
        ? Result.ok({
            options: { serviceTier: "priority" },
            resolvedModelRequest: {
              spec: "codex/gpt-5.4-pro",
              provider: "codex",
              reasoning: "high",
              providerOptions: {
                openai: { serviceTier: "priority", textVerbosity: "low", store: false },
              },
            },
          } as never)
        : original(requestId);
    const built = build();

    const head = await call(built, { action: "read", ref: child.runId, maxCharsPerItem: 10 });
    expect(head).toMatchObject({
      model: "codex/gpt-5.4-pro",
      reasoning: "high",
      options: { serviceTier: "priority", textVerbosity: "low" },
      result: { text: "0123456789", truncated: true, nextTextOffset: 10 },
    });
    const rest = await call(built, {
      action: "read",
      ref: `${child.runId}#result`,
      textOffset: 10,
      maxCharsPerItem: 10,
    });
    expect(rest.items).toEqual([
      {
        id: "result",
        role: "assistant",
        kind: "text",
        text: "abcdef",
        truncated: false,
        textOffset: 10,
      },
    ]);
    await expect(call(built, { action: "read", ref: child.runId, textOffset: 10 })).rejects.toThrow(
      /textOffset needs a ref/u,
    );
  });

  it("keeps workflows from another project private", async () => {
    const workflow = seedRun({ id: "elsewhere" });
    const other = realpathSync(mkdtempSync(path.join(tmpdir(), "lilac-orchestrate-other-")));
    try {
      await expect(
        call(build({ cwd: other }), { action: "read", ref: workflow.runId }),
      ).rejects.toThrow(/outside this run's project/u);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("pages workflow operations from storage beyond the first thousand", async () => {
    const workflow = seedRun({ id: "paged" });
    const base = store.listOperations(workflow.runId).unwrap()[0]!;
    for (let index = 0; index < 1_001; index += 1)
      store.createOperation(
        {
          ...base,
          operationId: `phase-${String(index).padStart(4, "0")}`,
          callSiteId: `phase-${index}`,
          kind: "phase",
          requestId: null,
          createdAt: base.createdAt + index + 1,
        },
        "test-worker",
      );
    const built = build();

    const latest = await call(built, { action: "read", ref: workflow.runId, limit: 3 });
    expect(latest).toMatchObject({ before: "999", after: "1002" });
    expect(latest.operations.map((item: { operationId: string }) => item.operationId)).toEqual([
      "phase-0998",
      "phase-0999",
      "phase-1000",
    ]);

    const beyond = await call(built, { action: "read", ref: workflow.runId, after: "1000" });
    expect(beyond.operations.map((item: { operationId: string }) => item.operationId)).toEqual([
      "phase-0999",
      "phase-1000",
    ]);

    const operation = { runId: workflow.runId, operationId: "failed" };
    store.createOperation(
      { ...base, ...operation, callSiteId: "failed", kind: "phase", requestId: null },
      "test-worker",
    );
    store.transitionOperation({
      ...operation,
      from: "running",
      to: "failed",
      now: Date.now(),
      error: "disk full",
      runOwnerId: "test-worker",
    });
    const ref = `${workflow.runId}#failed`;
    const opened = await call(built, { action: "read", ref, maxCharsPerItem: 5 });
    expect(opened.operations).toEqual([
      expect.objectContaining({
        operationId: "failed",
        error: { text: "disk ", truncated: true, nextTextOffset: 5 },
      }),
    ]);
    const rest = await call(built, { action: "read", ref, textOffset: 5 });
    expect(rest.operations[0].error).toEqual({ text: "full", truncated: false, textOffset: 5 });
    await expect(call(built, { action: "read", ref: `${workflow.runId}#missing` })).rejects.toThrow(
      /No item 'missing'/u,
    );
  });

  it("lists the subagents in this conversation, nested ones included, newest first", async () => {
    const first = seedRun({
      id: "first",
      subagent: { parentSessionId: PARENT_SESSION, title: "Review" },
      createdAt: 1_000,
    });
    const nested = seedRun({
      id: "nested",
      subagent: {
        parentSessionId: first.childSessionId,
        parentRequestId: first.requestId,
        sessionName: "full-nested",
      },
      createdAt: 2_000,
      finished: { result: "done" },
    });
    seedRun({ id: "elsewhere", subagent: { parentSessionId: "native:other" }, createdAt: 3_000 });

    const listed = await call(build(), { action: "list" });
    expect(listed.items).toEqual([
      expect.objectContaining({
        kind: "subagent",
        ref: nested.runId,
        parentRef: first.runId,
        state: "succeeded",
        controllable: false,
      }),
      expect.objectContaining({
        kind: "subagent",
        ref: first.runId,
        title: "Review",
        client: "native",
        controllable: true,
      }),
    ]);
    expect(listed.before).toBeUndefined();

    const page = await call(build(), { action: "list", limit: 1 });
    expect(page.items.map((item: { ref: string }) => item.ref)).toEqual([nested.runId]);
    const next = await call(build(), { action: "list", limit: 1, before: page.before });
    expect(next.items.map((item: { ref: string }) => item.ref)).toEqual([first.runId]);

    const active = await call(build(), { action: "list", state: "active" });
    expect(active.items.map((item: { ref: string }) => item.ref)).toEqual([first.runId]);

    const fromChild = build({
      runProfile: "full",
      canControl: false,
      requestContext: primaryContext({
        requestId: first.requestId,
        sessionId: first.childSessionId,
        subagentDepth: 1,
        subagentProfile: "full",
        serverOwnedRequest: undefined,
      }),
    });
    const seen = await call(fromChild, { action: "list" });
    expect(seen.items).toEqual([
      expect.objectContaining({ ref: nested.runId, controllable: false }),
      expect.objectContaining({ ref: first.runId, self: true, controllable: false }),
    ]);
  });

  it("lists the runs a user started, and only workflows in this project", async () => {
    const mine = seedRun({
      id: "mine",
      subagent: { parentSessionId: "native:another-thread" },
      createdAt: 1_000,
    });
    seedRun({
      id: "theirs",
      subagent: { parentSessionId: "native:their-thread" },
      origin: { userId: "someone-else" },
    });
    const workflow = seedRun({ id: "report", createdAt: 2_000 });

    const subagents = await call(build(), { action: "list", scope: "user", kind: "subagent" });
    expect(subagents.items.map((item: { ref: string }) => item.ref)).toEqual([mine.runId]);
    expect(subagents.items[0]).toMatchObject({ controllable: false });

    const workflows = await call(build(), { action: "list", scope: "user", kind: "workflow" });
    expect(workflows.items).toEqual([
      expect.objectContaining({ kind: "workflow", ref: workflow.runId, name: "nightly-report" }),
    ]);

    const other = realpathSync(mkdtempSync(path.join(tmpdir(), "lilac-orchestrate-other-")));
    try {
      const elsewhere = await call(build({ cwd: other }), {
        action: "list",
        scope: "user",
        kind: "workflow",
      });
      expect(elsewhere.items).toEqual([]);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("lists threads on the user's surface and, through a linked account, Discord", async () => {
    const config = {
      ...CONFIG,
      surface: {
        ...CONFIG.surface,
        discord: {
          ...CONFIG.surface.discord,
          allowedChannelIds: ["111", "222"],
          allowedGuildIds: [],
        },
      },
    } as typeof CONFIG;
    const threadCalls: unknown[] = [];
    const sessionLimits: (number | undefined)[] = [];
    let links: Result<readonly string[], NativeAuthError> = Result.ok(["d-owner"]);
    const native = {
      linkedDiscordIds: async (userId: string) => (userId === "owner" ? links : Result.ok([])),
      threads: (userId: string, input: unknown) => {
        threadCalls.push({ userId, input });
        return Result.ok({
          items: [{ id: "t1", title: "Plan", updatedAt: 5_000, active: true }],
          nextCursor: "5000_t1",
        });
      },
    };
    const discordAdapter = {
      listSessions: async (options?: { limit?: number }) => {
        sessionLimits.push(options?.limit);
        return Result.ok([
          {
            ref: { platform: "discord", channelId: "111" },
            title: "#dev",
            kind: "channel",
            updatedAt: 3_000,
          },
          {
            ref: { platform: "discord", channelId: "999" },
            title: "#secret",
            kind: "channel",
            updatedAt: 4_000,
          },
          {
            ref: { platform: "discord", channelId: "222" },
            title: "#ops",
            kind: "channel",
            updatedAt: 2_000,
          },
        ]);
      },
    };
    const built = build({
      config,
      directory: { native: native as never, discordAdapter: () => discordAdapter as never },
    });

    const nativeThreads = await call(built, { action: "list", scope: "user", limit: 1 });
    expect(nativeThreads).toEqual({
      items: [
        {
          kind: "thread",
          ref: "native:t1",
          title: "Plan",
          updatedAt: new Date(5_000).toISOString(),
          active: true,
        },
      ],
      before: "5000_t1",
    });
    expect(threadCalls).toEqual([{ userId: "owner", input: { limit: 1 } }]);

    const discord = await call(built, {
      action: "list",
      scope: "user",
      client: "discord",
      limit: 1,
    });
    expect(discord.items.map((item: { ref: string }) => item.ref)).toEqual(["discord:111"]);
    expect(sessionLimits).toEqual([Number.MAX_SAFE_INTEGER]);
    const rest = await call(built, {
      action: "list",
      scope: "user",
      client: "discord",
      before: discord.before,
    });
    expect(rest).toEqual({
      items: [expect.objectContaining({ ref: "discord:222", title: "#ops" })],
    });

    const unlinked = build({
      config,
      requestContext: primaryContext({ requestInitiator: { platform: "native", userId: "guest" } }),
      directory: { native: native as never, discordAdapter: () => discordAdapter as never },
    });
    await expect(
      call(unlinked, { action: "list", scope: "user", client: "discord" }),
    ).rejects.toThrow(/no linked discord account/u);

    links = Result.ok([]);
    await expect(call(built, { action: "list", scope: "user", client: "discord" })).rejects.toThrow(
      /no linked discord account/u,
    );

    links = Result.err(authFailure("unavailable", "Provider user is unavailable"));
    await expect(call(built, { action: "list", scope: "user", client: "discord" })).rejects.toThrow(
      /account provider is unavailable/u,
    );
  });

  it("lists the configured owner's threads and runs for a heartbeat", async () => {
    const config = {
      ...CONFIG,
      surface: {
        ...CONFIG.surface,
        native: {
          ...CONFIG.surface.native,
          auth: { ...CONFIG.surface.native.auth, ownerId: "owner" },
        },
      },
    } as typeof CONFIG;
    const native = {
      linkedDiscordIds: async () => Result.ok([]),
      threads: (userId: string) =>
        Result.ok({ items: [{ id: userId, title: "Plan", updatedAt: 5_000, active: false }] }),
    } as never;
    const requestContext = primaryContext({
      sessionId: "__heartbeat__",
      requestClient: "unknown",
      serverOwnedRequest: undefined,
      requestInitiator: undefined,
      requestInitiatorSessionId: undefined,
    });
    const run = seedRun({ id: "mine", subagent: { parentSessionId: "native:another-thread" } });
    const options = { config, directory: { native }, requestContext };
    const heartbeat = build({ ...options, heartbeat: true });

    const threads = await call(heartbeat, { action: "list", scope: "user" });
    expect(threads.items).toMatchObject([{ kind: "thread", ref: "native:owner" }]);
    const runs = await call(heartbeat, { action: "list", scope: "user", kind: "subagent" });
    expect(runs.items).toMatchObject([{ ref: run.runId, controllable: false }]);

    await expect(call(build(options), { action: "list", scope: "user" })).rejects.toThrow(
      /no verified surface user/u,
    );
  });

  it("lets a Discord run read only the native threads that relayed into its channel", async () => {
    const reads: unknown[] = [];
    const nativePort: SurfaceThreadControlPort = {
      read: async (caller, threadId) => {
        reads.push({ caller, threadId });
        return Result.ok({ threadId, title: "Web", activeRunId: null, items: [], hasMore: false });
      },
      send: async () => Result.ok({ disposition: "posted", messageId: "m" }),
      interrupt: async () => Result.ok({ status: "idle" }),
    };
    const discordPort: SurfaceThreadControlPort = {
      read: async (_caller, threadId) =>
        Result.ok({ threadId, title: "#dev", activeRunId: null, items: [], hasMore: false }),
      send: async () => Result.ok({ disposition: "posted", messageId: "m" }),
      interrupt: async () => Result.ok({ status: "idle" }),
      relaySources: (channelId) =>
        channelId === "111"
          ? [{ platform: "native", threadId: "web-thread", userId: "owner" }]
          : [],
    };
    const threadControl = {
      resolve: (platform: string) => {
        if (platform === "native") return nativePort;
        return platform === "discord" ? discordPort : null;
      },
    };
    const discordRun = build({
      threadControl,
      requestContext: primaryContext({
        requestId: "discord:111:5",
        sessionId: "111",
        requestClient: "discord",
        serverOwnedRequest: undefined,
        requestInitiator: undefined,
        requestInitiatorSessionId: undefined,
      }),
    });

    expect(
      await call(discordRun, { action: "read", ref: "native:web-thread", view: "activity" }),
    ).toMatchObject({ kind: "thread", ref: "native:web-thread" });
    expect(reads).toEqual([
      {
        caller: { userId: "owner", sourceThreadId: "web-thread", relayed: true },
        threadId: "web-thread",
      },
    ]);
    await expect(call(discordRun, { action: "read", ref: "native:other-thread" })).rejects.toThrow(
      /cannot read native:other-thread/u,
    );
  });

  it("lists subagents that a scripted workflow's agent step delegated from this conversation", async () => {
    const workflow = seedRun({ id: "flow", createdAt: 1_000 });
    const stepChild = seedRun({
      id: "step-child",
      subagent: {
        parentSessionId: `workflow:${workflow.runId}:agent`,
        parentRequestId: workflow.requestId,
      },
      createdAt: 2_000,
    });
    const listed = await call(build(), { action: "list" });
    expect(listed.items).toEqual([
      expect.objectContaining({ ref: stepChild.runId, controllable: false, self: false }),
    ]);
  });

  it("authorizes a subagent read on the run's own surface only", async () => {
    const child = seedRun({
      id: "discord-child",
      subagent: { parentSessionId: "channel-1" },
      origin: { client: "discord", sessionId: "channel-1", userId: "d-user" },
    });
    const nativePort: SurfaceThreadControlPort = {
      read: async (_caller, threadId) =>
        Result.ok({ threadId, title: "Same id", activeRunId: null, items: [], hasMore: false }),
      send: async () => Result.ok({ disposition: "posted", messageId: "m" }),
      interrupt: async () => Result.ok({ status: "idle" }),
    };
    const built = build({
      threadControl: { resolve: (platform) => (platform === "native" ? nativePort : null) },
      directory: { native: { linkedDiscordIds: async () => Result.ok([]) } as never },
    });
    await expect(call(built, { action: "read", ref: child.runId })).rejects.toThrow(/cannot read/u);
  });

  it("lists unseen allowlisted Discord channels and follows allowlist changes mid-run", async () => {
    const withAllowlist = (ids: string[]) =>
      ({
        ...CONFIG,
        surface: {
          ...CONFIG.surface,
          discord: { ...CONFIG.surface.discord, allowedChannelIds: ids, allowedGuildIds: [] },
        },
      }) as typeof CONFIG;
    let current = withAllowlist(["111", "333", "333"]);
    const built = build({
      config: withAllowlist([]),
      directory: {
        getConfig: async () => current,
        discordAdapter: () =>
          ({
            listSessions: async () =>
              Result.ok([
                {
                  ref: { platform: "discord", channelId: "111" },
                  title: "#dev",
                  kind: "channel",
                  updatedAt: 5_000,
                },
              ]),
          }) as never,
      },
      requestContext: primaryContext({
        requestClient: "unknown",
        sessionId: "sub:discord:111:named:helper",
        requestInitiator: { platform: "discord", userId: "d-user" },
        requestInitiatorSessionId: "111",
        subagentDepth: 1,
        subagentProfile: "full",
        serverOwnedRequest: undefined,
      }),
      runProfile: "full",
    });
    const listed = await call(built, { action: "list", scope: "user" });
    expect(listed.items.map((item: { ref: string }) => item.ref)).toEqual([
      "discord:111",
      "discord:333",
    ]);

    current = withAllowlist(["333"]);
    const after = await call(built, { action: "list", scope: "user" });
    expect(after.items.map((item: { ref: string }) => item.ref)).toEqual(["discord:333"]);
  });

  describe("reading threads", () => {
    type Read = { port: string; caller: unknown; threadId: string; input: unknown };

    function ports(reads: Read[]) {
      const port = (name: "native" | "discord"): SurfaceThreadControlPort => ({
        read: async (caller, threadId, input) => {
          reads.push({ port: name, caller, threadId, input });
          return Result.ok({
            threadId,
            title: name,
            activeRunId: null,
            items: [{ id: "m1", role: "user", kind: "text", text: "hi", truncated: false }],
            hasMore: true,
            before: "m1",
            after: "m1",
          });
        },
        send: async () => Result.ok({ disposition: "posted", messageId: "m" }),
        interrupt: async () => Result.ok({ status: "idle" }),
      });
      const native = port("native");
      const discord = port("discord");
      return {
        resolve: (platform: string) => {
          if (platform === "native") return native;
          return platform === "discord" ? discord : null;
        },
      };
    }

    /** `t-mine` belongs to the run's user, and `t-other` only to memory. */
    function directory(options: { memory?: boolean; linked?: boolean } = {}) {
      return {
        native: {
          linkedDiscordIds: async () => Result.ok(options.linked ? ["d-owner"] : []),
          canRead: (_userId: string, threadId: string) => threadId === "t-mine",
        } as never,
        ...(options.memory ? { conversationThreads: { search: async () => ({}) } as never } : {}),
      };
    }

    const discordPrimary = primaryContext({
      requestId: "discord:111:5",
      sessionId: "111",
      requestClient: "discord",
      serverOwnedRequest: undefined,
      requestInitiator: undefined,
      requestInitiatorSessionId: undefined,
    });

    it("opens a ref around its message, or one item from a text offset", async () => {
      const reads: Read[] = [];
      const built = build({ threadControl: ports(reads), directory: directory() });

      expect(await call(built, { action: "read", ref: "native:t-mine#m1", limit: 5 })).toEqual({
        kind: "thread",
        ref: "native:t-mine",
        title: "native",
        activeRunId: null,
        items: [{ id: "m1", role: "user", kind: "text", text: "hi", truncated: false }],
        before: "m1",
        after: "m1",
      });
      await call(built, { action: "read", ref: "native:t-mine#m1", textOffset: 40 });
      expect(reads.map((read) => read.input)).toEqual([
        { view: "messages", limit: 5, maxCharsPerItem: 2_000, around: "m1" },
        {
          view: "messages",
          limit: 20,
          maxCharsPerItem: 2_000,
          item: { id: "m1", textOffset: 40 },
        },
      ]);

      await expect(call(built, { action: "read", ref: "t-mine" })).rejects.toThrow(/not a ref/u);
    });

    it("pages from a cursor when the ref still names an item", async () => {
      const reads: Read[] = [];
      const built = build({ threadControl: ports(reads), directory: directory() });
      const ref = "native:t-mine#m1";
      await call(built, { action: "read", ref, after: "m9" });
      await call(built, { action: "read", ref, before: "m0" });
      const page = { view: "messages", limit: 20, maxCharsPerItem: 2_000 };
      expect(reads.map((read) => read.input)).toEqual([
        { ...page, after: "m9" },
        { ...page, before: "m0" },
      ]);
      await expect(
        call(built, { action: "read", ref, after: "m9", textOffset: 5 }),
      ).rejects.toThrow(/omit before and after/u);
    });

    it("names a thread's parent channel, except to a restricted run", async () => {
      const discord = {
        read: async (_caller: unknown, threadId: string) =>
          Result.ok({
            threadId,
            parentThreadId: "100",
            title: "Deploy fails",
            activeRunId: null,
            items: [],
            hasMore: false,
          }),
      } as unknown as SurfaceThreadControlPort;
      const options = {
        threadControl: { resolve: () => discord },
        directory: directory({ memory: true }),
      };
      const input = { action: "read", ref: "discord:111" };
      const read = await call(build({ ...options, requestContext: discordPrimary }), input);
      expect(read).toMatchObject({ ref: "discord:111", parentRef: "discord:100" });
      expect(read).not.toHaveProperty("parentThreadId");
      const restricted = await call(
        build({ ...options, requestContext: { ...discordPrimary, safetyMode: "restricted" } }),
        input,
      );
      expect(restricted).not.toHaveProperty("parentRef");
      expect(restricted).not.toHaveProperty("parentThreadId");
    });

    it("reads other users' native threads only through memory, and only their messages", async () => {
      const reads: Read[] = [];
      const threadControl = ports(reads);
      const withMemory = build({ threadControl, directory: directory({ memory: true }) });

      await call(withMemory, { action: "read", ref: "native:t-mine", view: "activity" });
      await call(withMemory, { action: "read", ref: "native:t-other" });
      expect(reads.map(({ caller, threadId }) => ({ caller, threadId }))).toEqual([
        { caller: { userId: "owner", sourceThreadId: PARENT_SESSION }, threadId: "t-mine" },
        { caller: null, threadId: "t-other" },
      ]);
      for (const denied of [
        { ref: "native:t-other", view: "activity" },
        { ref: "native:t-other#m1:part", textOffset: 0 },
      ])
        await expect(call(withMemory, { action: "read", ...denied })).rejects.toThrow(
          /only the messages/u,
        );

      const withoutMemory = build({ threadControl, directory: directory() });
      await expect(call(withoutMemory, { action: "read", ref: "native:t-other" })).rejects.toThrow(
        /cannot read native:t-other/u,
      );
      expect(reads).toHaveLength(2);
    });

    it("gives Discord and heartbeat runs the same memory as native ones", async () => {
      const reads: Read[] = [];
      const heartbeat = primaryContext({
        sessionId: "__heartbeat__",
        requestClient: "unknown",
        serverOwnedRequest: undefined,
        requestInitiator: undefined,
        requestInitiatorSessionId: undefined,
      });
      for (const requestContext of [discordPrimary, heartbeat]) {
        const built = build({
          threadControl: ports(reads),
          directory: directory({ memory: true }),
          requestContext,
        });
        await call(built, { action: "read", ref: "native:t-other" });
        await call(built, { action: "read", ref: "discord:222" });
        await expect(
          call(built, { action: "read", ref: "discord:222:9", view: "activity" }),
        ).rejects.toThrow(/only the messages/u);
      }
      expect(reads.map(({ port, caller }) => ({ port, caller }))).toEqual([
        { port: "native", caller: null },
        { port: "discord", caller: null },
        { port: "native", caller: null },
        { port: "discord", caller: null },
      ]);
    });

    it("needs a linked account to reach Discord from native when memory is off", async () => {
      const reads: Read[] = [];
      const linked = build({
        threadControl: ports(reads),
        directory: directory({ linked: true }),
      });
      await call(linked, { action: "read", ref: "discord:111:222", view: "activity" });
      expect(reads).toMatchObject([
        {
          port: "discord",
          threadId: "discord:111:222",
          caller: {
            userId: "d-owner",
            sourceThreadId: PARENT_SESSION,
            source: { platform: "native", userId: "owner" },
          },
        },
      ]);

      const unlinked = build({ threadControl: ports(reads), directory: directory() });
      await expect(call(unlinked, { action: "read", ref: "discord:111" })).rejects.toThrow(
        /cannot read discord:111/u,
      );
    });

    it("keeps a restricted run in its own conversation", async () => {
      const reads: Read[] = [];
      const child = seedRun({ id: "kid", subagent: { parentSessionId: "111" } });
      const built = build({
        threadControl: ports(reads),
        directory: directory({ memory: true }),
        requestContext: { ...discordPrimary, safetyMode: "restricted" },
      });
      const schema = asSchema(built.inputSchema as never).jsonSchema as {
        properties: { action: { enum: string[] } };
      };
      expect(schema.properties.action.enum).toEqual(["search", "read"]);

      await call(built, { action: "read", ref: "discord:111#5" });
      await call(built, { action: "read", ref: "discord:111:5" });
      expect(reads.map((read) => read.threadId)).toEqual(["111", "discord:111:5"]);

      for (const ref of ["discord:222", "discord:222:5", "native:111", child.runId])
        await expect(call(built, { action: "read", ref })).rejects.toThrow(
          /only its own conversation, discord:111/u,
        );
      await expect(
        call(built, { action: "read", ref: "discord:111:5", view: "activity" }),
      ).rejects.toThrow(/only the messages/u);
      await expect(call(built, { action: "list" })).rejects.toThrow(/only its own conversation/u);
      expect(reads).toHaveLength(2);
    });

    it("lets a restricted run name its own channel by alias", async () => {
      const reads: Read[] = [];
      const built = build({
        config: {
          ...CONFIG,
          surface: {
            ...CONFIG.surface,
            discord: { ...CONFIG.surface.discord, allowedChannelIds: ["111", "222"] },
          },
          entity: {
            ...CONFIG.entity,
            sessions: { ...CONFIG.entity?.sessions, discord: { dev: "111", ops: "222" } },
          },
        } as typeof CONFIG,
        threadControl: ports(reads),
        directory: {
          ...directory(),
          discordAdapter: () => ({ listSessions: async () => Result.ok([]) }) as never,
        },
        requestContext: { ...discordPrimary, safetyMode: "restricted" },
      });
      await call(built, { action: "read", ref: "discord:dev" });
      expect(reads.map((read) => read.threadId)).toEqual(["111"]);
      await expect(call(built, { action: "read", ref: "discord:ops" })).rejects.toThrow(
        /only its own conversation/u,
      );
    });
  });

  describe("search", () => {
    const config = {
      ...CONFIG,
      surface: {
        ...CONFIG.surface,
        discord: { ...CONFIG.surface.discord, allowedChannelIds: ["111"], allowedGuildIds: [] },
      },
    } as typeof CONFIG;

    function topic(input: {
      surface: "native" | "discord";
      channelId: string;
      title: string;
      brief: string;
      subjectMessageId?: string;
    }) {
      return {
        surface: input.surface,
        threadId: `${input.surface}:${input.channelId}`,
        title: input.title,
        brief: input.brief,
        session: { platform: input.surface, channelId: input.channelId },
        anchors: {
          startMessageId: "start",
          endMessageId: "end",
          ...(input.subjectMessageId ? { subjectMessageId: input.subjectMessageId } : {}),
        },
      };
    }

    function message(threadId: string, messageId: string, text: string, title = "Auth") {
      return {
        threadId,
        messageId,
        title,
        text,
        turnId: "turn",
        authorId: "u",
        createdAt: 1_000,
        ordinal: 0,
      };
    }

    function discordChannel(
      sessionId: string,
      entries: { messageId?: string; requestId?: string; score: number }[],
    ) {
      return {
        key: `hit:${sessionId}`,
        source: "conversation",
        origin: { kind: "session", platform: "discord", sessionId, label: "#dev" },
        entries: [
          entries.map((entry) => ({ kind: "message", matched: true, text: "jwt", ...entry })),
        ],
      };
    }

    function sources(calls: Record<string, unknown>[]) {
      return {
        native: {
          linkedDiscordIds: async () => Result.ok([]),
          memoryMessages: (input: object) => {
            calls.push({ source: "memory", ...input });
            return Result.ok([
              ...[1, 2, 3, 4].map((n) => message("t1", `m${n}`, `jwt number ${n}`)),
              message("t2", "m9", "nothing here", "All about jwt"),
              message("t2", "m10", "nothing here either", "All about jwt"),
            ]);
          },
          userMessages: (userId: string, input: object) => {
            calls.push({ source: "user", userId, ...input });
            return Result.ok([message("t1", "m1", "jwt number 1")]);
          },
        } as never,
        conversationThreads: {
          search: async (input: object) => {
            calls.push({ source: "topics", ...input });
            return {
              meta: {},
              results: [
                topic({
                  surface: "native",
                  channelId: "t1",
                  title: "Auth refactor",
                  brief: "Moved sessions to JWT",
                  subjectMessageId: "m2",
                }),
                topic({ surface: "discord", channelId: "999", title: "Hidden", brief: "secret" }),
              ],
            };
          },
        } as never,
        discovery: {
          searchResult: async (input: object) => {
            calls.push({ source: "discord", ...input });
            return Result.ok({
              meta: {},
              groups: [
                // Discovery lists a channel's messages by time, so scores decide the order.
                discordChannel("111", [
                  { requestId: "discord:111:60:wake:w1", score: 1 },
                  { messageId: "50", score: 2 },
                ]),
                discordChannel("999", [{ messageId: "51", score: 3 }]),
              ],
            });
          },
        } as never,
      };
    }

    it("returns one row per matching place, a few per thread, from every source in turn", async () => {
      const calls: Record<string, unknown>[] = [];
      const built = build({ config, directory: sources(calls) });
      const found = await call(built, { action: "search", query: "jwt" });
      expect(found.items).toEqual([
        {
          ref: "native:t1#m2",
          title: "Auth refactor",
          snippet: "Moved sessions to JWT",
          matchedBy: "topic",
        },
        expect.objectContaining({ ref: "native:t1#m1", matchedBy: "text" }),
        expect.objectContaining({ ref: "discord:111#50", title: "#dev", matchedBy: "text" }),
        // An answer is found under the message that asked for it, and a job wake's under the
        // message its job came from.
        expect.objectContaining({ ref: "discord:111#60" }),
        expect.objectContaining({ ref: "native:t1#m3" }),
        // A title match is one place, however many messages its thread has.
        expect.objectContaining({ ref: "native:t2", snippet: "All about jwt" }),
      ]);
      expect(calls.map((entry) => entry.source).sort()).toEqual(["discord", "memory", "topics"]);

      const limited = await call(built, { action: "search", query: "jwt", limit: 2 });
      expect(limited.items).toHaveLength(2);
    });

    it("describes the topic to the topic search only", async () => {
      const calls: Record<string, unknown>[] = [];
      const built = build({ config, directory: sources(calls) });
      const about = "Moving the auth service from sessions to JWT";
      await call(built, { action: "search", query: "jwt", about });
      expect(calls).toHaveLength(3);
      for (const { source, ...input } of calls) {
        expect(input.query).toBe("jwt");
        expect(input.about).toBe(source === "topics" ? about : undefined);
      }
    });

    it("searches only topics when given only about", async () => {
      const calls: Record<string, unknown>[] = [];
      const built = build({ config, directory: sources(calls) });
      const about = "Moving the auth service from sessions to JWT";
      const found = await call(built, { action: "search", about });
      expect(calls).toEqual([expect.objectContaining({ source: "topics", query: about })]);
      expect(found.items).toEqual([
        expect.objectContaining({ ref: "native:t1#m2", matchedBy: "topic" }),
      ]);

      const { conversationThreads: _memory, ...withoutMemory } = sources([]);
      for (const requestContext of [primaryContext(), primaryContext({ safetyMode: "restricted" })])
        await expect(
          call(build({ config, directory: withoutMemory, requestContext }), {
            action: "search",
            about,
          }),
        ).rejects.toThrow(/cannot search; pass query/u);
    });

    it("searches topics and Discord at the same time", async () => {
      const topicsStarted = Promise.withResolvers<void>();
      const discordStarted = Promise.withResolvers<void>();
      const { native: _native, ...directory } = sources([]);
      const built = build({
        config,
        directory: {
          ...directory,
          conversationThreads: {
            search: async () => {
              topicsStarted.resolve();
              await discordStarted.promise;
              return { meta: {}, results: [] };
            },
          } as never,
          discovery: {
            searchResult: async () => {
              discordStarted.resolve();
              await topicsStarted.promise;
              return Result.ok({ meta: {}, groups: [] });
            },
          } as never,
        },
      });
      const found = await call(built, { action: "search", query: "jwt" });
      expect(found.items).toEqual([]);
    });

    it("reports the topic error when Discord fails too", async () => {
      const built = build({
        config,
        directory: {
          conversationThreads: {
            search: async () => {
              throw new Error("topic store unavailable");
            },
          } as never,
          discovery: {
            searchResult: async () => {
              throw new Error("discord lookup failed");
            },
          } as never,
        },
      });
      await expect(call(built, { action: "search", query: "jwt" })).rejects.toThrow(
        /^topic store unavailable$/u,
      );
    });

    it("cuts snippets around the match", async () => {
      const built = build({
        config,
        directory: {
          native: {
            linkedDiscordIds: async () => Result.ok([]),
            userMessages: () =>
              Result.ok([message("t1", "m1", `${"a".repeat(500)} jwt ${"b".repeat(500)}`)]),
          } as never,
        },
      });
      const found = await call(built, { action: "search", query: "jwt", maxCharsPerItem: 30 });
      expect(found.items[0].snippet).toBe("…aaaaaaaaa jwt bbbbbbbbbbbbbbbb…");
    });

    it("searches within one thread, and passes time bounds to every source", async () => {
      const calls: Record<string, unknown>[] = [];
      const built = build({ config, directory: sources(calls) });
      const found = await call(built, {
        action: "search",
        query: "jwt",
        in: "native:t1#m5",
        since: "2026-01-01T00:00:00Z",
        until: "2026-02-01T00:00:00Z",
      });
      const afterTs = Date.parse("2026-01-01T00:00:00Z");
      const beforeTs = Date.parse("2026-02-01T00:00:00Z");
      expect(calls).toEqual([
        expect.objectContaining({
          source: "topics",
          surface: "native",
          sessionId: "t1",
          afterTs,
          beforeTs,
        }),
        expect.objectContaining({ source: "memory", threadId: "t1", afterTs, beforeTs }),
      ]);
      expect(
        found.items.filter((item: { ref: string }) => item.ref.startsWith("native:t1#")),
      ).toHaveLength(4);

      calls.length = 0;
      await call(built, { action: "search", query: "jwt", client: "discord", since: "7d" });
      expect(calls.map((entry) => entry.source)).toEqual(["topics", "discord"]);
      expect(calls[1]!.lookbackTime).toBeCloseTo(7 * 24 * 60 * 60 * 1_000, -3);

      calls.length = 0;
      await call(built, {
        action: "search",
        query: "jwt",
        client: "discord",
        until: "2000-01-01T00:00:00Z",
      });
      expect(calls[1]!.offsetTime).toBe("2000-01-01T00:00:00.000Z");

      await expect(
        call(built, { action: "search", query: "x", in: "native:t1", client: "native" }),
      ).rejects.toThrow(/not both/u);
      await expect(call(built, { action: "search", query: "x", since: "lately" })).rejects.toThrow(
        /since must be an ISO time/u,
      );
      await expect(call(built, { action: "search" })).rejects.toThrow(/requires query or about/u);
      await expect(call(built, { action: "search", query: "x", ref: "native:t1" })).rejects.toThrow(
        /in, not ref/u,
      );
    });

    it("searches only what the user can read when memory is off", async () => {
      const calls: Record<string, unknown>[] = [];
      const { conversationThreads: _memory, ...directory } = sources(calls);
      await call(build({ config, directory }), { action: "search", query: "jwt" });
      expect(calls).toEqual([expect.objectContaining({ source: "user", userId: "owner" })]);
    });

    it("keeps a restricted run's search in its own conversation", async () => {
      const calls: Record<string, unknown>[] = [];
      const built = build({
        config,
        directory: sources(calls),
        requestContext: primaryContext({ safetyMode: "restricted" }),
      });
      await call(built, { action: "search", query: "jwt" });
      expect(calls).toEqual([
        expect.objectContaining({ source: "topics", sessionId: "parent-thread" }),
        expect.objectContaining({ source: "user", userId: "owner", threadId: "parent-thread" }),
      ]);
      await expect(
        call(built, { action: "search", query: "jwt", in: "native:t2" }),
      ).rejects.toThrow(/only its own conversation/u);
      await expect(
        call(built, { action: "search", query: "jwt", client: "discord" }),
      ).rejects.toThrow(/only its own conversation/u);
    });
  });
});
