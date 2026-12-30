import { describe, expect, it } from "bun:test";
import { parseCoreConfigV1ToUniversal } from "@stanley2058/lilac-utils";
import { Result } from "better-result";

import {
  type DiscordRelayPort,
  type DiscordRouterView,
} from "@stanley2058/lilac-discord-store/discord-relay";
import type { TranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import { createDiscordThreadControl } from "../../../../../packages/surface-discord/src/discord-thread-control";
import { subagentMessages } from "@stanley2058/lilac-surface-native/subagents";
import type {
  LimitOpts,
  MsgRef,
  SessionRef,
  SurfaceMessage,
} from "@stanley2058/lilac-surface-contracts/types";
import { SurfaceAdapterStub } from "../../../../../packages/surface-contracts/tests/helpers/surface-adapter-stub";

const CHANNEL_ID = "111111111111111111";
const OTHER_CHANNEL_ID = "222222222222222222";
const CALLER = { userId: "user-1", sourceThreadId: CHANNEL_ID };
const READ = { view: "messages" as const, limit: 3, maxCharsPerItem: 100 };

function message(
  messageId: string,
  input: { userId: string; text: string; ts: number; userName?: string; deleted?: boolean },
): SurfaceMessage {
  return {
    ref: { platform: "discord", channelId: CHANNEL_ID, messageId },
    session: { platform: "discord", channelId: CHANNEL_ID },
    ...input,
  };
}

function fakeAdapter(
  messages: readonly SurfaceMessage[],
  replyChains: Readonly<Record<string, readonly string[]>> = {},
) {
  const listed: { sessionRef: SessionRef; opts?: LimitOpts }[] = [];
  class ThreadAdapter extends SurfaceAdapterStub {
    override async readMsg(msgRef: MsgRef) {
      return Result.ok(messages.find((entry) => entry.ref.messageId === msgRef.messageId) ?? null);
    }
    override async listMsg(sessionRef: SessionRef, opts?: LimitOpts) {
      listed.push({ sessionRef, ...(opts ? { opts } : {}) });
      return Result.ok([...messages]);
    }
    override async planReplyChain(msgRef: MsgRef) {
      return Result.ok(
        (replyChains[msgRef.messageId] ?? [msgRef.messageId]).map((messageId) => ({
          ...msgRef,
          messageId,
        })),
      );
    }
    override async planMergeBlockEndingAt(msgRef: MsgRef) {
      return Result.ok([msgRef]);
    }
  }
  return { adapter: new ThreadAdapter(), listed };
}

function fakeRelay() {
  const sent: Parameters<DiscordRelayPort["sendRelayMessage"]>[0][] = [];
  const cancelled: Parameters<DiscordRelayPort["cancelRequest"]>[0][] = [];
  const relay: DiscordRelayPort = {
    cancelRequest: async (input) => {
      cancelled.push(input);
    },
    sendRelayMessage: async (input) => {
      sent.push(input);
      return Result.ok({ platform: "discord", channelId: input.channelId, messageId: "900" });
    },
    relaySourcesForChannel: (channelId) =>
      channelId === CHANNEL_ID ? [{ platform: "native", threadId: "web", userId: "owner" }] : [],
  };
  return { relay, sent, cancelled };
}

function control(
  messages: readonly SurfaceMessage[],
  options: {
    relay?: DiscordRelayPort;
    router?: DiscordRouterView;
    transcriptStore?: TranscriptStore;
    replyChains?: Readonly<Record<string, readonly string[]>>;
  } = {},
) {
  const config = parseCoreConfigV1ToUniversal({
    surface: { discord: { botName: "lilac", allowedChannelIds: [CHANNEL_ID] } },
    entity: { sessions: { discord: { ops: CHANNEL_ID } } },
  });
  const { adapter, listed } = fakeAdapter(messages, options.replyChains);
  return {
    port: createDiscordThreadControl({
      adapter,
      getConfig: async () => config,
      projectDisplayMessages: subagentMessages,
      ...(options.relay ? { relay: options.relay } : {}),
      ...(options.router ? { router: options.router } : {}),
      transcriptStore: () => options.transcriptStore,
    }),
    listed,
  };
}

const NATIVE_CALLER = {
  userId: "discord-user",
  sourceThreadId: "native:web",
  source: { platform: "native" as const, userId: "owner" },
};

describe("Discord thread control", () => {
  it("reads the rest of one truncated message from a text offset", async () => {
    const { port } = control([message("1", { userId: "user-1", text: "0123456789", ts: 10 })]);
    const head = await port.read(CALLER, "#ops", { ...READ, maxCharsPerItem: 4 });
    expect(head.unwrap().items[0]).toMatchObject({ text: "0123", nextTextOffset: 4 });

    const rest = await port.read(CALLER, "#ops", {
      ...READ,
      maxCharsPerItem: 4,
      item: { id: "1", textOffset: 8 },
    });
    expect(rest.unwrap().items).toEqual([
      { id: "1", role: "user", kind: "text", text: "89", truncated: false, textOffset: 8 },
    ]);
  });

  it("reads an allowed channel oldest first with authors and paging cursors", async () => {
    // Discord returns pages newest first.
    const { port, listed } = control([
      message("3", { userId: "bot", text: "On it.", ts: 30 }),
      message("2", { userId: "user-2", userName: "kai", text: "", ts: 20 }),
      message("1", { userId: "user-1", userName: "stanley", text: "Check the logs", ts: 10 }),
    ]);

    const read = await port.read(CALLER, "#ops", { ...READ, before: "9" });

    expect(listed).toEqual([
      {
        sessionRef: expect.objectContaining({ platform: "discord", channelId: CHANNEL_ID }),
        opts: { limit: 3, beforeMessageId: "9" },
      },
    ]);
    expect(read.unwrap()).toEqual({
      threadId: CHANNEL_ID,
      title: "#ops",
      activeRunId: null,
      items: [
        {
          id: "1",
          role: "user",
          kind: "text",
          text: "Check the logs",
          truncated: false,
          author: "stanley",
        },
        { id: "3", role: "assistant", kind: "text", text: "On it.", truncated: false },
      ],
      hasMore: true,
      before: "1",
      after: "3",
    });
  });

  describe("a thread opened on a message", () => {
    const THREAD_ID = "333333333333333333";
    const PLACEHOLDER_ID = "333333333333333334";
    const REPLY_ID = "333333333333333335";
    const session = {
      platform: "discord" as const,
      channelId: THREAD_ID,
      guildId: "guild",
      parentChannelId: CHANNEL_ID,
    };
    const opening = message(THREAD_ID, {
      userId: "user-1",
      userName: "stanley",
      text: "Deploy fails",
      ts: 10,
    });

    function threadMessage(messageId: string, text: string, raw?: unknown): SurfaceMessage {
      return {
        ref: { platform: "discord", channelId: THREAD_ID, messageId },
        session,
        userId: "user-1",
        text,
        ts: 20,
        ...(raw ? { raw } : {}),
      };
    }

    const reply = threadMessage(REPLY_ID, "Any idea?");
    const placeholder = threadMessage(PLACEHOLDER_ID, "", {
      reference: { messageId: THREAD_ID, channelId: CHANNEL_ID, guildId: "guild", type: 0 },
      discord: { type: 21, typeName: "ThreadStarterMessage", isChat: false, system: true },
    });

    function threadPort(input: {
      readonly parent: SurfaceMessage | null;
      readonly allowedChannelId?: string;
    }) {
      class ThreadAdapter extends SurfaceAdapterStub {
        override async listSessions() {
          return Result.ok([]);
        }
        async fetchChannelScope() {
          return { guildId: "guild", parentChannelId: CHANNEL_ID, name: "Deploy fails" };
        }
        override async readMsg(ref: MsgRef) {
          if (ref.channelId === CHANNEL_ID) return Result.ok(input.parent);
          return Result.ok(ref.messageId === PLACEHOLDER_ID ? placeholder : reply);
        }
        override async planReplyChain(ref: MsgRef) {
          return Result.ok([ref]);
        }
        override async planMergeBlockEndingAt(ref: MsgRef) {
          return Result.ok([ref]);
        }
        override async listMsg(_sessionRef: SessionRef, opts?: LimitOpts) {
          if (opts?.afterMessageId === REPLY_ID) return Result.ok([]);
          return Result.ok([reply, placeholder]);
        }
      }
      const config = parseCoreConfigV1ToUniversal({
        surface: {
          discord: {
            botName: "lilac",
            allowedChannelIds: [input.allowedChannelId ?? CHANNEL_ID],
          },
        },
        entity: { sessions: { discord: { deploys: THREAD_ID } } },
      });
      return createDiscordThreadControl({
        adapter: new ThreadAdapter(),
        getConfig: async () => config,
        projectDisplayMessages: subagentMessages,
      });
    }

    it("shows the opening message, the thread's name and its parent channel", async () => {
      const port = threadPort({ parent: opening });
      expect((await port.read(null, THREAD_ID, READ)).unwrap()).toMatchObject({
        threadId: THREAD_ID,
        parentThreadId: CHANNEL_ID,
        title: "Deploy fails",
        items: [
          { id: PLACEHOLDER_ID, text: "Deploy fails", author: "stanley" },
          { id: REPLY_ID, text: "Any idea?" },
        ],
      });
      const named = { title: "Deploy fails", parentThreadId: CHANNEL_ID };
      const newer = await port.read(null, THREAD_ID, { ...READ, after: REPLY_ID });
      expect(newer.unwrap()).toMatchObject({ ...named, items: [] });
      const replyThread = `discord:${THREAD_ID}:${REPLY_ID}`;
      expect((await port.read(null, replyThread, READ)).unwrap()).toMatchObject({
        ...named,
        threadId: replyThread,
      });
      const item = await port.read(null, THREAD_ID, {
        ...READ,
        item: { id: PLACEHOLDER_ID, textOffset: 7 },
      });
      expect(item.unwrap()).toMatchObject({
        ...named,
        items: [{ id: PLACEHOLDER_ID, text: "fails" }],
      });
    });

    it("names the files of an opening message that has no text", async () => {
      const parent = {
        ...opening,
        text: "",
        raw: { attachments: [{ url: "https://cdn.example/crash.png", filename: "crash.png" }] },
      };
      const read = await threadPort({ parent }).read(null, THREAD_ID, READ);
      expect(read.unwrap().items[0]).toMatchObject({
        id: PLACEHOLDER_ID,
        text: "[attachments: crash.png]",
        author: "stanley",
      });
    });

    it("leaves the opening message out when it is gone or its channel is not allowed", async () => {
      for (const port of [
        threadPort({ parent: null }),
        threadPort({ parent: opening, allowedChannelId: THREAD_ID }),
      ])
        expect((await port.read(null, THREAD_ID, READ)).unwrap().items).toMatchObject([
          { id: REPLY_ID },
        ]);
    });
  });

  it("opens a channel around a message, even a deleted one", async () => {
    const { port, listed } = control([]);
    await port.read(null, "#ops", { ...READ, limit: 5, around: "100" });
    expect(listed.map((entry) => entry.opts)).toEqual([
      { limit: 3, beforeMessageId: "100" },
      { limit: 5, afterMessageId: "99" },
    ]);
    expect((await port.read(null, "#ops", { ...READ, around: "x" })).isErr()).toBe(true);
  });

  it("orders messages that share a timestamp by snowflake id", async () => {
    const { port } = control([
      message("1300000000000000002", { userId: "user-1", text: "second", ts: 50 }),
      message("1300000000000000001", { userId: "user-1", text: "first", ts: 50 }),
    ]);

    const read = (await port.read(CALLER, CHANNEL_ID, { ...READ, limit: 2 })).unwrap();

    expect(read.items.map((item) => item.text)).toEqual(["first", "second"]);
    expect(read.before).toBe("1300000000000000001");
    expect(read.after).toBe("1300000000000000002");
  });

  it("rejects a channel outside the allowlist without reading it", async () => {
    const { port, listed } = control([]);

    const read = await port.read(CALLER, OTHER_CHANNEL_ID, READ);

    expect(read.isErr()).toBe(true);
    expect(read.isErr() && read.error.message).toContain("Not allowed");
    expect(listed).toEqual([]);
  });

  it("rejects messages without a relay, and interrupts", async () => {
    const { port } = control([]);

    const sent = await port.send(CALLER, CHANNEL_ID, { text: "hi", mode: "auto" });
    const interrupted = await port.interrupt(CALLER, CHANNEL_ID, {});

    for (const result of [sent, interrupted]) {
      expect(result.isErr() && result.error._tag).toBe("SurfaceOperationUnsupported");
    }
  });

  it("continues a thread by replying to a message target and reports the steer", async () => {
    const { relay, sent } = fakeRelay();
    const admissions: unknown[] = [];
    const { port } = control([message("800", { userId: "bot", text: "working on it", ts: 10 })], {
      relay,
      router: {
        activeRequest: () => ({ requestId: "discord:111:5", outputMessageIds: ["800"] }),
        relayAdmission: (input) => {
          admissions.push(input);
          return { kind: "joins", requestId: "discord:111:5" };
        },
      },
    });

    const result = await port.send(NATIVE_CALLER, `discord:${CHANNEL_ID}:800`, {
      text: "use the retry path",
      mode: "steer",
    });

    expect(result.unwrap()).toEqual({
      disposition: "steered",
      messageId: "900",
      runId: "discord:111:5",
    });
    expect(admissions).toEqual([
      { sessionId: CHANNEL_ID, replyToMessageId: "800", replyToBot: true, steer: true },
    ]);
    expect(sent).toEqual([
      {
        channelId: CHANNEL_ID,
        text: "<@bot>\n-# ↪ Sent from Lilac web for <@discord-user>\nuse the retry path",
        replyToMessageId: "800",
        origin: {
          nonce: expect.any(String),
          platform: "native",
          threadId: "web",
          userId: "owner",
          discordUserId: "discord-user",
          mode: "steer",
        },
      },
    ]);
  });

  it("steers the session's running request through its latest output, whatever the target", async () => {
    const { relay, sent } = fakeRelay();
    const admissions: unknown[] = [];
    const { port } = control([], {
      relay,
      router: {
        activeRequest: () => ({ requestId: "discord:111:5", outputMessageIds: ["700", "800"] }),
        relayAdmission: (input) => {
          admissions.push(input);
          return { kind: "joins", requestId: "discord:111:5" };
        },
      },
    });

    const toTrigger = await port.send(NATIVE_CALLER, `discord:${CHANNEL_ID}:5`, {
      text: "change course",
      mode: "steer",
    });
    const toChannel = await port.send(NATIVE_CALLER, CHANNEL_ID, {
      text: "change course",
      mode: "steer",
    });

    for (const result of [toTrigger, toChannel])
      expect(result.unwrap()).toMatchObject({ disposition: "steered", runId: "discord:111:5" });
    expect(sent.map((input) => input.replyToMessageId)).toEqual(["800", "800"]);
    expect(admissions).toEqual([
      { sessionId: CHANNEL_ID, replyToMessageId: "800", replyToBot: true, steer: true },
      { sessionId: CHANNEL_ID, replyToMessageId: "800", replyToBot: true, steer: true },
    ]);
  });

  it("sends each message under its own nonce, within Discord's limit", async () => {
    const { relay, sent } = fakeRelay();
    const { port } = control([], { relay });
    const send = { text: "change course", mode: "auto" as const };

    await port.send(NATIVE_CALLER, CHANNEL_ID, send);
    await port.send(NATIVE_CALLER, CHANNEL_ID, send);

    const nonces = sent.map((input) => input.origin.nonce);
    expect(new Set(nonces).size).toBe(2);
    expect(Math.max(...nonces.map((nonce) => nonce.length))).toBeLessThanOrEqual(25);
  });

  it("steers a running request that has no output yet with a plain mention", async () => {
    const { relay, sent } = fakeRelay();
    const { port } = control([], {
      relay,
      router: {
        activeRequest: () => ({ requestId: "discord:111:5", outputMessageIds: [] }),
        relayAdmission: (input) =>
          input.steer
            ? { kind: "joins", requestId: "discord:111:5" }
            : { kind: "starts", queued: true },
      },
    });

    const result = await port.send(NATIVE_CALLER, `discord:${CHANNEL_ID}:404`, {
      text: "change course",
      mode: "steer",
    });

    expect(result.unwrap()).toMatchObject({ disposition: "steered", runId: "discord:111:5" });
    expect(sent[0]).not.toHaveProperty("replyToMessageId");
  });

  it("keeps an auto send on the named target while a request runs", async () => {
    const { relay, sent } = fakeRelay();
    const { port } = control([], {
      relay,
      router: {
        activeRequest: () => ({ requestId: "discord:111:5", outputMessageIds: ["800"] }),
        relayAdmission: () => ({ kind: "starts", queued: true }),
      },
    });

    const result = await port.send(NATIVE_CALLER, CHANNEL_ID, { text: "new topic", mode: "auto" });

    expect(result.unwrap()).toMatchObject({ disposition: "queued" });
    expect(sent[0]).not.toHaveProperty("replyToMessageId");
  });

  it("interrupts the channel's running request through its cancel path", async () => {
    const { relay, cancelled } = fakeRelay();
    const running = control([], {
      relay,
      router: {
        activeRequest: () => ({ requestId: "discord:111:5", outputMessageIds: ["800"] }),
        relayAdmission: () => ({ kind: "joins", requestId: "discord:111:5" }),
      },
    });
    const idle = control([], { relay });

    expect((await running.port.interrupt(NATIVE_CALLER, "#ops", {})).unwrap()).toEqual({
      status: "cancelled",
      runId: "discord:111:5",
    });
    expect(
      (
        await running.port.interrupt(NATIVE_CALLER, `discord:${CHANNEL_ID}:1`, {
          runId: "discord:111:4",
        })
      ).unwrap(),
    ).toEqual({ status: "ended", runId: "discord:111:4" });
    expect((await idle.port.interrupt(NATIVE_CALLER, CHANNEL_ID, {})).unwrap()).toEqual({
      status: "idle",
    });
    const sameSurface = await running.port.interrupt(CALLER, CHANNEL_ID, {});
    expect(sameSurface.isErr() && sameSurface.error._tag).toBe("SurfacePermissionDenied");
    expect(cancelled).toEqual([
      { channelId: CHANNEL_ID, requestId: "discord:111:5", discordUserId: "discord-user" },
    ]);
  });

  it("starts a new thread from a channel target, queued while another runs", async () => {
    const { relay, sent } = fakeRelay();
    const { port } = control([], {
      relay,
      router: {
        activeRequest: () => undefined,
        relayAdmission: () => ({ kind: "starts", queued: true }),
      },
    });

    const result = await port.send(NATIVE_CALLER, "#ops", { text: "new topic", mode: "auto" });

    expect(result.unwrap()).toEqual({
      disposition: "queued",
      messageId: "900",
      runId: `discord:${CHANNEL_ID}:900`,
    });
    expect(sent[0]).not.toHaveProperty("replyToMessageId");
  });

  it("starts an idle channel without a router view", async () => {
    const { relay } = fakeRelay();
    const { port } = control([], { relay });

    const result = await port.send(NATIVE_CALLER, CHANNEL_ID, { text: "carry on", mode: "auto" });

    expect(result.unwrap()).toEqual({
      disposition: "started",
      messageId: "900",
      runId: `discord:${CHANNEL_ID}:900`,
    });
  });

  it("rejects a message target that does not exist or is outside the allowlist", async () => {
    const { relay, sent } = fakeRelay();
    const { port } = control([], { relay });

    const missing = await port.send(NATIVE_CALLER, `discord:${CHANNEL_ID}:404`, {
      text: "hi",
      mode: "auto",
    });
    const outside = await port.send(NATIVE_CALLER, `discord:${OTHER_CHANNEL_ID}:1`, {
      text: "hi",
      mode: "auto",
    });

    expect(missing.isErr() && missing.error.message).toContain("No Discord message 404");
    expect(outside.isErr() && outside.error.message).toContain("Not allowed");
    expect(sent).toEqual([]);
  });

  it("reads a message target as the thread a reply to it would see", async () => {
    const snapshot = {
      requestId: "discord:111:1",
      requestClient: "discord",
      sessionId: CHANNEL_ID,
      updatedTs: 20,
      messages: [
        {
          role: "assistant",
          content: [
            { type: "tool-call", toolCallId: "c1", toolName: "bash", input: { cmd: "ls" } },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "c1",
              toolName: "bash",
              output: { type: "text", value: "README.md" },
            },
          ],
        },
        { role: "assistant", content: "Found the README." },
      ],
    };
    const transcriptStore = {
      getTranscriptBySurfaceMessage: (ref: { messageId: string }) =>
        Result.ok(ref.messageId === "2" || ref.messageId === "3" ? snapshot : null),
    } as unknown as TranscriptStore;
    const { port } = control(
      [
        message("1", { userId: "user-1", userName: "Stanley", text: "list files", ts: 10 }),
        message("2", { userId: "bot", text: "Found the", ts: 20 }),
        message("3", { userId: "bot", text: "README.", ts: 21 }),
      ],
      {
        transcriptStore,
        replyChains: { "3": ["1", "2", "3"] },
        router: {
          activeRequest: () => undefined,
          relayAdmission: () => ({ kind: "starts", queued: false }),
        },
      },
    );

    const messages = (
      await port.read(CALLER, `discord:${CHANNEL_ID}:3`, {
        ...READ,
        limit: 10,
        maxCharsPerItem: 4000,
      })
    ).unwrap();
    const activity = (
      await port.read(CALLER, `discord:${CHANNEL_ID}:3`, {
        ...READ,
        view: "activity",
        limit: 10,
        maxCharsPerItem: 4000,
      })
    ).unwrap();

    expect(messages.threadId).toBe(`discord:${CHANNEL_ID}:3`);
    expect(messages.items.map((item) => [item.role, item.text.split("\n").at(-1)])).toEqual([
      ["user", "list files"],
      ["assistant", "Found the README."],
    ]);
    expect(messages.items[0]?.text).toContain('"user_name":"Stanley"');
    expect(messages.items[0]?.id.startsWith("1.")).toBe(true);
    expect(activity.items.map((item) => item.kind)).toEqual(["text", "activity", "text"]);
    expect(activity.items[1]).toMatchObject({ activity: { kind: "tool", state: "complete" } });
    expect(activity.items[1]?.text).toContain("README.md");
  });

  it("reads a message once that joined the request it replied to", async () => {
    const transcriptStore = (joined: string) =>
      ({
        getTranscriptBySurfaceMessage: (ref: { messageId: string }) =>
          Result.ok(
            ref.messageId === "2"
              ? {
                  requestId: "discord:111:1",
                  requestClient: "discord",
                  sessionId: CHANNEL_ID,
                  updatedTs: 40,
                  messages: [
                    { role: "assistant", content: "Working." },
                    { role: "user", content: joined },
                    { role: "assistant", content: "Done." },
                  ],
                }
              : null,
          ),
      }) as unknown as TranscriptStore;
    const readWith = async (joined: string) => {
      const { port } = control(
        [
          message("1", { userId: "user-1", text: "list files", ts: 10 }),
          message("2", { userId: "bot", text: "Done.", ts: 20 }),
          message("3", { userId: "user-1", text: "hidden ones too", ts: 30 }),
        ],
        { transcriptStore: transcriptStore(joined), replyChains: { "3": ["1", "2", "3"] } },
      );
      const read = await port.read(CALLER, `discord:${CHANNEL_ID}:3`, {
        ...READ,
        limit: 10,
        maxCharsPerItem: 4000,
      });
      return read.unwrap().items.map(({ text }) => text);
    };

    const separate = await readWith("something else");
    const input = separate.find((text) => text.endsWith("hidden ones too"))!;
    expect(input).toContain('"message_id":"3"');
    const joined = await readWith(input);
    expect(joined.filter((text) => text === input)).toHaveLength(1);
    expect(joined.at(-1)).toBe("Done.");
  });

  it("rejects queue mode and callers without a native source", async () => {
    const { relay, sent } = fakeRelay();
    const { port } = control([], { relay });

    const queued = await port.send(NATIVE_CALLER, CHANNEL_ID, { text: "later", mode: "queue" });
    const sameSurface = await port.send(CALLER, CHANNEL_ID, { text: "hi", mode: "auto" });

    expect(queued.isErr() && queued.error._tag).toBe("SurfaceInvalidInput");
    expect(sameSurface.isErr() && sameSurface.error._tag).toBe("SurfacePermissionDenied");
    expect(sent).toEqual([]);
  });

  it("lists the native threads that relayed into a channel", () => {
    const { relay } = fakeRelay();
    const { port } = control([], { relay });

    expect(port.relaySources?.(CHANNEL_ID)).toEqual([
      { platform: "native", threadId: "web", userId: "owner" },
    ]);
    expect(port.relaySources?.(OTHER_CHANNEL_ID)).toEqual([]);
  });
});
