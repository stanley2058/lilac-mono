import type { Database } from "bun:sqlite";
import { describe, expect, it, jest, spyOn } from "bun:test";
import type { Logger } from "@stanley2058/simple-module-logger";
import {
  ActivityType,
  ApplicationCommandOptionType,
  Client,
  Collection,
  ComponentType,
  DefaultRestOptions,
  DMChannel,
  GatewayIntentBits,
  HTTPError,
  type Guild,
  type GuildMember,
  MessageType,
  type Message,
  type OmitPartialGroupDMChannel,
  Options,
  SnowflakeUtil,
  type TextChannel,
  type ThreadMember,
} from "discord.js";
import { parseCoreConfigV1ToUniversal, type CoreConfig } from "@stanley2058/lilac-utils";
import { Panic, Result } from "better-result";

import {
  DiscordAdapter,
  DiscordAdapterUnavailable,
  DISCORD_CACHE_LIMITS,
  DISCORD_CACHE_SETTINGS,
  buildDiscordSlashOption,
  classifyDiscordSurfaceError,
  resolveOutputNotificationEnabled,
  type DiscordAdapterOptions,
} from "../src/discord-adapter";
import {
  hasExplicitDiscordUserMentionInContent,
  isExplicitDiscordUserMention,
  isRoutableDiscordUserMessage,
} from "../src/discord-channel-guards";
import {
  resolveDiscordSurfaceEditTargetResult,
  resolveEffectiveSessionModelOverride,
} from "../src/discord-session-model";
import { AnswerMessages } from "@stanley2058/lilac-surface-contracts/answer-messages";
import {
  SurfaceMessageNotFound,
  SurfacePermissionDenied,
  SurfacePlatformMismatch,
  SurfaceRateLimited,
  SurfaceSessionMismatch,
  SurfaceUnavailable,
  SurfaceInvalidInput,
  type SurfaceOperationError,
} from "@stanley2058/lilac-surface-contracts/adapter";
import type { AdapterEvent } from "@stanley2058/lilac-surface-contracts/events";
import type { ContentOpts, SendOpts } from "@stanley2058/lilac-surface-contracts/types";
import { toBusDiscordCommandInvokedData } from "../src/discord-command-projection";
import { DiscordSurfaceStore } from "@stanley2058/lilac-discord-store/discord-surface-store";
import {
  DiscordSearchService,
  DiscordSearchStore,
} from "@stanley2058/lilac-discord-store/discord-search-store";
import { startDiscordSearchIndexer } from "../src/discord-search-indexer";
import { composeRequestMessages } from "../src/request-composition";
import type { CustomCommandManager } from "@stanley2058/lilac-utils/custom-command-manager";
import { buildCancelCustomId } from "../src/discord-cancel";
import { DiscordRequestDeliveryFailed } from "../src/discord-request-router/publish";
import { buildDiscordActionCustomIdResult } from "../src/discord-actions";
import {
  buildDiscordQuestionCustomActionId,
  buildDiscordQuestionModalCustomId,
  buildDiscordQuestionOptionActionId,
} from "../src/discord-question-interactions";
import { DISCORD_QUESTION_ANSWERED_COLOR } from "../src/discord-question-port";

describe("Discord command actor projection", () => {
  it("omits an anonymous actor instead of emitting an incomplete actor", () => {
    const projected = toBusDiscordCommandInvokedData({
      type: "adapter.command.invoked",
      platform: "discord",
      requestId: "discord:channel:command",
      sessionId: "channel",
      commandName: "ask",
      args: [],
      text: "hello",
      ts: 1,
      sessionMode: "mention",
      sessionConfigId: "channel",
      parentChannelId: "parent",
      guildId: "guild",
    });

    expect(Object.hasOwn(projected.raw ?? {}, "authenticatedActor")).toBe(false);
    expect(projected.raw).toMatchObject({
      parentChannelId: "parent",
      guildId: "guild",
    });
  });
});

describe("Discord reply-chain channel boundary", () => {
  it("truncates a thread-parent relation without exposing parent content or raising Panic", async () => {
    const store = new DiscordSurfaceStore(":memory:");
    const adapter = createTestDiscordAdapter();
    Object.assign(adapter, { store });
    store.upsertMessageRelation({
      channelId: "thread",
      messageId: "reply",
      authorId: "user",
      ts: 2,
      isChat: true,
      replyToChannelId: "parent",
      replyToMessageId: "private-parent-content",
      updatedTs: 2,
    });
    store.upsertMessageRelation({
      channelId: "parent",
      messageId: "private-parent-content",
      authorId: "other-user",
      ts: 1,
      isChat: true,
      updatedTs: 1,
    });

    try {
      const planned = await adapter.planReplyChain({
        platform: "discord",
        channelId: "thread",
        messageId: "reply",
      });
      expect(planned).toEqual(
        Result.ok([{ platform: "discord", channelId: "thread", messageId: "reply" }]),
      );
      expect(JSON.stringify(planned)).not.toContain("private-parent-content");
    } finally {
      store.close();
    }
  });
});

function testConfigWithStatusMessage(statusMessage?: string): CoreConfig {
  const discord = {
    botName: "lilac",
    allowedChannelIds: ["c1"],
    ...(statusMessage === undefined ? {} : { statusMessage }),
  };
  const cfg = parseCoreConfigV1ToUniversal({
    surface: {
      discord,
    },
  });
  return { ...cfg, agent: { ...cfg.agent, systemPrompt: "(test)" } };
}

function createTestDiscordAdapter(
  options: Omit<DiscordAdapterOptions, "reportFatalPanic"> = {},
): DiscordAdapter {
  return new DiscordAdapter({ ...options, reportFatalPanic: () => {} });
}

function makeMessage(input: { bot: boolean; system: boolean; type: MessageType }): Message {
  return {
    author: { bot: input.bot },
    system: input.system,
    type: input.type,
  } as unknown as Message;
}

describe("Discord bot output indexing", () => {
  it.each([false, true])("indexes a new bot reply without routing it, embed=%s", async (embed) => {
    const store = new DiscordSurfaceStore(":memory:");
    const searchStore = new DiscordSearchStore(":memory:");
    const adapter = createTestDiscordAdapter();
    const cfg = testConfigWithStatusMessage();
    const state = adapter as unknown as {
      onMessageCreate(message: Message): Promise<void>;
    };
    Object.assign(adapter, {
      cfg,
      store,
      client: { user: { id: "bot" } },
      reloadCoreConfigIfNeeded: async () => {},
    });
    const events: AdapterEvent[] = [];
    await adapter.subscribe((event) => {
      events.push(event);
    });
    const dirties: Array<{ channelId: string; kind: string }> = [];
    const indexed = Promise.withResolvers<void>();
    const indexer = await startDiscordSearchIndexer({
      eventSource: adapter,
      search: new DiscordSearchService({ adapter, store: searchStore }),
      getConfig: async () => cfg,
      materializer: {
        markDirty(input) {
          dirties.push(input);
          indexed.resolve();
        },
      },
    });
    const message = {
      id: "reply",
      channelId: "c1",
      guildId: "g1",
      channel: { name: "general", isThread: () => false, isDMBased: () => false },
      author: { id: "bot", bot: true, username: "lilac" },
      system: false,
      type: MessageType.Reply,
      content: embed ? "" : "Answer",
      embeds: embed ? [{ description: "Answer", fields: [] }] : [],
      attachments: new Collection(),
      mentions: { users: new Collection(), roles: new Collection(), channels: new Collection() },
      reference: { channelId: "c1", messageId: "question", type: 0 },
      createdTimestamp: 1,
    } as unknown as Message;
    try {
      await state.onMessageCreate({ ...message, channelId: "forbidden" } as Message);
      expect(events).toEqual([]);
      await state.onMessageCreate(message);
      expect(events.map((event) => event.type)).toEqual(["adapter.message.updated"]);
      await indexed.promise;
      expect(searchStore.getIndexedMessage({ channelId: "c1", messageId: "reply" })).toMatchObject({
        text: "Answer",
        userId: "bot",
        deleted: false,
      });
      expect(store.getMessageRelation("c1", "reply")).toMatchObject({
        reply_to_message_id: "question",
      });
      expect(dirties).toEqual([{ channelId: "c1", kind: "topology" }]);
    } finally {
      await indexer.stop();
      searchStore.close();
      store.close();
    }
  });
});

describe("Discord thread allowlist", () => {
  it("accepts threads of an allowlisted channel, cached or not", async () => {
    const store = new DiscordSurfaceStore(":memory:");
    const adapter = createTestDiscordAdapter();
    const state = adapter as unknown as {
      onMessageCreate(message: Message): Promise<void>;
      onMessageUpdate(message: Message): Promise<void>;
      onReactionAdd(message: Message, reaction: string): Promise<void>;
    };
    Object.assign(adapter, {
      cfg: testConfigWithStatusMessage(),
      store,
      client: { user: { id: "bot" } },
      reloadCoreConfigIfNeeded: async () => {},
    });
    const events: AdapterEvent[] = [];
    await adapter.subscribe((event) => {
      events.push(event);
    });
    const inThread = (channelId: string, parentId: string) =>
      ({
        id: `m-${channelId}`,
        channelId,
        guildId: "g1",
        channel: { name: "topic", parentId, isThread: () => true, isDMBased: () => false },
        author: { id: "user", bot: false, username: "user" },
        system: false,
        type: MessageType.Default,
        content: "Hello",
        embeds: [],
        attachments: new Collection(),
        mentions: { users: new Collection(), roles: new Collection(), channels: new Collection() },
        reference: null,
        createdTimestamp: 1,
      }) as unknown as Message;
    try {
      await state.onMessageCreate(inThread("t-other", "c2"));
      const inCategory = inThread("channel-in-category", "c1");
      Object.assign(inCategory.channel, { isThread: () => false });
      await state.onMessageCreate(inCategory);
      expect(events).toEqual([]);
      await state.onMessageCreate(inThread("t1", "c1"));
      expect(events).toMatchObject([
        {
          type: "adapter.message.created",
          message: { session: { channelId: "t1", parentChannelId: "c1" } },
        },
      ]);

      // Discord.js has no channel object for a thread it has not cached.
      const uncached = { ...inThread("t1", "c1"), channel: null } as unknown as Message;
      await state.onReactionAdd(uncached, "👍");
      const unknown = { ...inThread("t2", "c1"), channel: null } as unknown as Message;
      await state.onReactionAdd(unknown, "👍");
      expect(events.slice(1)).toMatchObject([
        { type: "adapter.reaction.added", session: { channelId: "t1" } },
      ]);

      const withoutParent = inThread("t1", "c1");
      Object.assign(withoutParent.channel, { parentId: null });
      await state.onMessageUpdate(withoutParent);
      expect(events.at(-1)).toMatchObject({
        type: "adapter.message.updated",
        message: { session: { channelId: "t1", parentChannelId: "c1" } },
      });
      expect(store.getSession("t1")).toMatchObject({ parent_channel_id: "c1", type: "thread" });
    } finally {
      store.close();
    }
  });
});

describe("Discord relay messages", () => {
  function relayAdapter() {
    const store = new DiscordSurfaceStore(":memory:");
    const adapter = createTestDiscordAdapter();
    const sends: unknown[] = [];
    const channel = {
      send: async (options: unknown) => {
        sends.push(options);
        return { id: `relay-${sends.length}` };
      },
    };
    Object.assign(adapter, {
      cfg: testConfigWithStatusMessage(),
      store,
      client: { user: { id: "bot" }, channels: { fetch: async () => channel } },
      reloadCoreConfigIfNeeded: async () => {},
    });
    store.upsertUserName({ userId: "d-owner", displayName: "Stanley", updatedTs: 1 });
    return { adapter, store, sends, channel };
  }

  const origin = {
    nonce: "nonce-1",
    platform: "native" as const,
    threadId: "web",
    userId: "owner",
    discordUserId: "d-owner",
    mode: "steer" as const,
  };

  function botMessage(input: { id: string; nonce?: string; content: string }): Message {
    return {
      id: input.id,
      nonce: input.nonce ?? null,
      channelId: "c1",
      guildId: "g1",
      channel: { name: "general", isThread: () => false, isDMBased: () => false },
      author: { id: "bot", bot: true, username: "lilac" },
      system: false,
      type: MessageType.Default,
      content: input.content,
      embeds: [],
      attachments: new Collection(),
      mentions: { users: new Collection(), roles: new Collection(), channels: new Collection() },
      reference: null,
      createdTimestamp: 1,
    } as unknown as Message;
  }

  it("sends a relay with its nonce and records the posted message", async () => {
    const { adapter, store, sends } = relayAdapter();
    const input = { channelId: "c1", text: "<@bot>\nhi", origin };

    expect((await adapter.sendRelayMessage(input)).unwrap()).toMatchObject({
      messageId: "relay-1",
    });
    expect(sends).toEqual([
      {
        content: "<@bot>\nhi",
        nonce: "nonce-1",
        enforceNonce: true,
        allowedMentions: { parse: [], users: ["bot"], repliedUser: false },
      },
    ]);
    expect(adapter.relaySourcesForChannel("c1")).toEqual([
      { platform: "native", threadId: "web", userId: "owner" },
    ]);
    await adapter.sendRelayMessage({
      ...input,
      origin: { ...origin, nonce: "nonce-2" },
      replyToMessageId: "settled",
    });
    expect(sends.at(-1)).toMatchObject({
      reply: { messageReference: "settled", failIfNotExists: false },
    });
    store.close();
  });

  it("tells the sender to check Discord when the relay response is lost", async () => {
    const { adapter, store, channel } = relayAdapter();
    channel.send = async () => {
      throw Object.assign(new Error("500"), { status: 500 });
    };
    const sent = await adapter.sendRelayMessage({ channelId: "c1", text: "hi", origin });
    expect(sent).toMatchObject({
      status: "error",
      error: {
        _tag: "SurfaceUnavailable",
        message: expect.stringMatching(/may have.*check.*before/i),
      },
    });
    expect(store.getRelayMessageByNonce(origin.nonce)?.message_id).toBeNull();
    store.close();
  });

  it("attributes a relay in history after losing both the send response and gateway nonce", async () => {
    const { adapter, store, channel } = relayAdapter();
    const content = "<@bot>\n-# ↪ Sent from Lilac web for <@d-owner>\nquestion";
    channel.send = async () => {
      throw Object.assign(new Error("500"), { status: 500 });
    };
    const send = (nonce: string) =>
      adapter.sendRelayMessage({ channelId: "c1", text: content, origin: { ...origin, nonce } });
    await send(origin.nonce);
    const sentAt = store.getRelayMessageByNonce(origin.nonce)!.created_ts;
    type HistoryPost = Pick<
      Message,
      "nonce" | "channelId" | "content" | "editedTimestamp" | "createdTimestamp"
    >;
    const read = async (overrides: Partial<HistoryPost> = {}) => {
      const posted = {
        ...botMessage({ id: "relay-1", content }),
        createdTimestamp: sentAt,
        ...overrides,
      };
      Object.assign(adapter, { fetchRequestScopedDiscordMessage: async () => posted });
      return (
        await adapter.readMsg({
          platform: "discord",
          channelId: posted.channelId,
          messageId: posted.id,
        })
      ).unwrap();
    };
    expect(await read()).toMatchObject({ userId: "d-owner", text: "question" });
    expect(store.getRelayMessageByMessageId("c1", "relay-1")).toBeNull();
    expect(adapter.relaySourcesForChannel("c1")).toEqual([]);
    expect((await read({ nonce: "another" }))?.userId).toBe("bot");
    expect((await read({ channelId: "c2" }))?.userId).toBe("bot");
    expect((await read({ content: content + "?" }))?.userId).toBe("bot");
    expect((await read({ editedTimestamp: sentAt + 100 }))?.userId).toBe("bot");
    expect((await read({ createdTimestamp: sentAt - 1 }))?.userId).toBe("bot");
    expect((await read({ createdTimestamp: sentAt + 299_999 }))?.userId).toBe("d-owner");
    expect((await read({ createdTimestamp: sentAt + 300_000 }))?.userId).toBe("d-owner");
    expect((await read({ createdTimestamp: sentAt + 300_001 }))?.userId).toBe("bot");
    await send("nonce-2");
    expect((await read({ createdTimestamp: Date.now() }))?.userId).toBe("bot");
    store.close();
  });

  it("sends no relay that it cannot store, and keeps one that it cannot bind", async () => {
    const { adapter, store, sends } = relayAdapter();
    const { db } = store as unknown as { db: Database };
    const refuse = (write: string) =>
      db.run(
        `CREATE TRIGGER refuse BEFORE ${write} ON discord_relay_messages BEGIN SELECT RAISE(ABORT, 'database is full'); END`,
      );
    const send = () => adapter.sendRelayMessage({ channelId: "c1", text: "hi", origin });

    refuse("INSERT");
    const refused = await send();
    expect(refused.isErr() && refused.error).toMatchObject({
      _tag: "SurfaceUnavailable",
      message: "Relay could not be stored: database is full",
    });
    expect(sends).toEqual([]);

    db.run("DROP TRIGGER refuse");
    refuse("UPDATE");
    expect((await send()).unwrap()).toMatchObject({ messageId: "relay-1" });
    expect(sends).toHaveLength(1);
    store.close();
  });

  it.each([
    ["discord_sessions", "listSessions"],
    ["discord_relay_messages", "readMsg"],
    ["discord_message_relations", "planMergeBlockEndingAt"],
  ] as const)("returns a failure when %s cannot be read in %s", async (table, operation) => {
    const { adapter, store } = relayAdapter();
    const { db } = store as unknown as { db: Database };
    Object.assign(adapter, {
      fetchRequestScopedDiscordMessage: async () => botMessage({ id: "m1", content: "hi" }),
    });
    const ref = { platform: "discord", channelId: "c1", messageId: "m1" } as const;
    const calls = {
      listSessions: () => adapter.listSessions(),
      readMsg: () => adapter.readMsg(ref),
      planMergeBlockEndingAt: () => adapter.planMergeBlockEndingAt(ref),
    };
    const call = () =>
      Result.gen(async function* () {
        return Result.ok(yield* Result.await<unknown, SurfaceOperationError>(calls[operation]()));
      });
    db.run(`ALTER TABLE ${table} RENAME TO unreadable`);
    expect(await call()).toMatchObject({
      status: "error",
      error: { _tag: "SurfaceUnavailable", message: "The Discord store could not be read" },
    });
    db.run(`ALTER TABLE unreadable RENAME TO ${table}`);
    expect((await call()).isOk()).toBe(true);
    store.close();
  });

  it("knows no relay source while the store cannot be read", () => {
    const { adapter, store } = relayAdapter();
    const { db } = store as unknown as { db: Database };
    db.run("DROP TABLE discord_relay_messages");
    expect(adapter.relaySourcesForChannel("c1")).toEqual([]);
    store.close();
  });

  it("counts the characters of a relay that Discord gets", async () => {
    const { adapter, store, sends } = relayAdapter();
    Object.assign(adapter, {
      entityMapper: { rewriteOutgoingText: (text: string) => text.replaceAll("@Al", "<@1234>") },
    });
    const send = (nonce: string, text: string) =>
      adapter.sendRelayMessage({ channelId: "c1", text, origin: { ...origin, nonce } });

    const longer = await send("nonce-1", `@Al ${"x".repeat(1_995)}`);
    expect(longer.isErr() && longer.error).toMatchObject({
      _tag: "SurfaceInvalidInput",
      message: "Discord messages hold 2000 characters; this relay needs 2003",
    });
    expect(sends).toEqual([]);
    expect((await send("nonce-2", "x".repeat(2_000))).isOk()).toBe(true);
    store.close();
  });

  it.each([
    {
      target: "a preview with a Cancel button",
      button: "discord:c1:m1",
      found: { kind: "none" } as const,
      cancelled: "discord:c1:m1",
      reply: "Cancel requested.",
    },
    {
      target: "a message of a batch",
      found: { kind: "request", requestId: "batch" } as const,
      cancelled: "batch",
      reply: "Cancel requested.",
    },
    {
      target: "a message that still waits",
      found: { kind: "withdrawn" } as const,
      reply: "Cancel requested.",
    },
    {
      target: "a message without a request",
      found: { kind: "none" } as const,
      reply: "Nothing to cancel here.",
    },
    {
      target: "a message while the database fails",
      found: undefined,
      reply: "Could not cancel. Please try again.",
    },
  ])("cancels with the menu at $target", async ({ button, found, cancelled, reply }) => {
    const store = new DiscordSurfaceStore(":memory:");
    const adapter = createTestDiscordAdapter({
      cancelMessage: () =>
        found
          ? Result.ok(found)
          : Result.err(new DiscordRequestDeliveryFailed({ message: "disk full" })),
    });
    Object.assign(adapter, { cfg: testConfigWithStatusMessage(), store });
    const events: AdapterEvent[] = [];
    await adapter.subscribe((event) => {
      events.push(event);
    });
    const replies: unknown[] = [];
    const onMessageContextMenuCommand = Reflect.get(adapter, "onMessageContextMenuCommand") as (
      interaction: unknown,
    ) => Promise<void>;

    await onMessageContextMenuCommand.call(adapter, {
      commandName: "Cancel Request",
      channelId: "c1",
      guildId: "g1",
      channel: { isDMBased: () => false },
      targetMessage: {
        id: "target",
        components: button
          ? [
              {
                type: ComponentType.ActionRow,
                components: [
                  { customId: buildCancelCustomId({ sessionId: "c1", requestId: button }) },
                ],
              },
            ]
          : [],
      },
      user: { id: "u1" },
      reply: async (options: unknown) => {
        replies.push(options);
      },
    });

    expect(replies).toMatchObject([{ content: reply }]);
    expect(events.map((event) => "requestId" in event && event.requestId)).toEqual(
      cancelled ? [cancelled] : [],
    );
    store.close();
  });

  it("cancels a running request with the Cancel button's event", async () => {
    const { adapter, store } = relayAdapter();
    const events: AdapterEvent[] = [];
    await adapter.subscribe((event) => {
      events.push(event);
    });

    await adapter.cancelRequest({ channelId: "c1", requestId: "r1", discordUserId: "d-owner" });

    expect(events).toEqual([
      {
        type: "adapter.request.cancel",
        platform: "discord",
        ts: expect.any(Number),
        requestId: "r1",
        sessionId: "c1",
        cancelScope: "active_only",
        source: "orchestrate",
        userId: "d-owner",
      },
    ]);
    store.close();
  });

  it("treats a reply to a relay as a reply to its linked user, not the bot", async () => {
    const { adapter, store } = relayAdapter();
    store.insertRelayMessage({
      nonce: "nonce-1",
      channelId: "c1",
      sourcePlatform: "native",
      sourceThreadId: "web",
      sourceUserId: "owner",
      discordUserId: "d-owner",
      mode: "auto",
      createdTs: 1,
    });
    store.bindRelayMessage({ nonce: "nonce-1", channelId: "c1", messageId: "relay-1", ts: 2 });
    const botAuthored = { author: { id: "bot" } };
    const reply = (messageId: string) =>
      ({
        channelId: "c1",
        reference: { channelId: "c1", messageId, type: 0 },
        channel: {
          messages: { cache: new Map([[messageId, botAuthored]]), fetch: async () => botAuthored },
        },
      }) as unknown as Message;
    const state = adapter as unknown as {
      isReplyToBot(message: Message, botUserId: string): Promise<boolean>;
    };

    expect(await state.isReplyToBot(reply("relay-1"), "bot")).toBe(false);
    expect(await state.isReplyToBot(reply("output-1"), "bot")).toBe(true);
    store.close();
  });

  it("routes a relay that arrives before its send returned, as the linked user", async () => {
    const { adapter, store } = relayAdapter();
    store.insertRelayMessage({
      nonce: "nonce-1",
      channelId: "c1",
      sourcePlatform: "native",
      sourceThreadId: "web",
      sourceUserId: "owner",
      discordUserId: "d-owner",
      mode: "steer",
      createdTs: 1,
    });
    const events: AdapterEvent[] = [];
    await adapter.subscribe((event) => {
      events.push(event);
    });
    const state = adapter as unknown as { onMessageCreate(message: Message): Promise<void> };

    await state.onMessageCreate(
      botMessage({ id: "relay-1", nonce: "nonce-1", content: "<@bot>\nuse the retry path" }),
    );
    await state.onMessageCreate(botMessage({ id: "plain", content: "<@bot> forged relay" }));

    expect(events.map((event) => event.type)).toEqual([
      "adapter.message.created",
      "adapter.message.updated",
    ]);
    const created = events[0];
    if (created?.type !== "adapter.message.created") throw new Error("expected a created event");
    expect(created.message).toMatchObject({
      userId: "d-owner",
      userName: "Stanley",
      raw: {
        discord: {
          mentionsBot: true,
          relay: { ...origin, botUserId: "bot", botName: "lilac" },
        },
      },
    });
    expect(store.getRelayMessageByMessageId("c1", "relay-1")).toMatchObject({ nonce: "nonce-1" });
    expect(store.getMessageRelation("c1", "relay-1")).toMatchObject({ author_id: "d-owner" });
    const forged = events[1];
    if (forged?.type !== "adapter.message.updated") throw new Error("expected an updated event");
    expect(forged.message.userId).toBe("bot");
    store.close();
  });
});

const EMPTY_DISCORD_CONTENT_CASES: ContentOpts[] = [
  {},
  { text: "" },
  { text: "   " },
  { attachments: [] },
  { actions: [] },
];

const VALID_DISCORD_CONTENT_CASES: ContentOpts[] = [
  { text: "hello" },
  {
    attachments: [
      { kind: "file", filename: "a.txt", mimeType: "text/plain", bytes: new Uint8Array() },
    ],
  },
  { actions: [{ actionId: "continue", label: "Continue", style: "primary" }] },
];

describe("classifyDiscordSurfaceError", () => {
  it.each([
    [{ code: 10_003 }, SurfaceMessageNotFound],
    [{ code: 10_008 }, SurfaceMessageNotFound],
    [{ code: 50_013 }, SurfacePermissionDenied],
    [{ status: 403 }, SurfacePermissionDenied],
    [{ code: 20_028, retry_after: 1.25 }, SurfaceRateLimited],
    [{ status: 400 }, SurfaceInvalidInput],
    [{ status: 503 }, SurfaceUnavailable],
  ] as const)("classifies recognized Discord failures", (cause, ErrorType) => {
    const classified = classifyDiscordSurfaceError("send-message", cause);
    expect(classified).toBeInstanceOf(ErrorType);
    expect(classified).toMatchObject({ platform: "discord", operation: "send-message" });
  });

  it("keeps the Discord error message", () => {
    const cause = Object.assign(new Error("Invalid Form Body\nembeds[0].description"), {
      code: 50_035,
      status: 400,
    });
    expect(classifyDiscordSurfaceError("send-message", cause)).toMatchObject({
      _tag: "SurfaceInvalidInput",
      message: "Invalid Form Body\nembeds[0].description",
    });
    expect(classifyDiscordSurfaceError("send-message", { status: 503 })).toMatchObject({
      message: "Discord operation failed",
    });
  });

  it.each([
    ["a refused connection", Object.assign(new TypeError("refused"), { code: "ECONNREFUSED" })],
    ["an unresolved host", Object.assign(new TypeError("no host"), { code: "ENOTFOUND" })],
    ["a reset connection", Object.assign(new TypeError("reset"), { code: "ECONNRESET" })],
    ["a request without an answer", new DOMException("The operation was aborted.", "AbortError")],
    ["a timeout", new DOMException("The operation timed out.", "TimeoutError")],
  ])("classifies %s as unavailable", (_name, cause) => {
    expect(classifyDiscordSurfaceError("push-output", cause)).toMatchObject({
      _tag: "SurfaceUnavailable",
      platform: "discord",
      operation: "push-output",
      message: cause.message,
    });
  });

  it("classifies adapter availability and leaves unknown defects unclassified", () => {
    expect(
      classifyDiscordSurfaceError(
        "list-sessions",
        new DiscordAdapterUnavailable({ message: "disconnected" }),
      ),
    ).toBeInstanceOf(SurfaceUnavailable);
    expect(classifyDiscordSurfaceError("send-message", new Error("unknown"))).toBeNull();
  });

  it("classifies a plain Discord rejection before defect propagation", async () => {
    const adapter = createTestDiscordAdapter();
    const state = adapter as unknown as {
      cfg: CoreConfig | null;
      client: { channels: { fetch(channelId: string): Promise<unknown> } } | null;
    };
    state.cfg = testConfigWithStatusMessage();
    state.client = {
      channels: {
        fetch: async () => {
          throw { code: 10_003 };
        },
      },
    };

    const listed = await adapter.listMsg({ platform: "discord", channelId: "missing" });

    expect(listed.status).toBe("error");
    if (listed.status === "ok") throw new Error("expected missing channel failure");
    expect(listed.error).toBeInstanceOf(SurfaceMessageNotFound);
  });
});

describe("DiscordAdapter nested refs", () => {
  it("threads enabled math options into output streams and omits disabled options", async () => {
    const base = testConfigWithStatusMessage();
    const enabledConfig: CoreConfig = {
      ...base,
      surface: {
        ...base.surface,
        discord: {
          ...base.surface.discord,
          markdownMathRender: {
            enabled: true,
            maxWidth: 37,
            fallbackMode: "passthrough",
          },
        },
      },
    };

    for (const [config, expected] of [
      [enabledConfig, { maxWidth: 37, fallbackMode: "passthrough" }],
      [base, undefined],
    ] as const) {
      const adapter = createTestDiscordAdapter({ config });
      Object.assign(adapter, {
        client: { channels: { fetch: async () => null } },
        cfg: config,
      });

      const result = await adapter.startOutput({ platform: "discord", channelId: "c1" });
      expect(result.status).toBe("ok");
      if (result.status === "error") throw result.error;
      const deps = Reflect.get(result.value as object, "deps") as {
        markdownMathRender?: unknown;
      };
      expect(deps.markdownMathRender).toEqual(expected);
    }
  });

  it.each([
    [
      { platform: "github", channelId: "c1", messageId: "m1" } as const,
      SurfacePlatformMismatch,
      "replyTo",
    ],
    [
      { platform: "discord", channelId: "c2", messageId: "m1" } as const,
      SurfaceSessionMismatch,
      "replyTo",
    ],
  ] as const)(
    "rejects invalid reply targets before connecting",
    async (replyTo, ErrorType, refRole) => {
      const result = await createTestDiscordAdapter().startOutput(
        { platform: "discord", channelId: "c1" },
        { replyTo },
      );

      expect(result.status).toBe("error");
      if (result.status === "ok") throw new Error("expected nested-ref failure");
      expect(result.error).toBeInstanceOf(ErrorType);
      expect(result.error).toMatchObject({ operation: "start-output", refRole });
    },
  );
});

describe("DiscordAdapter typing", () => {
  it("returns before the initial typing request settles", async () => {
    const config = testConfigWithStatusMessage();
    const typingStarted = Promise.withResolvers<void>();
    const typingRelease = Promise.withResolvers<void>();
    const typingConfirmed = Promise.withResolvers<void>();
    let confirmed = false;
    const adapter = createTestDiscordAdapter({ config });
    Object.assign(adapter, {
      client: {
        channels: {
          fetch: async () => ({
            sendTyping: () => {
              typingStarted.resolve();
              return typingRelease.promise;
            },
          }),
        },
      },
      cfg: config,
    });

    const started = await adapter.startTyping(
      { platform: "discord", channelId: "c1" },
      {
        onStarted: () => {
          confirmed = true;
          typingConfirmed.resolve();
        },
      },
    );
    expect(started.status).toBe("ok");
    if (started.status === "error") throw started.error;
    await typingStarted.promise;
    expect(confirmed).toBe(false);

    expect(await started.value.stop()).toEqual(Result.ok(undefined));
    typingRelease.resolve();
    await typingConfirmed.promise;
    expect(confirmed).toBe(true);
  });
});

describe("DiscordAdapter custom command acknowledgement", () => {
  it("emits the command while the visual preview is still pending", async () => {
    const config = testConfigWithStatusMessage();
    const previewRelease = Promise.withResolvers<void>();
    const commandEmitted = Promise.withResolvers<void>();
    const sequence: string[] = [];
    const customCommands = {
      get: () => ({ def: { name: "test", args: [] } }),
      parseSlash: () =>
        Result.ok({
          command: { def: { name: "test", args: [] } },
          args: [],
          prompt: null,
          text: "/lilac:test",
          source: "discord-slash",
        }),
      formatPreview: () => "/lilac:test",
    } as unknown as CustomCommandManager;
    const adapter = createTestDiscordAdapter({ config, customCommands });
    Object.assign(adapter, {
      client: {},
      cfg: config,
      self: { platform: "discord", userId: "bot", userName: "lilac" },
    });
    await adapter.subscribe((event) => {
      if (event.type !== "adapter.command.invoked") return;
      sequence.push("command");
      commandEmitted.resolve();
    });
    const interaction = {
      commandName: "lilac",
      channelId: "c1",
      guildId: null,
      channel: null,
      member: null,
      id: "interaction-1",
      user: { id: "user-1", username: "user", globalName: null },
      options: {
        getSubcommand: () => "test",
        getString: () => null,
      },
      reply: () => {
        sequence.push("preview");
        return previewRelease.promise;
      },
    };
    const onChatInputCommand = Reflect.get(adapter, "onChatInputCommand") as (
      interaction: unknown,
    ) => Promise<void>;

    await onChatInputCommand.call(adapter, interaction);
    await commandEmitted.promise;
    expect(sequence).toEqual(["preview", "command"]);

    previewRelease.resolve();
    await previewRelease.promise;
  });
});

describe("DiscordAdapter context command", () => {
  it("renders a resting context report as an ephemeral interaction reply", async () => {
    const config = testConfigWithStatusMessage();
    const requests: unknown[] = [];
    const adapter = createTestDiscordAdapter({
      config,
      contextReport: async (request) => {
        requests.push(request);
        return Result.ok({ text: "**Resting context**", accentColor: 0x5865f2 });
      },
    });
    Object.assign(adapter, {
      client: {},
      cfg: config,
      self: { platform: "discord", userId: "bot", userName: "lilac" },
    });
    const replies: unknown[] = [];
    const interaction = {
      commandName: "context",
      channelId: "c1",
      guildId: null,
      channel: null,
      deferReply: async () => undefined,
      editReply: async (reply: unknown) => {
        replies.push(reply);
      },
    };
    const onChatInputCommand = Reflect.get(adapter, "onChatInputCommand") as (
      interaction: unknown,
    ) => Promise<void>;

    await onChatInputCommand.call(adapter, interaction);

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      source: "rest",
      sessionId: "c1",
      messages: [],
    });
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      embeds: [{ data: { color: 0x5865f2, description: "**Resting context**" } }],
    });
  });

  it.each([
    ["no channel", null],
    ["a thread without its parent", { parentId: null, isThread: () => true }],
  ])("uses the stored parent when Discord gives %s", async (_label, channel) => {
    const config = testConfigWithStatusMessage();
    const requests: unknown[] = [];
    const store = new DiscordSurfaceStore(":memory:");
    const adapter = createTestDiscordAdapter({
      config,
      contextReport: async (request) => {
        requests.push(request);
        return Result.ok({ text: "**Resting context**", accentColor: 0x5865f2 });
      },
    });
    Object.assign(adapter, {
      client: {},
      cfg: config,
      store,
      self: { platform: "discord", userId: "bot", userName: "lilac" },
    });
    store.upsertSession({ channelId: "t1", parentChannelId: "c1", type: "thread", updatedTs: 1 });
    const onChatInputCommand = Reflect.get(adapter, "onChatInputCommand") as (
      interaction: unknown,
    ) => Promise<void>;
    try {
      await onChatInputCommand.call(adapter, {
        commandName: "context",
        channelId: "t1",
        guildId: "g1",
        channel,
        deferReply: async () => undefined,
        editReply: async () => undefined,
      });
      expect(requests).toMatchObject([{ sessionId: "t1", parentChannelId: "c1" }]);
    } finally {
      store.close();
    }
  });
});

describe("DiscordAdapter.sendMsg content validation", () => {
  it("prepares sends without invoking the Discord provider", async () => {
    let providerCalls = 0;
    const adapter = createTestDiscordAdapter();
    (adapter as unknown as { client: unknown }).client = {
      channels: {
        fetch: async () => {
          providerCalls += 1;
          return null;
        },
      },
    };

    expect(
      await adapter.prepareSendMsg(
        { platform: "discord", channelId: "c1" },
        { text: "prepared", attachmentCount: 1, actionCount: 0 },
      ),
    ).toEqual(Result.ok(undefined));
    expect(providerCalls).toBe(0);
  });

  it.each(EMPTY_DISCORD_CONTENT_CASES)("rejects a truly empty payload %#", async (content) => {
    const result = await createTestDiscordAdapter().sendMsg(
      { platform: "discord", channelId: "c1" },
      content,
    );

    expect(result.status).toBe("error");
    if (result.status === "ok") throw new Error("expected empty payload failure");
    expect(result.error).toBeInstanceOf(SurfaceInvalidInput);
    expect(result.error).toMatchObject({ operation: "send-message", field: "content" });
  });

  it.each(VALID_DISCORD_CONTENT_CASES)(
    "accepts non-empty payload shape %# before provider availability",
    async (content) => {
      const result = await createTestDiscordAdapter().sendMsg(
        { platform: "discord", channelId: "c1" },
        content,
      );

      expect(result.status).toBe("error");
      if (result.status === "ok") throw new Error("expected disconnected adapter failure");
      expect(result.error).toBeInstanceOf(SurfaceUnavailable);
    },
  );
  it("rejects embed accent colors outside Discord's RGB range", async () => {
    const result = await createTestDiscordAdapter().sendMsg(
      { platform: "discord", channelId: "c1" },
      { text: "question", accentColor: 0x1000000, actions: [] },
    );

    expect(result.status).toBe("error");
    if (result.status === "ok") throw new Error("expected accent color failure");
    expect(result.error).toBeInstanceOf(SurfaceInvalidInput);
    expect(result.error).toMatchObject({
      operation: "send-message",
      field: "content.accentColor",
    });
  });

  it("rejects action-card text past the embed description limit", async () => {
    const sends: unknown[] = [];
    const adapter = createTestDiscordAdapter();
    (adapter as unknown as { client: unknown }).client = {
      channels: {
        fetch: async () => ({
          send: async (payload: unknown) => {
            sends.push(payload);
            return { id: "sent-1" };
          },
        }),
      },
    };

    const result = await adapter.sendMsg(
      { platform: "discord", channelId: "c1" },
      {
        text: "x".repeat(4097),
        actions: [{ actionId: "choose", label: "1", style: "primary" as const }],
      },
    );

    expect(result.status).toBe("error");
    if (result.status === "ok") throw new Error("expected oversized embed failure");
    expect(result.error).toBeInstanceOf(SurfaceInvalidInput);
    expect(result.error).toMatchObject({ operation: "send-message", field: "content.text" });
    expect(sends).toEqual([]);
  });

  it("sends a card with the same nonce for the same key", async () => {
    const sends: unknown[] = [];
    const adapter = createTestDiscordAdapter();
    (adapter as unknown as { client: unknown }).client = {
      channels: {
        fetch: async () => ({
          send: async (payload: unknown) => {
            sends.push(payload);
            return { id: "sent-1" };
          },
        }),
      },
    };
    const send = (cardKey?: string) =>
      adapter.sendMsg(
        { platform: "discord", channelId: "c1" },
        { text: "Choose", actions: [{ actionId: "choose", label: "1", style: "primary" }] },
        cardKey === undefined ? undefined : { cardKey },
      );
    for (const key of ["card-1", "card-1", "card-2", undefined])
      expect((await send(key)).isOk()).toBe(true);

    const [first, again, other, unnamed] = sends as Array<Record<string, unknown>>;
    expect(first).toMatchObject({ enforceNonce: true, nonce: expect.any(String) });
    expect(String(first?.nonce).length).toBeLessThanOrEqual(25);
    expect(again?.nonce).toBe(first?.nonce);
    expect(other?.nonce).not.toBe(first?.nonce);
    expect(unnamed).not.toHaveProperty("nonce");
  });

  it("sends a plain text with its key as the nonce, which the output repeats", async () => {
    const sends: unknown[] = [];
    const adapter = createTestDiscordAdapter();
    (adapter as unknown as { client: unknown }).client = {
      channels: {
        fetch: async () => ({
          send: async (payload: unknown) => {
            sends.push(payload);
            return { id: "sent-1" };
          },
        }),
      },
    };
    const { key } = new AnswerMessages().claim("failure");
    const sent = await adapter.sendMsg(
      { platform: "discord", channelId: "c1" },
      { text: "It failed.", style: "plain" },
      { cardKey: key },
    );

    expect(sent.isOk()).toBe(true);
    expect(sends).toEqual([
      expect.objectContaining({ content: "It failed.", nonce: key, enforceNonce: true }),
    ]);
    expect(sends[0]).not.toHaveProperty("embeds");
  });

  it.each([
    { configured: undefined, silent: undefined, pings: true },
    { configured: false, silent: undefined, pings: false },
    { configured: undefined, silent: true, pings: false },
  ])(
    "pings as often for a plain reply with a key as for one without, configured=$configured silent=$silent",
    async ({ configured, silent, pings }) => {
      const sends: Array<{ allowedMentions?: unknown }> = [];
      const adapter = createTestDiscordAdapter();
      const cfg = testConfigWithStatusMessage();
      cfg.surface.discord.outputNotification = configured;
      const channel = {
        isTextBased: () => true,
        send: async (payload: { allowedMentions?: unknown }) => {
          sends.push(payload);
          return { id: "sent-1", channelId: "c1", attachments: new Collection() };
        },
      };
      Object.assign(adapter, {
        cfg,
        reloadCoreConfigIfNeeded: async () => undefined,
        client: { channels: { fetch: async () => channel } },
      });
      const replyTo = { platform: "discord", channelId: "c1", messageId: "m1" } as const;
      for (const cardKey of ["key", undefined]) {
        const sent = await adapter.sendMsg(
          { platform: "discord", channelId: "c1" },
          { text: "Send it again.", style: "plain" },
          { replyTo, silent, cardKey },
        );
        expect(sent.isOk()).toBe(true);
      }

      const expected = { parse: pings ? ["users"] : [], repliedUser: pings };
      expect(sends.map(({ allowedMentions }) => allowedMentions)).toEqual([expected, expected]);
    },
  );

  describe("the requests of discord.js for a card", () => {
    const START = Date.UTC(2026, 0, 1);

    /** Each request stays without an answer until discord.js gives it up, `waitMs` after it has sent it. */
    async function sendUnanswered(opts: SendOpts, waitMs: number) {
      let now = START;
      using _now = spyOn(Date, "now").mockImplementation(() => now);
      using requests = spyOn(DefaultRestOptions, "makeRequest").mockImplementation(async () => {
        now += waitMs;
        throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
      });
      const cfg = testConfigWithStatusMessage();
      const adapter = createTestDiscordAdapter({ config: cfg });
      const internals = adapter as unknown as {
        cfg: CoreConfig;
        client: unknown;
        createGatewayClient(cfg: CoreConfig, signal: AbortSignal): Client;
      };
      const client = internals.createGatewayClient(cfg, new AbortController().signal);
      client.rest.setToken("token");
      const send = (body: unknown) => client.rest.post("/channels/1/messages", { body });
      internals.cfg = cfg;
      internals.client = { channels: { fetch: async () => ({ send }) } };
      const sent = await adapter.sendMsg(
        { platform: "discord", channelId: "1" },
        { text: "Card" },
        opts,
      );
      await client.destroy();
      return {
        requests: requests.mock.calls.length,
        failure: sent.match({ ok: () => null, err: ({ _tag }) => _tag }),
      };
    }

    it.each([
      { title: "all while Discord knows its key", opts: {}, waitMs: 15_000, requests: 4 },
      { title: "none after Discord can have forgotten it", opts: {}, waitMs: 200_000, requests: 2 },
      {
        title: "none when an earlier start has sent it too long ago",
        opts: { cardKeySince: START - 300_001 },
        waitMs: 15_000,
        requests: 0,
      },
    ])("go out $title", async ({ opts, waitMs, requests }) => {
      expect(await sendUnanswered({ cardKey: "card", ...opts }, waitMs)).toEqual({
        requests,
        failure: "SurfaceUnavailable",
      });
    });
  });

  it.each([
    ["skipped reply", "DELETE"],
    ["failure notice", "POST"],
    ["plain message", "POST"],
    ["action card", "POST"],
    ["create", "POST"],
    ["edit", "PATCH"],
    ["remove preview", "DELETE"],
  ] as const)("blocks a late discord.js retry of a relay %s", async (operation, method) => {
    let open = true;
    const dispatched: string[] = [];
    using _requests = spyOn(DefaultRestOptions, "makeRequest").mockImplementation(
      async (_url, init) => {
        dispatched.push(String(init.method));
        open = false;
        throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
      },
    );
    const base = testConfigWithStatusMessage();
    const cfg: CoreConfig = {
      ...base,
      surface: {
        ...base.surface,
        discord: {
          ...base.surface.discord,
          outputMode: "preview",
          outputPreviewModeFinalStyle: "plain",
        },
      },
    };
    const adapter = createTestDiscordAdapter({ config: cfg });
    const internals = adapter as unknown as {
      cfg: CoreConfig;
      client: unknown;
      createGatewayClient(cfg: CoreConfig, signal: AbortSignal): Client;
    };
    const client = internals.createGatewayClient(cfg, new AbortController().signal);
    client.rest.setToken("token");
    const ref = { platform: "discord", channelId: "1", messageId: "2" } as const;
    const path = "/channels/1/messages/2";
    const mayStillWrite = () => open;
    const remove = () => client.rest.delete(path);
    internals.cfg = cfg;
    internals.client = {
      channels: {
        fetch: async () => ({
          send: (body: unknown) => client.rest.post("/channels/1/messages", { body }),
          messages: {
            delete: remove,
            fetch: async ({ message }: { message: string }) => ({
              id: message,
              channelId: ref.channelId,
              content: operation === "edit" ? "Draft" : "Done.",
              attachments: new Collection(),
              edit: (body: unknown) => client.rest.patch(path, { body }),
              delete: remove,
            }),
          },
        }),
      },
    };

    const publish = async () => {
      if (operation === "skipped reply") return adapter.deleteMsg(ref, mayStillWrite);
      if (operation === "plain message")
        return adapter.sendMsg(ref, { text: "Notice", style: "plain" }, { mayStillWrite });
      if (operation === "action card")
        return adapter.sendMsg(
          ref,
          { text: "Choose", actions: [{ actionId: "choose", label: "1", style: "primary" }] },
          { mayStillWrite },
        );
      if (operation === "failure notice")
        return adapter.sendMsg(
          ref,
          { text: "Failed.", style: "plain" },
          { cardKey: "notice", mayStillWrite },
        );
      const messages = new AnswerMessages();
      if (operation !== "create") messages.adopt("final:0", ref);
      if (operation === "remove preview") messages.adopt("preview:0:0", { ...ref, messageId: "3" });
      const output = (
        await adapter.startOutput(ref, { messages, mayStillWrite, withoutPreview: true })
      ).unwrap();
      (await output.push({ type: "text.set", text: "Done." })).unwrap();
      return output.finish();
    };
    await publish();
    await client.destroy();
    expect(dispatched).toEqual([method]);
  });

  describe("a card that it has posted", () => {
    const postedAfter = Date.UTC(2026, 0, 1);
    const card = (name: string, afterMs: number, { authorId = "bot", hasButtons = true } = {}) => ({
      id: SnowflakeUtil.generate({ timestamp: postedAfter + afterMs, increment: 0n }).toString(),
      author: { id: authorId },
      embeds: [{ description: name }],
      components: hasButtons
        ? [{ type: ComponentType.ActionRow, components: [{ customId: `lilac_action:v1:${name}` }] }]
        : [],
    });
    /** The ID of the message that is found among these, which are in the order of their dates. */
    const find = async (
      name: string,
      messages: readonly ReturnType<typeof card>[],
      { needsDate = false, requestId }: { needsDate?: boolean; requestId?: string } = {},
    ) => {
      const adapter = createTestDiscordAdapter();
      (adapter as unknown as { client: unknown }).client = {
        user: { id: "bot" },
        channels: {
          fetch: async () => ({
            messages: {
              fetch: async ({ after, limit }: { after?: string; limit: number }) => {
                const page = after
                  ? messages.filter(({ id }) => BigInt(id) > BigInt(after)).slice(0, limit)
                  : messages.slice(-limit);
                return new Collection(page.map((message) => [message.id, message]));
              },
            },
          }),
        },
      };
      const found = await adapter.findCard(
        { platform: "discord", channelId: "c1" },
        {
          postedAfter,
          ...(requestId === undefined ? {} : { requestId }),
          isCard: ({ text, actionIds, isDated }) =>
            text === name && actionIds.every((id) => id === name) && (isDated || !needsDate),
        },
      );
      return found.unwrap()?.messageId;
    };

    it("is found by its buttons, among later messages", async () => {
      const wanted = card("wanted", 2_000);
      const messages = [
        card("old", -120_000),
        card("of-a-user", 1_000, { authorId: "user" }),
        wanted,
        ...Array.from({ length: 120 }, (_, index) => card("later", 10_000 + index * 1_000)),
      ];

      expect(await find("wanted", messages)).toBe(wanted.id);
      expect(await find("later", messages)).toBeDefined();
      expect(await find("old", messages)).toBeUndefined();
      expect(await find("of-a-user", messages)).toBeUndefined();
    });

    it("is found by its text when it is plain", async () => {
      const plain = { ...card("", 1_000, { hasButtons: false }), embeds: [], content: "wanted" };
      expect(await find("wanted", [plain])).toBe(plain.id);
    });

    it("is found by its buttons also when the clock of Core was far ahead", async () => {
      const wanted = card("wanted", -60 * 60_000);
      expect(await find("wanted", [wanted])).toBe(wanted.id);
    });

    it("is found behind the message that has asked for it when the channel has gone on since", async () => {
      const asked = card("asked", -61 * 60_000, { authorId: "user" });
      const wanted = card("wanted", -60 * 60_000);
      const later = Array.from({ length: 120 }, (_, index) => card("later", -50 * 60_000 + index));
      const messages = [asked, wanted, ...later];
      expect(await find("wanted", messages)).toBeUndefined();
      const requestId = `discord:c1:${asked.id}`;
      expect(await find("wanted", messages, { requestId })).toBe(wanted.id);
    });

    it("is said to have another date when it is more than a minute older than its record", async () => {
      const early = card("wanted", -60_000, { hasButtons: false });
      const old = card("wanted", -120_000, { hasButtons: false });
      expect(await find("wanted", [old, early], { needsDate: true })).toBe(early.id);
      expect(await find("wanted", [old], { needsDate: true })).toBeUndefined();
      expect(await find("wanted", [old])).toBe(old.id);
    });
  });

  it("notifies action-card replies only when explicitly requested", async () => {
    const sends: unknown[] = [];
    const adapter = createTestDiscordAdapter();
    (adapter as unknown as { client: unknown }).client = {
      channels: {
        fetch: async () => ({
          send: async (payload: unknown) => {
            sends.push(payload);
            return { id: `sent-${sends.length}` };
          },
        }),
      },
    };
    const sessionRef = { platform: "discord", channelId: "c1" } as const;
    const replyTo = { platform: "discord", channelId: "c1", messageId: "turn-1" } as const;
    const content = {
      text: "Choose",
      actions: [{ actionId: "choose", label: "1", style: "primary" as const }],
    };

    expect((await adapter.sendMsg(sessionRef, content, { replyTo })).status).toBe("ok");
    expect(
      (await adapter.sendMsg(sessionRef, content, { replyTo, notifyReply: true })).status,
    ).toBe("ok");
    expect(
      (
        await adapter.sendMsg(sessionRef, content, {
          replyTo,
          notifyReply: true,
          silent: true,
        })
      ).status,
    ).toBe("ok");

    expect(sends).toEqual([
      expect.objectContaining({
        reply: { messageReference: "turn-1" },
        allowedMentions: { parse: [], repliedUser: false },
      }),
      expect.objectContaining({
        reply: { messageReference: "turn-1" },
        allowedMentions: { parse: [], repliedUser: true },
      }),
      expect.objectContaining({
        reply: { messageReference: "turn-1" },
        allowedMentions: { parse: [], repliedUser: false },
      }),
    ]);
  });
});

describe("Discord question interactions", () => {
  function questionAdapter(): DiscordAdapter {
    const config = testConfigWithStatusMessage();
    return Object.assign(createTestDiscordAdapter({ config }), { cfg: config });
  }

  it("renders an accepted option summary through the interaction response", async () => {
    const adapter = questionAdapter();
    const actionId = buildDiscordActionCustomIdResult(
      buildDiscordQuestionOptionActionId("question-token", 2),
    );
    expect(actionId.status).toBe("ok");
    if (actionId.status === "error") return;
    const sequence: string[] = [];
    const updatePayloads: {
      readonly embeds: readonly {
        toJSON(): { readonly description?: string; readonly color?: number };
      }[];
      readonly components: readonly unknown[];
    }[] = [];
    let replyCount = 0;
    let followUpCount = 0;
    await adapter.subscribeQuestionAnswers(
      async (answer, updateInteraction) => {
        sequence.push("handle");
        expect(answer).toMatchObject({
          channelId: "c1",
          messageRef: {
            channelId: "c1",
            messageId: "message-1",
          },
          principal: { userId: "user-1" },
          token: "question-token",
          answer: { kind: "option", optionIndex: 2 },
        });
        const updated = await updateInteraction({
          state: "answered",
          summary: {
            answers: [
              {
                header: "Environment",
                answer: { kind: "option", label: "Production" },
              },
            ],
          },
        });
        expect(updated.status).toBe("ok");
        return Result.ok("accepted");
      },
      async () => Result.ok("accepted"),
    );
    const interaction = {
      deferred: false,
      replied: false,
      customId: actionId.value,
      channelId: "c1",
      message: { id: "message-1" },
      user: { id: "user-1" },
      isChatInputCommand: () => false,
      isAutocomplete: () => false,
      isMessageContextMenuCommand: () => false,
      isModalSubmit: () => false,
      isButton: () => true,
      update: async (payload: (typeof updatePayloads)[number]) => {
        sequence.push("update");
        updatePayloads.push(payload);
        interaction.replied = true;
      },
      reply: async () => {
        replyCount += 1;
      },
      followUp: async () => {
        followUpCount += 1;
      },
    };
    const onInteractionCreate = Reflect.get(adapter, "onInteractionCreate") as (
      interaction: unknown,
    ) => Promise<void>;

    await onInteractionCreate.call(adapter, interaction);

    expect(sequence).toEqual(["handle", "update"]);
    expect(updatePayloads[0]?.embeds[0]?.toJSON()).toMatchObject({
      description: "**Answers**\n\n1. **Environment:** Production",
      color: DISCORD_QUESTION_ANSWERED_COLOR,
    });
    expect(updatePayloads[0]?.components).toEqual([]);
    expect(replyCount).toBe(0);
    expect(followUpCount).toBe(0);
  });

  it("records custom-input activity before opening the modal", async () => {
    const adapter = questionAdapter();
    const actionId = buildDiscordActionCustomIdResult(
      buildDiscordQuestionCustomActionId("custom-token"),
    );
    expect(actionId.status).toBe("ok");
    if (actionId.status === "error") return;
    const sequence: string[] = [];
    await adapter.subscribeQuestionAnswers(
      async () => Result.ok("accepted"),
      async (activity) => {
        sequence.push("activity");
        expect(activity).toMatchObject({
          channelId: "c1",
          messageRef: { messageId: "message-1" },
          principal: { userId: "user-1" },
          token: "custom-token",
        });
        return Result.ok("accepted");
      },
    );
    const interaction = {
      customId: actionId.value,
      channelId: "c1",
      message: { id: "message-1" },
      user: { id: "user-1" },
      isChatInputCommand: () => false,
      isAutocomplete: () => false,
      isMessageContextMenuCommand: () => false,
      isModalSubmit: () => false,
      isButton: () => true,
      showModal: async () => {
        sequence.push("modal");
      },
    };
    const onInteractionCreate = Reflect.get(adapter, "onInteractionCreate") as (
      interaction: unknown,
    ) => Promise<void>;

    await onInteractionCreate.call(adapter, interaction);

    expect(sequence).toEqual(["activity", "modal"]);
  });

  it("renders an accepted modal summary through the interaction response", async () => {
    const adapter = questionAdapter();
    const sequence: string[] = [];
    let updatedDescription: string | undefined;
    let replyCount = 0;
    let followUpCount = 0;
    await adapter.subscribeQuestionAnswers(
      async (answer, updateInteraction) => {
        sequence.push("handle");
        expect(answer).toMatchObject({
          channelId: "c1",
          messageRef: {
            channelId: "c1",
            messageId: "message-1",
          },
          principal: { userId: "user-1" },
          token: "custom-token",
          answer: { kind: "custom", text: "A private explanation" },
        });
        const updated = await updateInteraction({
          state: "answered",
          summary: {
            answers: [{ header: "Notes", answer: { kind: "custom" } }],
          },
        });
        expect(updated.status).toBe("ok");
        return Result.ok("accepted");
      },
      async () => Result.ok("accepted"),
    );
    const interaction = {
      deferred: false,
      replied: false,
      channelId: "c1",
      message: { id: "message-1" },
      user: { id: "user-1" },
      isFromMessage: () => true,
      fields: { getTextInputValue: () => "A private explanation" },
      update: async (payload: {
        readonly embeds: readonly {
          toJSON(): { readonly description?: string };
        }[];
      }) => {
        sequence.push("update");
        updatedDescription = payload.embeds[0]?.toJSON().description;
        interaction.replied = true;
      },
      reply: async () => {
        replyCount += 1;
      },
      followUp: async () => {
        followUpCount += 1;
      },
    };
    const onQuestionModalSubmit = Reflect.get(adapter, "onQuestionModalSubmit") as (
      interaction: unknown,
      token: string,
    ) => Promise<void>;

    await onQuestionModalSubmit.call(adapter, interaction, "custom-token");

    expect(sequence).toEqual(["handle", "update"]);
    expect(updatedDescription).toBe("**Answers**\n\n1. **Notes:** Custom response submitted");
    expect(replyCount).toBe(0);
    expect(followUpCount).toBe(0);
  });

  it("ignores buttons, forms, and autocomplete outside the allowlist", async () => {
    const adapter = questionAdapter();
    const handled: string[] = [];
    await adapter.subscribe((event) => {
      handled.push(event.type);
    });
    await adapter.subscribeQuestionAnswers(
      async () => {
        handled.push("answer");
        return Result.ok("accepted");
      },
      async () => {
        handled.push("activity");
        return Result.ok("accepted");
      },
    );
    const customId = (actionId: string) =>
      buildDiscordActionCustomIdResult(actionId).match({
        ok: (value) => value,
        err: (error) => error.message,
      });
    const replies: unknown[] = [];
    const choices: unknown[] = [];
    const interaction = (kind: "button" | "modal" | "autocomplete", id: string) => ({
      customId: id,
      commandName: "model",
      channelId: "c2",
      guildId: "g1",
      channel: { isThread: () => false },
      message: { id: "message-1" },
      user: { id: "user-1" },
      isChatInputCommand: () => false,
      isAutocomplete: () => kind === "autocomplete",
      isMessageContextMenuCommand: () => false,
      isModalSubmit: () => kind === "modal",
      isButton: () => kind === "button",
      isFromMessage: () => true,
      options: { getFocused: () => ({ name: "model", value: "" }) },
      fields: { getTextInputValue: () => "Answer" },
      respond: async (value: unknown) => {
        choices.push(value);
      },
      reply: async (value: unknown) => {
        replies.push(value);
      },
    });
    const onInteractionCreate = Reflect.get(adapter, "onInteractionCreate") as (
      interaction: unknown,
    ) => Promise<void>;

    for (const denied of [
      interaction("button", customId(buildDiscordQuestionOptionActionId("token", 1))),
      interaction("button", customId(buildDiscordQuestionCustomActionId("token"))),
      interaction("button", customId("workflow-action")),
      interaction(
        "button",
        buildCancelCustomId({ sessionId: "c2", requestId: "discord:c2:m1" }) ?? "",
      ),
      interaction("modal", buildDiscordQuestionModalCustomId("token")),
      interaction("autocomplete", ""),
    ])
      await onInteractionCreate.call(adapter, denied);

    expect(handled).toEqual([]);
    expect(replies).toEqual(
      Array.from({ length: 5 }, () =>
        expect.objectContaining({ content: "Not allowed in this channel." }),
      ),
    );
    expect(choices).toEqual([[]]);
  });
});

describe("isRoutableDiscordUserMessage", () => {
  it("rejects non-chat/system message types", () => {
    const threadCreated = makeMessage({
      bot: false,
      system: false,
      type: MessageType.ThreadCreated,
    });
    const threadStarter = makeMessage({
      bot: false,
      system: false,
      type: MessageType.ThreadStarterMessage,
    });

    expect(isRoutableDiscordUserMessage(threadCreated)).toBe(false);
    expect(isRoutableDiscordUserMessage(threadStarter)).toBe(false);
  });

  it("rejects bot-authored and system messages", () => {
    const botMessage = makeMessage({
      bot: true,
      system: false,
      type: MessageType.Default,
    });
    const systemMessage = makeMessage({
      bot: false,
      system: true,
      type: MessageType.Default,
    });

    expect(isRoutableDiscordUserMessage(botMessage)).toBe(false);
    expect(isRoutableDiscordUserMessage(systemMessage)).toBe(false);
  });
});

describe("buildDiscordSlashOption", () => {
  it("includes static string choices when declared", () => {
    expect(
      buildDiscordSlashOption({
        key: "mode",
        type: "string",
        description: "Spread",
        required: false,
        choices: ["single", "past-present-future"],
      }),
    ).toEqual({
      type: ApplicationCommandOptionType.String,
      name: "mode",
      description: "Spread",
      required: false,
      choices: [
        { name: "single", value: "single" },
        { name: "past-present-future", value: "past-present-future" },
      ],
    });
  });

  it("truncates static string choices to Discord's 25-choice limit", () => {
    const choices = Array.from({ length: 26 }, (_, index) => `choice-${index + 1}`);

    expect(
      buildDiscordSlashOption({
        key: "mode",
        type: "string",
        description: "Spread",
        required: false,
        choices,
      }),
    ).toEqual({
      type: ApplicationCommandOptionType.String,
      name: "mode",
      description: "Spread",
      required: false,
      choices: choices.slice(0, 25).map((choice) => ({ name: choice, value: choice })),
    });
  });
});

describe("hasExplicitDiscordUserMentionInContent", () => {
  it("returns false when text has no explicit mention token", () => {
    expect(
      hasExplicitDiscordUserMentionInContent({
        content: "thanks for the help",
        userId: "42",
      }),
    ).toBe(false);
  });

  it("returns true for <@!id> nickname mention tokens", () => {
    expect(
      hasExplicitDiscordUserMentionInContent({
        content: "hey <@!42> please review",
        userId: "42",
      }),
    ).toBe(true);
  });
});

describe("isExplicitDiscordUserMention", () => {
  it("returns false when Discord did not parse a mention", () => {
    expect(
      isExplicitDiscordUserMention({
        content: "`<@42>`",
        userId: "42",
        hasParsedMention: false,
      }),
    ).toBe(false);
  });

  it("returns false when parsed mention exists but no explicit token in content", () => {
    expect(
      isExplicitDiscordUserMention({
        content: "thanks for the answer",
        userId: "42",
        hasParsedMention: true,
      }),
    ).toBe(false);
  });
});

describe("resolveEffectiveSessionModelOverride", () => {
  it("uses thread override when present", () => {
    const overrides = new Map<string, string>([
      ["parent-1", "sonnet"],
      ["thread-1", "gpt-5"],
    ]);

    const result = resolveEffectiveSessionModelOverride({
      sessionId: "thread-1",
      parentChannelId: "parent-1",
      overrides,
    });

    expect(result).toBe("gpt-5");
  });

  it("inherits parent override when thread has none", () => {
    const overrides = new Map<string, string>([["parent-1", "sonnet"]]);

    const result = resolveEffectiveSessionModelOverride({
      sessionId: "thread-1",
      parentChannelId: "parent-1",
      overrides,
    });

    expect(result).toBe("sonnet");
  });

  it("returns undefined when neither session nor parent has override", () => {
    const result = resolveEffectiveSessionModelOverride({
      sessionId: "thread-1",
      parentChannelId: "parent-1",
      overrides: new Map<string, string>(),
    });

    expect(result).toBeUndefined();
  });
});

describe("resolveOutputNotificationEnabled", () => {
  it("defaults to enabled when config is unset", () => {
    expect(resolveOutputNotificationEnabled({})).toBe(true);
  });

  it("respects explicit config false", () => {
    expect(resolveOutputNotificationEnabled({ configured: false })).toBe(false);
  });

  it("forces notifications off when silent=true", () => {
    expect(resolveOutputNotificationEnabled({ configured: true, silent: true })).toBe(false);
  });
});

describe("resolveDiscordSurfaceEditTargetResult", () => {
  it("uses plain content for non-embed bot messages", () => {
    expect(
      resolveDiscordSurfaceEditTargetResult({
        authorId: "bot",
        selfUserId: "bot",
        embedCount: 0,
      }),
    ).toMatchObject({ status: "ok", value: "content" });
  });

  it("returns a typed failure for multi-embed messages", () => {
    const result = resolveDiscordSurfaceEditTargetResult({
      authorId: "bot",
      selfUserId: "bot",
      embedCount: 2,
    });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.reason).toBe("multiple-embeds");
      expect(result.error.message).toContain("single embed");
    }
  });
});

describe("Discord cache policy", () => {
  it("preserves defaults and applies the bounded manager limits", () => {
    expect(DISCORD_CACHE_SETTINGS.MessageManager).toBe(
      Options.DefaultMakeCacheSettings.MessageManager,
    );
    expect(DISCORD_CACHE_SETTINGS.GuildMemberManager.maxSize).toBe(256);
    expect(DISCORD_CACHE_SETTINGS.PresenceManager).toBe(256);
    expect(DISCORD_CACHE_SETTINGS.ThreadMemberManager).toBe(256);
    expect(DISCORD_CACHE_SETTINGS.UserManager).toBe(2_048);
    expect(DISCORD_CACHE_SETTINGS.ReactionManager).toBe(25);
    expect(DISCORD_CACHE_SETTINGS.ReactionUserManager).toBe(0);

    const botMember = {
      id: "bot",
      client: { user: { id: "bot" } },
    } as unknown as GuildMember;
    const otherMember = {
      id: "other",
      client: { user: { id: "bot" } },
    } as unknown as GuildMember;

    expect(DISCORD_CACHE_SETTINGS.GuildMemberManager.keepOverLimit(botMember)).toBe(true);
    expect(DISCORD_CACHE_SETTINGS.GuildMemberManager.keepOverLimit(otherMember)).toBe(false);
  });
});

describe("DiscordAdapter request read scope", () => {
  it("reuses one fresh Discord snapshot within a composition and refreshes the next composition", async () => {
    const adapter = createTestDiscordAdapter();
    const store = new DiscordSurfaceStore(":memory:");
    const fetchOptions: unknown[] = [];
    let content = "first";

    const channel = {
      name: "general",
      guildId: "g1",
      isThread: () => false,
      isDMBased: () => false,
      messages: {
        fetch: async (options: unknown) => {
          fetchOptions.push(options);
          const message = {
            id: "m1",
            channelId: "c1",
            guildId: "g1",
            channel,
            author: {
              id: "u1",
              username: "user",
              globalName: null,
              bot: false,
            },
            member: null,
            content,
            createdTimestamp: 1_000,
            editedTimestamp: content === "first" ? null : 2_000,
            attachments: new Collection(),
            embeds: [],
            reference: null,
            system: false,
            type: MessageType.Default,
            reactions: {
              cache: new Collection([["rose", { emoji: { toString: () => "rose" } }]]),
            },
          } as unknown as Message;
          return typeof options === "object" && options !== null && "message" in options
            ? message
            : new Collection([[message.id, message]]);
        },
      },
    };
    const state = adapter as unknown as {
      cfg: CoreConfig | null;
      client: { channels: { fetch(channelId: string): Promise<unknown> } } | null;
      store: DiscordSurfaceStore | null;
    };
    state.cfg = testConfigWithStatusMessage();
    state.client = { channels: { fetch: async () => channel } };
    state.store = store;

    const compose = async () => {
      const result = await composeRequestMessages(adapter, {
        platform: "discord",
        botUserId: "bot",
        botName: "lilac",
        trigger: {
          type: "mention",
          msgRef: { platform: "discord", channelId: "c1", messageId: "m1" },
        },
      });
      if (result.status === "error") throw result.error;
      return result.value;
    };

    try {
      const first = await compose();
      expect(fetchOptions).toEqual([{ message: "m1", cache: false, force: true }]);
      expect(JSON.stringify(first.messages)).toContain("first");
      expect(JSON.stringify(first.messages)).toContain("rose");

      content = "edited";
      const second = await compose();
      expect(fetchOptions).toEqual([
        { message: "m1", cache: false, force: true },
        { message: "m1", cache: false, force: true },
      ]);
      expect(JSON.stringify(second.messages)).toContain("edited");

      content = "scope-start";
      await adapter.withRequestReadScope(async () => {
        const read = await adapter.readMsg({
          platform: "discord",
          channelId: "c1",
          messageId: "m1",
        });
        if (read.status === "error") throw read.error;
        expect(read.value?.text).toBe("scope-start");

        content = "edited-during-scope";
        const listed = await adapter.listMsg(
          { platform: "discord", channelId: "c1" },
          { limit: 1 },
        );
        if (listed.status === "error") throw listed.error;
        expect(listed.value.map((message) => message.text)).toEqual(["scope-start"]);
      });
    } finally {
      store.close();
    }
  });

  it("keeps concurrent composition scopes isolated", async () => {
    const adapter = createTestDiscordAdapter();
    let fetches = 0;
    let notifyStarted = () => {};
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const pending: Array<(message: Message) => void> = [];
    const state = adapter as unknown as {
      cfg: CoreConfig | null;
      client: { channels: { fetch(channelId: string): Promise<unknown> } } | null;
    };
    state.cfg = testConfigWithStatusMessage();
    state.client = {
      channels: {
        fetch: async () => ({
          messages: {
            fetch: async () => {
              fetches += 1;
              if (fetches === 2) notifyStarted();
              return await new Promise<Message>((resolve) => pending.push(resolve));
            },
          },
        }),
      },
    };

    const ref = { platform: "discord" as const, channelId: "c1", messageId: "m1" };
    const first = adapter.withRequestReadScope(() => adapter.listReactions(ref));
    const second = adapter.withRequestReadScope(() => adapter.listReactions(ref));
    await started;
    expect(fetches).toBe(2);

    const message = {
      guildId: "g1",
      reactions: { cache: new Collection() },
    } as unknown as Message;
    for (const resolve of pending) resolve(message);
    expect(await first).toEqual(Result.ok([]));
    expect(await second).toEqual(Result.ok([]));
  });

  it("shares an in-flight fetch within one composition scope", async () => {
    const adapter = createTestDiscordAdapter();
    let fetches = 0;
    let notifyStarted = () => {};
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    let resolveFetch = (_message: Message) => {};
    const state = adapter as unknown as {
      cfg: CoreConfig | null;
      client: { channels: { fetch(channelId: string): Promise<unknown> } } | null;
    };
    state.cfg = testConfigWithStatusMessage();
    state.client = {
      channels: {
        fetch: async () => ({
          messages: {
            fetch: async () => {
              fetches += 1;
              notifyStarted();
              return await new Promise<Message>((resolve) => {
                resolveFetch = resolve;
              });
            },
          },
        }),
      },
    };

    const ref = { platform: "discord" as const, channelId: "c1", messageId: "m1" };
    const result = adapter.withRequestReadScope(() =>
      Promise.all([adapter.listReactions(ref), adapter.listReactions(ref)]),
    );
    await started;
    expect(fetches).toBe(1);

    resolveFetch({
      guildId: "g1",
      reactions: { cache: new Collection() },
    } as unknown as Message);
    expect(await result).toEqual([Result.ok([]), Result.ok([])]);
  });
});

describe("DiscordAdapter.getHealthSnapshot", () => {
  it("samples gateway state and reports aggregate cache diagnostics", () => {
    const adapter = createTestDiscordAdapter();
    const adapterWithClient = adapter as unknown as {
      client: {
        token: string;
        ws: {
          ping: number;
          shards: Map<number, { lastPingTimestamp: number }>;
        };
        guilds: {
          cache: Map<
            string,
            {
              members: { cache: Map<string, unknown> };
              presences: { cache: Map<string, unknown> };
            }
          >;
        };
        users: { cache: Map<string, unknown> };
        channels: { cache: Map<string, unknown> };
      } | null;
    };

    adapterWithClient.client = {
      token: "discord-secret-token",
      ws: {
        ping: 123,
        shards: new Map<number, { lastPingTimestamp: number }>([
          [0, { lastPingTimestamp: 1_000 }],
          [1, { lastPingTimestamp: 2_000 }],
        ]),
      },
      guilds: {
        cache: new Map([
          [
            "g1",
            {
              members: {
                cache: new Map([
                  ["u1", {}],
                  ["u2", {}],
                ]),
              },
              presences: { cache: new Map([["u1", {}]]) },
            },
          ],
        ]),
      },
      users: {
        cache: new Map([
          ["u1", {}],
          ["u2", {}],
          ["u3", {}],
        ]),
      },
      channels: {
        cache: new Map([
          [
            "c1",
            {
              isThread: () => false,
              messages: {
                cache: new Map([
                  [
                    "m1",
                    {
                      reactions: {
                        cache: new Map([
                          [
                            "r1",
                            {
                              users: {
                                cache: new Map([
                                  ["u1", {}],
                                  ["u2", {}],
                                ]),
                              },
                            },
                          ],
                        ]),
                      },
                    },
                  ],
                ]),
              },
            },
          ],
          [
            "t1",
            {
              isThread: () => true,
              members: {
                cache: new Map([
                  ["u1", {}],
                  ["u2", {}],
                ]),
              },
              messages: { cache: new Map() },
            },
          ],
        ]),
      },
    };

    expect(adapter.getHealthSnapshot().cache).toBeUndefined();
    const snapshot = adapter.getHealthSnapshot({ includeCache: true });

    expect(snapshot.gatewayPingMs).toBe(123);
    expect(snapshot.lastGatewayPingAt).toBe(2_000);
    expect(snapshot.cache).toEqual({
      perManagerLimits: DISCORD_CACHE_LIMITS,
      aggregateSizes: {
        MessageManager: 1,
        GuildMemberManager: 2,
        PresenceManager: 1,
        ThreadMemberManager: 2,
        UserManager: 3,
      },
    });
    expect(JSON.stringify(snapshot)).not.toContain("discord-secret-token");
  });
});

describe("DiscordAdapter.listSessionParticipants", () => {
  it("lists guild members without populating the member cache", async () => {
    const listCalls: unknown[] = [];
    const user = { id: "u1", username: "alice", globalName: "Alice" };
    const member = {
      id: "u1",
      user,
      displayName: "Alice",
      presence: null,
    } as unknown as GuildMember;
    const guild = {
      members: {
        list: async (options: unknown) => {
          listCalls.push(options);
          return new Collection([[member.id, member]]);
        },
        cache: new Collection<string, GuildMember>(),
      },
      presences: { cache: new Collection() },
    };
    const adapter = createTestDiscordAdapter();
    const state = adapter as unknown as {
      cfg: CoreConfig | null;
      client: { channels: { fetch(): Promise<unknown> } } | null;
      store: { upsertUserName(input: unknown): void } | null;
    };
    state.cfg = testConfigWithStatusMessage();
    state.client = {
      channels: {
        fetch: async () => ({ guildId: "g1", isThread: () => false, guild }),
      },
    };
    state.store = { upsertUserName: () => {} };

    const result = await adapter.listSessionParticipants(
      { platform: "discord", channelId: "c1", guildId: "g1" },
      { limit: 1 },
    );

    expect(listCalls).toEqual([{ limit: 1, cache: false }]);
    expect(result.status).toBe("ok");
    if (result.status === "error") throw result.error;
    expect(result.value).toMatchObject({
      source: "guild_members",
      participants: [{ userId: "u1", userName: "alice", displayName: "Alice" }],
    });
  });

  it("uses thread member payloads without per-participant member or user fetches", async () => {
    const threadFetchCalls: unknown[] = [];
    let guildMemberFetches = 0;
    let userFetches = 0;
    const user = { id: "u1", username: "alice", globalName: "Alice" };
    const member = {
      id: "u1",
      user,
      displayName: "Alice",
      presence: null,
    } as unknown as GuildMember;
    const threadMember = {
      id: "u1",
      guildMember: member,
      user,
    } as unknown as ThreadMember<true>;
    const adapter = createTestDiscordAdapter();
    const state = adapter as unknown as {
      cfg: CoreConfig | null;
      client: {
        channels: { fetch(): Promise<unknown> };
        users: { fetch(userId: string): Promise<unknown> };
      } | null;
      store: { upsertUserName(input: unknown): void } | null;
    };
    state.cfg = testConfigWithStatusMessage();
    state.client = {
      channels: {
        fetch: async () => ({
          guildId: "g1",
          parentId: "parent",
          isThread: () => true,
          members: {
            fetch: async (options: unknown) => {
              threadFetchCalls.push(options);
              return new Collection([[threadMember.id, threadMember]]);
            },
          },
          guild: {
            members: {
              cache: new Collection<string, GuildMember>(),
              fetch: async () => {
                guildMemberFetches += 1;
                return member;
              },
            },
            presences: { cache: new Collection() },
          },
        }),
      },
      users: {
        fetch: async () => {
          userFetches += 1;
          return user;
        },
      },
    };
    state.store = { upsertUserName: () => {} };

    const result = await adapter.listSessionParticipants(
      { platform: "discord", channelId: "c1", guildId: "g1" },
      { limit: 200 },
    );

    expect(threadFetchCalls).toEqual([{ withMember: true, limit: 100, cache: false }]);
    expect(guildMemberFetches).toBe(0);
    expect(userFetches).toBe(0);
    expect(result.status).toBe("ok");
    if (result.status === "error") throw result.error;
    expect(result.value).toMatchObject({
      source: "thread_members",
      participants: [{ userId: "u1", userName: "alice", displayName: "Alice" }],
    });
  });
});

describe("DiscordAdapter table image lifecycle", () => {
  it("applies image enablement on config reload and retains it after a failed reload", async () => {
    const base = testConfigWithStatusMessage();
    const image: CoreConfig = {
      ...base,
      surface: {
        ...base.surface,
        discord: {
          ...base.surface.discord,
          markdownTableRender: {
            enabled: true,
            style: "image",
            maxWidth: 80,
            fallbackMode: "list",
          },
        },
      },
    };
    let config = base;
    let fail = false;
    const adapter = createTestDiscordAdapter({
      getConfig: async () => {
        if (fail) throw new Error("invalid config");
        return config;
      },
    });
    const enabled: boolean[] = [];
    const render = async () => [];
    Object.assign(adapter, {
      client: {},
      tableImageRenderer: {
        setEnabled: async (value: boolean) => {
          enabled.push(value);
        },
        render,
      },
    });
    const reload = Reflect.get(adapter, "reloadCoreConfigIfNeeded") as (options: {
      applyPresence: boolean;
    }) => Promise<void>;
    await reload.call(adapter, { applyPresence: false });
    config = image;
    await reload.call(adapter, { applyPresence: false });
    fail = true;
    await reload.call(adapter, { applyPresence: false });
    fail = false;
    config = base;
    await reload.call(adapter, { applyPresence: false });
    expect(enabled).toEqual([false, true, true, false]);
    const output = await adapter.startOutput({ platform: "discord", channelId: "channel" });
    if (output.status === "error") throw output.error;
    expect(Reflect.get(output.value, "deps").renderTableImages).toBe(render);
  });
});

describe("Discord message intake", () => {
  it("tries again when its database fails once", async () => {
    const sleep = spyOn(Bun, "sleep").mockResolvedValue(undefined);
    const store = new DiscordSurfaceStore(":memory:");
    const read = spyOn(store, "getRelayMessageByMessageId").mockImplementationOnce(() => {
      throw new Error("disk I/O error");
    });
    const adapter = createTestDiscordAdapter();
    Object.assign(adapter, {
      cfg: testConfigWithStatusMessage(),
      store,
      client: { user: { id: "bot" } },
      reloadCoreConfigIfNeeded: async () => {},
    });
    const events: AdapterEvent[] = [];
    await adapter.subscribe((event) => {
      events.push(event);
    });
    const state = adapter as unknown as {
      receiveMessage(message: Message, receivedAt: number): Promise<void>;
    };
    await state.receiveMessage(
      {
        id: "reply",
        channelId: "c1",
        guildId: "g1",
        channel: { name: "general", isThread: () => false, isDMBased: () => false },
        author: { id: "user", bot: false, username: "user" },
        system: false,
        type: MessageType.Reply,
        content: "Hello",
        embeds: [],
        attachments: new Collection(),
        mentions: { users: new Collection(), roles: new Collection(), channels: new Collection() },
        reference: { channelId: "c1", messageId: "question", type: 0 },
        createdTimestamp: 1,
      } as unknown as Message,
      1,
    );
    expect(read).toHaveBeenCalledTimes(2);
    expect(events.map((event) => event.type)).toEqual(["adapter.message.created"]);
    store.close();
    sleep.mockRestore();
  });
});

describe("DiscordAdapter.disconnect", () => {
  it("publishes a message that it has received before it closes its store", async () => {
    const store = new DiscordSurfaceStore(":memory:");
    const adapter = createTestDiscordAdapter();
    const reloading = Promise.withResolvers<void>();
    const publishing = Promise.withResolvers<void>();
    const { superviseIngress, onMessageCreate } = adapter as unknown as {
      superviseIngress(operation: string, callback: () => Promise<void>): void;
      onMessageCreate(message: Message): Promise<void>;
    };
    const steps: string[] = [];
    Object.assign(adapter, {
      cfg: testConfigWithStatusMessage(),
      store,
      client: { user: { id: "bot" }, destroy: async () => steps.push("destroyed") },
      reloadCoreConfigIfNeeded: () => reloading.promise,
    });
    await adapter.subscribe(async () => {
      await publishing.promise;
      steps.push("published");
    });
    superviseIngress.call(adapter, "messageCreate", () =>
      onMessageCreate.call(adapter, {
        id: "late",
        channelId: "c1",
        guildId: "g1",
        channel: { name: "general", isThread: () => false, isDMBased: () => false },
        author: { id: "user", bot: false, username: "user" },
        system: false,
        type: MessageType.Default,
        content: "Before the stop",
        embeds: [],
        attachments: new Collection(),
        mentions: { users: new Collection(), roles: new Collection(), channels: new Collection() },
        reference: null,
        createdTimestamp: 1,
      } as unknown as Message),
    );
    const disconnected = adapter.disconnect().then(() => steps.push("disconnected"));
    reloading.resolve();
    publishing.resolve();
    await disconnected;
    expect(steps).toEqual(["destroyed", "published", "disconnected"]);
  });

  it("runs store cleanup before rethrowing the original client Panic", async () => {
    const adapter = createTestDiscordAdapter();
    const panic = new Panic({ message: "discord destroy invariant failed" });
    let storeClosed = false;
    let rendererClosed = false;
    Object.assign(adapter, {
      tableImageRenderer: {
        close: async () => {
          rendererClosed = true;
        },
      },
    });
    const state = adapter as unknown as {
      client: { destroy(): Promise<void> } | null;
      store: { close(): void } | null;
    };
    state.client = {
      async destroy() {
        throw panic;
      },
    };
    state.store = {
      close() {
        storeClosed = true;
      },
    };

    await expect(adapter.disconnect()).rejects.toBe(panic);
    expect(storeClosed).toBe(true);
    expect(rendererClosed).toBe(true);
  });
});

describe("DiscordAdapter detached event supervision", () => {
  it("keeps ordinary detached handler failures best-effort", async () => {
    const reported: Panic[] = [];
    const panic = new Panic({ message: "handler invariant failure" });
    const panicReported = Promise.withResolvers<void>();
    const adapter = new DiscordAdapter({
      reportFatalPanic: (failure) => {
        reported.push(failure);
        if (failure === panic) panicReported.resolve();
      },
    });
    const { logger } = adapter as unknown as { logger: Logger };
    const logged = spyOn(logger, "error").mockImplementation(() => undefined);
    await adapter.subscribe(async () => {
      throw new Error("ordinary handler failure");
    });
    await adapter.subscribe(async () => {
      throw panic;
    });

    (adapter as unknown as { emit(evt: AdapterEvent): void }).emit({
      type: "adapter.request.cancel",
      platform: "discord",
      ts: 1,
      requestId: "request-1",
      sessionId: "channel-1",
    });
    await panicReported.promise;

    expect(reported).toEqual([panic]);
    expect(logged).toHaveBeenCalledWith("Discord event was dropped", {
      eventType: "adapter.request.cancel",
      errorName: "Error",
      errorMessage: "ordinary handler failure",
    });
  });
});

describe("DiscordAdapter failure reasons", () => {
  it("logs why a Discord callback failed", async () => {
    const adapter = createTestDiscordAdapter();
    const internals = adapter as unknown as {
      logger: Logger;
      superviseDiscordCallback(operation: string, callback: () => void): void;
    };
    const logged = Promise.withResolvers<unknown[]>();
    spyOn(internals.logger, "error").mockImplementation((...args: unknown[]) =>
      logged.resolve(args),
    );

    internals.superviseDiscordCallback("messageCreate", () => {
      throw new Error("SQLITE_FULL: database or disk is full");
    });

    expect(await logged.promise).toEqual([
      "Discord callback failed",
      {
        operation: "messageCreate",
        errorName: "Error",
        errorMessage: "SQLITE_FULL: database or disk is full",
      },
    ]);
  });

  it("reports why the login failed", async () => {
    const cfg = testConfigWithStatusMessage();
    cfg.surface.discord.dbPath = ":memory:";
    cfg.surface.discord.tokenEnv = "LILAC_TEST_DISCORD_TOKEN";
    process.env.LILAC_TEST_DISCORD_TOKEN = "token";
    const login = spyOn(Client.prototype, "login").mockRejectedValue(
      new Error("Used disallowed intents"),
    );
    const adapter = createTestDiscordAdapter({ config: cfg });
    try {
      await expect(adapter.connect()).rejects.toThrow(
        "Discord SDK call failed: client.login: Used disallowed intents",
      );
    } finally {
      login.mockRestore();
      delete process.env.LILAC_TEST_DISCORD_TOKEN;
      await adapter.disconnect();
    }
  });

  async function withLoginConfig(run: (config: CoreConfig) => Promise<void>): Promise<void> {
    const config = testConfigWithStatusMessage();
    config.surface.discord.dbPath = ":memory:";
    config.surface.discord.tokenEnv = "LILAC_TEST_DISCORD_TOKEN";
    process.env.LILAC_TEST_DISCORD_TOKEN = "token";
    try {
      await run(config);
    } finally {
      delete process.env.LILAC_TEST_DISCORD_TOKEN;
    }
  }

  it.each([
    ["DNS failure", Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" })],
    [
      "Discord server error",
      new HTTPError(503, "Service Unavailable", "GET", "https://discord.com/api", {}),
    ],
  ])("retries the login with a new client after a %s", async (_name, failure) => {
    await withLoginConfig(async (config) => {
      const clients: Client[] = [];
      const login = spyOn(Client.prototype, "login").mockImplementation(async function (
        this: Client,
      ) {
        clients.push(this);
        if (clients.length === 1) throw failure;
        return "token";
      });
      const adapter = createTestDiscordAdapter({ config });
      try {
        await adapter.connect();
        expect(clients).toHaveLength(2);
        expect(clients[1]).not.toBe(clients[0]);
        expect((adapter as unknown as { client: Client | null }).client).toBe(clients[1]!);
      } finally {
        login.mockRestore();
        await adapter.disconnect();
      }
    });
  });

  it("stops retrying the login when the adapter disconnects", async () => {
    await withLoginConfig(async (config) => {
      const login = spyOn(Client.prototype, "login").mockRejectedValue(
        Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" }),
      );
      const adapter = createTestDiscordAdapter({ config });
      const { logger } = adapter as unknown as { logger: Logger };
      const retrying = Promise.withResolvers<void>();
      spyOn(logger, "warn").mockImplementation(() => retrying.resolve());
      try {
        const connected = adapter.connect();
        const rejected = expect(connected).rejects.toThrow();
        await retrying.promise;
        await adapter.disconnect();
        await rejected;
        expect(login).toHaveBeenCalledTimes(1);
      } finally {
        login.mockRestore();
      }
    });
  });

  it("does not adopt a login that succeeds after the adapter disconnects", async () => {
    await withLoginConfig(async (config) => {
      const started = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<string>();
      const login = spyOn(Client.prototype, "login").mockImplementation(() => {
        started.resolve();
        return pending.promise;
      });
      const destroy = spyOn(Client.prototype, "destroy");
      const adapter = createTestDiscordAdapter({ config });
      try {
        const rejected = expect(adapter.connect()).rejects.toThrow("Discord adapter disconnected");
        await started.promise;
        await adapter.disconnect();
        pending.resolve("token");
        await rejected;
        expect((adapter as unknown as { client: Client | null }).client).toBeNull();
        expect(destroy).toHaveBeenCalledTimes(1);
      } finally {
        login.mockRestore();
        destroy.mockRestore();
      }
    });
  });

  it("stays disconnected when Discord says too late that it is ready", async () => {
    await withLoginConfig(async (config) => {
      const clients: Client[] = [];
      const login = spyOn(Client.prototype, "login").mockImplementation(async function (
        this: Client,
      ) {
        clients.push(this);
        return "token";
      });
      const adapter = createTestDiscordAdapter({ config });
      try {
        await adapter.connect();
        const client = clients[0]! as Client<true>;
        let statuses = 0;
        const setPresence = () => {
          statuses += 1;
        };
        Object.assign(client, { user: { id: "bot", setPresence } });
        const callbacksEnd = () => new Promise((resolve) => setImmediate(resolve));
        client.emit("clientReady", client);
        await callbacksEnd();
        expect(statuses).toBe(1);
        await adapter.disconnect();
        client.emit("clientReady", client);
        await callbacksEnd();
        expect(statuses).toBe(1);
      } finally {
        login.mockRestore();
      }
    });
  });

  it("reports a lost gateway as not ready until discord.js reconnects", async () => {
    await withLoginConfig(async (config) => {
      const clients: Client[] = [];
      const login = spyOn(Client.prototype, "login").mockImplementation(async function (
        this: Client,
      ) {
        clients.push(this);
        return "token";
      });
      const adapter = createTestDiscordAdapter({ config });
      try {
        await adapter.connect();
        const client = clients[0]!;
        client.emit("shardReady", 0, undefined);
        client.emit("shardReconnecting", 0);
        expect(adapter.getHealthSnapshot()).toMatchObject({
          connectionState: "connecting",
          isReady: false,
        });
        client.emit("shardResume", 0, 0);
        expect(adapter.getHealthSnapshot()).toMatchObject({
          connectionState: "ready",
          isReady: true,
        });
      } finally {
        login.mockRestore();
        await adapter.disconnect();
      }
    });
  });

  describe("messages of the gateway", () => {
    type Harness = {
      readonly adapter: DiscordAdapter;
      readonly config: CoreConfig;
      readonly client: Client;
      readonly heard: string[];
      readonly fetched: string[];
      write(content: string, options?: { channelId?: string; ageMs?: number }): Message;
      /** Discord begins a session, as it does when it has forgotten the one before. */
      begin(): Promise<void>;
      settle(): Promise<void>;
    };

    async function withGateway(run: (gateway: Harness) => Promise<void>): Promise<void> {
      await withLoginConfig(async (config) => {
        config.surface.discord.allowedChannelIds.push("direct");
        config.surface.discord.allowedGuildIds.push("another");
        const clients: Client[] = [];
        const login = spyOn(Client.prototype, "login").mockImplementation(async function (
          this: Client,
        ) {
          clients.push(this);
          return "token";
        });
        const adapter = createTestDiscordAdapter({ config });
        const written: Message[] = [];
        const heard: string[] = [];
        const fetched: string[] = [];
        await adapter.subscribe((event) => {
          if (event.type === "adapter.message.created") heard.push(event.message.text);
        });
        try {
          await adapter.connect();
          const client = clients[0]!;
          Object.assign(client, { user: { id: "bot" } });
          const open = (id: string) => {
            const isDirect = id.startsWith("direct");
            const channel = {
              id,
              guildId: isDirect ? undefined : "g1",
              name: id,
              isTextBased: () => true,
              isThread: () => false,
              isDMBased: () => isDirect,
              get lastMessageId() {
                return written.findLast(({ channelId }) => channelId === id)?.id ?? null;
              },
              messages: {
                fetch: async ({ limit }: { limit: number }) => {
                  fetched.push(id);
                  const page = written.filter(({ channelId }) => channelId === id).toReversed();
                  return new Collection(
                    page.slice(0, limit).map((message) => [message.id, message]),
                  );
                },
              },
            };
            client.channels.cache.set(id, channel as unknown as TextChannel);
          };
          open("c1");
          open("forbidden");
          spyOn(client.channels, "fetch").mockImplementation(async (id) => {
            open(id);
            return client.channels.cache.get(id) ?? null;
          });
          const { ingress } = adapter as unknown as {
            ingress: ReadonlyMap<Promise<unknown>, unknown>;
          };
          const settle = async () => void (await Promise.all(ingress.keys()));
          await run({
            adapter,
            config,
            client,
            heard,
            fetched,
            settle,
            write(content, { channelId = "c1", ageMs = 0 } = {}) {
              const createdTimestamp = Date.now() - ageMs;
              if (!client.channels.cache.has(channelId)) open(channelId);
              const message = {
                id: SnowflakeUtil.generate({ timestamp: createdTimestamp }).toString(),
                channelId,
                guildId: channelId.startsWith("direct") ? null : "g1",
                channel: client.channels.cache.get(channelId),
                author: { id: "user", bot: false, username: "user" },
                system: false,
                type: MessageType.Default,
                content,
                embeds: [],
                attachments: new Collection(),
                mentions: {
                  users: new Collection(),
                  roles: new Collection(),
                  channels: new Collection(),
                },
                reference: null,
                createdTimestamp,
              } as unknown as Message;
              written.push(message);
              return message;
            },
            async begin() {
              client.emit("raw", { t: "READY" }, 0);
              client.emit("shardReady", 0, undefined);
              await settle();
            },
          });
        } finally {
          login.mockRestore();
          await adapter.disconnect();
        }
      });
    }

    it("asks for direct messages and receives those of a listed channel only", async () => {
      await withGateway(async ({ client, heard, write, settle }) => {
        expect(client.options.intents.has(GatewayIntentBits.DirectMessages)).toBe(true);
        for (const channelId of ["direct", "direct-unlisted"]) {
          const message = write(`to ${channelId}`, { channelId });
          client.emit("messageCreate", message as OmitPartialGroupDMChannel<Message>);
        }
        await settle();
        expect(heard).toEqual(["to direct"]);
      });
    });

    it("receives missed ones once and in their order when a session begins", async () => {
      await withGateway(async ({ client, heard, write, begin, settle }) => {
        await begin();
        client.emit("messageCreate", write("told") as OmitPartialGroupDMChannel<Message>);
        await settle();
        write("missed 1");
        write("missed 2");
        await begin();
        expect(heard).toEqual(["told", "missed 1", "missed 2"]);
        await begin();
        expect(heard).toEqual(["told", "missed 1", "missed 2"]);
      });
    });

    it("receives what was written while the last message was on its way", async () => {
      jest.useFakeTimers();
      try {
        await withGateway(async ({ client, heard, write, begin, settle }) => {
          const slow = write("slow");
          write("missed");
          jest.setSystemTime(Date.now() + 5 * 60_000);
          client.emit("raw", { t: "MESSAGE_CREATE" }, 0);
          client.emit("messageCreate", slow as OmitPartialGroupDMChannel<Message>);
          await settle();
          await begin();
          expect(heard).toEqual(["slow", "missed"]);
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it("does not receive a message a second time when Discord tells of it late", async () => {
      await withGateway(async ({ client, heard, write, begin, settle }) => {
        const message = write("missed");
        await begin();
        client.emit("messageCreate", message as OmitPartialGroupDMChannel<Message>);
        await settle();
        expect(heard).toEqual(["missed"]);
      });
    });

    it("receives a message once when Discord repeats its event", async () => {
      await withGateway(async ({ client, heard, write, settle }) => {
        const message = write("told") as OmitPartialGroupDMChannel<Message>;
        client.emit("messageCreate", message);
        await settle();
        // The first message of a channel empties the cache in which discord.js would find it again.
        client.emit("messageCreate", message);
        await settle();
        expect(heard).toEqual(["told"]);
      });
    });

    it("asks for nothing when the session goes on", async () => {
      await withGateway(async ({ client, fetched, write, settle }) => {
        write("told later");
        client.emit("shardResume", 0, 1);
        await settle();
        expect(fetched).toEqual([]);
      });
    });

    it("leaves what was written before Core connected", async () => {
      await withGateway(async ({ heard, write, begin }) => {
        write("before Core", { ageMs: 30_000 });
        write("missed");
        await begin();
        expect(heard).toEqual(["missed"]);
      });
    });

    it("reads a direct channel that is listed, which the session does not name", async () => {
      await withGateway(async ({ client, heard, write, begin }) => {
        write("missed", { channelId: "direct" });
        client.channels.cache.delete("direct");
        await begin();
        expect(heard).toEqual(["missed"]);
      });
    });

    function directMessage(channel_id: string, content: string) {
      return {
        id: SnowflakeUtil.generate().toString(),
        channel_id,
        author: { id: "user", username: "user", discriminator: "0", avatar: null },
        content,
        timestamp: new Date().toISOString(),
        edited_timestamp: null,
        type: MessageType.Default,
        attachments: [],
        embeds: [],
        mentions: [],
        mention_roles: [],
      };
    }

    function deliver(client: Client, d: ReturnType<typeof directMessage>): void {
      const { actions } = client as unknown as {
        actions: { MessageCreate: { handle(data: object): void } };
      };
      // As discord.js handles what the gateway sends.
      client.emit("raw", { t: "MESSAGE_CREATE", d }, 0);
      actions.MessageCreate.handle(d);
    }

    it("receives direct messages before it knows their channel", async () => {
      await withGateway(async ({ client, heard, settle }) => {
        for (const channel_id of ["direct", "direct-unlisted"]) {
          for (const content of ["first", "second"]) {
            deliver(client, directMessage(channel_id, `${content} to ${channel_id}`));
          }
        }
        await settle();
        expect(heard).toEqual(["first to direct", "second to direct"]);
      });
    });

    async function readReply(client: Client, target: ReturnType<typeof directMessage>) {
      const channel = client.channels.cache.get("direct") as DMChannel;
      const reply = {
        ...directMessage("direct", "a reply"),
        type: MessageType.Reply,
        message_reference: { channel_id: channel.id, message_id: target.id },
        referenced_message: target,
      };
      spyOn(client.rest, "get").mockResolvedValueOnce([reply]);
      await channel.messages.fetch({ limit: 1, cache: false });
      return channel.messages.cache.get(target.id);
    }

    it("receives a gateway message once when a history reply already cached it", async () => {
      await withGateway(async ({ client, heard, settle }) => {
        deliver(client, directMessage("direct", "first"));
        await settle();
        const message = directMessage("direct", "from the gateway");
        const cached = await readReply(client, { ...message, content: "from history" });
        expect(cached?.content).toBe("from history");
        deliver(client, message);
        await settle();
        deliver(client, message);
        await settle();
        expect(heard).toEqual(["first", "from the gateway"]);
      });
    });

    it("binds a pending relay once when a history reply cached it without its nonce", async () => {
      await withGateway(async ({ adapter, client, heard, settle }) => {
        deliver(client, directMessage("direct", "first"));
        await settle();
        const { store } = adapter as unknown as { store: DiscordSurfaceStore };
        const nonce = "pending-relay";
        store.insertRelayMessage({
          nonce,
          channelId: "direct",
          sourcePlatform: "native",
          sourceThreadId: "web",
          sourceUserId: "owner",
          discordUserId: "user",
          mode: "steer",
          createdTs: Date.now(),
        });
        const target = directMessage("direct", "from the web");
        const message = { ...target, author: { ...target.author, id: "bot", bot: true } };
        const cached = await readReply(client, message);
        expect(cached?.nonce).toBeNull();
        const packet = { ...message, nonce };
        deliver(client, packet);
        await settle();
        deliver(client, packet);
        await settle();
        expect(heard).toEqual(["first", "from the web"]);
        expect(store.getRelayMessageByMessageId("direct", message.id)?.nonce).toBe(nonce);
      });
    });

    it("asks for a direct channel again when Discord does not answer once", async () => {
      await withGateway(async ({ client, heard, write, begin }) => {
        write("missed", { channelId: "direct" });
        client.channels.cache.delete("direct");
        spyOn(client.channels, "fetch").mockRejectedValueOnce(
          Object.assign(new Error("Bad gateway"), { status: 502 }),
        );
        await begin();
        expect(heard).toEqual(["missed"]);
      });
    });

    it("receives missed ones although a newer one comes before the session is ready", async () => {
      jest.useFakeTimers();
      try {
        await withGateway(async ({ client, heard, write, settle }) => {
          write("missed");
          jest.setSystemTime(Date.now() + 5 * 60_000);
          client.emit("raw", { t: "READY" }, 0);
          client.emit("messageCreate", write("told") as OmitPartialGroupDMChannel<Message>);
          client.emit("shardReady", 0, undefined);
          await settle();
          expect(heard).toEqual(["told", "missed"]);
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it.each(["the session begins without it", "it goes away in a session"])(
      "receives what a guild has missed when it comes back after %s",
      async (outage) => {
        jest.useFakeTimers();
        try {
          await withGateway(async ({ client, heard, write, begin, settle }) => {
            const channels = client.channels;
            const guild = { id: "g1", channels } as unknown as Guild;
            if (outage === "it goes away in a session") client.emit("guildUnavailable", guild);
            const guilds = new Set(["g1"]);
            client.emit("raw", { t: "READY" }, 0);
            client.emit("shardReady", 0, guilds);
            await settle();
            write("missed");
            jest.setSystemTime(Date.now() + 5 * 60_000);
            const direct = write("told", { channelId: "direct" });
            client.emit("messageCreate", direct as OmitPartialGroupDMChannel<Message>);
            await settle();
            expect(heard).toEqual(["told"]);

            client.emit("guildAvailable", guild);
            await settle();
            expect(heard).toEqual(["told", "missed"]);
            write("not told of");
            client.emit("guildAvailable", guild);
            await settle();
            expect(heard).toEqual(["told", "missed"]);
            await begin();
            expect(heard).toEqual(["told", "missed", "not told of"]);
          });
        } finally {
          jest.useRealTimers();
        }
      },
    );

    it("reads no channel that is not allowed", async () => {
      await withGateway(async ({ heard, fetched, write, begin }) => {
        write("private", { channelId: "forbidden" });
        await begin();
        expect(fetched).toEqual([]);
        expect(heard).toEqual([]);
      });
    });

    it("reads only the newest messages of a channel", async () => {
      await withGateway(async ({ heard, write, begin }) => {
        for (let index = 0; index < 120; index += 1) write(`missed ${index}`);
        await begin();
        expect(heard).toHaveLength(100);
        expect(heard[0]).toBe("missed 20");
      });
    });

    it("receives those of a channel although others cannot be read", async () => {
      await withGateway(async ({ config, client, heard, write, begin }) => {
        const broken = ["c2", "c3", "c4", "c5"];
        config.surface.discord.allowedChannelIds.push(...broken);
        client.channels.cache.delete("c1");
        for (const channelId of broken) {
          write("missed there", { channelId });
          const channel = client.channels.cache.get(channelId) as TextChannel;
          spyOn(channel.messages, "fetch").mockRejectedValue(new TypeError("unexpected answer"));
        }
        write("missed");
        await begin();
        expect(heard).toEqual(["missed"]);
      });
    });

    it("names those that it could not publish before it disconnects", async () => {
      await withGateway(async ({ adapter, client, write }) => {
        const { logger } = adapter as unknown as { logger: Logger };
        const logged = spyOn(logger, "warn").mockImplementation(() => undefined);
        const released = Promise.withResolvers<void>();
        await adapter.subscribe(() => released.promise);
        const message = write("told");
        client.emit("messageCreate", message as OmitPartialGroupDMChannel<Message>);

        await adapter.disconnect();
        released.resolve();

        expect(logged).toHaveBeenCalledWith(
          "disconnecting before every Discord event was published",
          { openCount: 1, messageIds: [message.id] },
        );
      });
    });

    it.each([30, 0])(
      "names them before a caller gives up that waits for %i ms",
      async (deadlineMs) => {
        await withGateway(async ({ adapter, client, write }) => {
          const { logger } = adapter as unknown as { logger: Logger };
          const logged = spyOn(logger, "warn").mockImplementation(() => undefined);
          const released = Promise.withResolvers<void>();
          await adapter.subscribe(() => released.promise);
          const message = write("told");
          client.emit("messageCreate", message as OmitPartialGroupDMChannel<Message>);

          jest.useFakeTimers();
          try {
            const disconnected = adapter.disconnect({ deadlineMs });
            expect(logged).toHaveBeenCalledWith(
              "disconnecting before every Discord event was published",
              { openCount: 1, messageIds: [message.id] },
            );
            released.resolve();
            await disconnected;
          } finally {
            jest.useRealTimers();
          }
        });
      },
    );

    it("names them although the gateway connection does not close", async () => {
      await withGateway(async ({ adapter, client, write }) => {
        const { logger } = adapter as unknown as { logger: Logger };
        const named = Promise.withResolvers<unknown>();
        spyOn(logger, "warn").mockImplementation((_, context) => named.resolve(context));
        const released = Promise.withResolvers<void>();
        const closed = Promise.withResolvers<void>();
        spyOn(client, "destroy").mockReturnValue(closed.promise);
        await adapter.subscribe(() => released.promise);
        const message = write("told");
        client.emit("messageCreate", message as OmitPartialGroupDMChannel<Message>);

        const disconnected = adapter.disconnect();
        expect(await named.promise).toEqual({ openCount: 1, messageIds: [message.id] });
        closed.resolve();
        released.resolve();
        await disconnected;
      });
    });

    it("asks again when Discord does not answer once", async () => {
      await withGateway(async ({ client, heard, write, begin }) => {
        write("missed");
        const channel = client.channels.cache.get("c1") as TextChannel;
        spyOn(channel.messages, "fetch").mockRejectedValueOnce(
          Object.assign(new Error("Bad gateway"), { status: 502 }),
        );
        await begin();
        expect(heard).toEqual(["missed"]);
      });
    });
  });

  it("logs each different core-config error once", async () => {
    let message = "YAML parse error at line 3";
    const adapter = createTestDiscordAdapter({
      getConfig: async () => {
        throw new Error(message);
      },
    });
    const { logger } = adapter as unknown as { logger: Logger };
    const logged = spyOn(logger, "warn").mockImplementation(() => undefined);

    await adapter.refreshCoreConfig();
    await adapter.refreshCoreConfig();
    message = "surface.discord.outputMode: invalid option";
    await adapter.refreshCoreConfig();

    expect(logged.mock.calls.map((call) => call[1])).toEqual([
      expect.objectContaining({ error: expect.stringContaining("YAML parse error at line 3") }),
      expect.objectContaining({ error: expect.stringContaining(message) }),
    ]);
  });
});

describe("DiscordAdapter.refreshCoreConfig", () => {
  it("keeps output preparation on the current config snapshot until an explicit refresh", async () => {
    const previousConfig = testConfigWithStatusMessage("previous presence");
    const changedConfig = testConfigWithStatusMessage("changed presence");
    let cfg = previousConfig;
    let configReads = 0;
    let channelFetches = 0;
    const providerMutations: Array<{ readonly operation: string; readonly value?: unknown }> = [];
    const adapter = createTestDiscordAdapter({
      getConfig: async () => {
        configReads += 1;
        return cfg;
      },
    });
    const internals = adapter as unknown as {
      client: unknown;
      cfg: CoreConfig;
      appliedStatusMessage: string | null | undefined;
    };
    internals.client = {
      user: {
        setPresence(value: unknown) {
          providerMutations.push({ operation: "setPresence", value });
        },
      },
      channels: {
        fetch: async () => {
          channelFetches += 1;
          const restoredMessage = {
            id: "restored-output",
            channelId: "c1",
            attachments: new Map(),
            edit: async (value: unknown) => {
              providerMutations.push({ operation: "edit", value });
              return restoredMessage;
            },
            reply: async (value: unknown) => {
              providerMutations.push({ operation: "reply", value });
              return restoredMessage;
            },
            delete: async () => {
              providerMutations.push({ operation: "delete" });
            },
          };
          return {
            send: async (value: unknown) => {
              providerMutations.push({ operation: "send", value });
              return restoredMessage;
            },
            messages: { fetch: async () => restoredMessage },
          };
        },
      },
    };
    internals.cfg = previousConfig;
    internals.appliedStatusMessage = "previous presence";
    cfg = changedConfig;

    const normal = await adapter.startOutput({ platform: "discord", channelId: "c1" });
    expect(normal.status).toBe("ok");
    expect(configReads).toBe(0);
    expect(channelFetches).toBe(0);
    expect(providerMutations).toEqual([]);

    await adapter.refreshCoreConfig();
    expect(configReads).toBe(1);
    expect(providerMutations).toEqual([
      {
        operation: "setPresence",
        value: {
          activities: [
            {
              name: "changed presence",
              state: "changed presence",
              type: ActivityType.Custom,
            },
          ],
          status: "online",
        },
      },
    ]);
  });

  it("applies, changes, and clears configured presence", async () => {
    let cfg = testConfigWithStatusMessage("reading threads");
    const presenceCalls: unknown[] = [];
    const adapter = createTestDiscordAdapter({
      getConfig: async () => cfg,
    });
    (
      adapter as unknown as {
        client: {
          user: {
            setPresence(options: unknown): void;
          };
        } | null;
      }
    ).client = {
      user: {
        setPresence(options: unknown) {
          presenceCalls.push(options);
        },
      },
    };

    await adapter.refreshCoreConfig();
    cfg = testConfigWithStatusMessage("summarizing threads");
    await adapter.refreshCoreConfig();
    cfg = testConfigWithStatusMessage();
    await adapter.refreshCoreConfig();

    expect(presenceCalls).toEqual([
      {
        activities: [
          {
            name: "reading threads",
            state: "reading threads",
            type: ActivityType.Custom,
          },
        ],
        status: "online",
      },
      {
        activities: [
          {
            name: "summarizing threads",
            state: "summarizing threads",
            type: ActivityType.Custom,
          },
        ],
        status: "online",
      },
      { activities: [], status: "online" },
    ]);
  });
});

it("preserves idle presence when the configured status message changes", async () => {
  jest.useFakeTimers();
  let cfg = testConfigWithStatusMessage("reading threads");
  const calls: unknown[] = [];
  const adapter = createTestDiscordAdapter({ getConfig: async () => cfg });
  (adapter as unknown as { client: unknown }).client = {
    user: { setPresence: (presence: unknown) => calls.push(presence) },
  };
  try {
    await adapter.refreshCoreConfig();
    adapter.presence.start();
    jest.advanceTimersByTime(600_000);
    await Promise.resolve();
    expect(calls.at(-1)).toMatchObject({ status: "idle" });
    cfg = testConfigWithStatusMessage("summarizing threads");
    await adapter.refreshCoreConfig();
    expect(calls.at(-1)).toMatchObject({
      status: "idle",
      activities: [{ state: "summarizing threads" }],
    });
    adapter.presence.requestStarted("delivery");
    await Promise.resolve();
    expect(calls.at(-1)).toMatchObject({
      status: "online",
      activities: [{ state: "summarizing threads" }],
    });
  } finally {
    adapter.presence.stop();
    jest.useRealTimers();
  }
});

describe("DiscordAdapter message writes by id", () => {
  const ref = { platform: "discord", channelId: "c1", messageId: "m1" } as const;

  it("deletes by id without reading the message first", async () => {
    const calls: string[] = [];
    const adapter = createTestDiscordAdapter();
    (adapter as unknown as { client: unknown }).client = {
      channels: {
        fetch: async () => ({
          messages: {
            fetch: async () => {
              calls.push("fetch");
              throw new Error("unexpected message read");
            },
            delete: async (messageId: string) => {
              calls.push(`delete:${messageId}`);
            },
          },
        }),
      },
    };

    const result = await adapter.deleteMsg(ref);

    expect(result.status).toBe("ok");
    expect(calls).toEqual(["delete:m1"]);
  });

  it.each(["delete", "send"])(
    "stops a relay %s when repair expires during channel lookup",
    async (operation) => {
      let mayWrite = true;
      const writes: string[] = [];
      const adapter = createTestDiscordAdapter();
      (adapter as unknown as { client: unknown }).client = {
        channels: {
          fetch: async () => {
            mayWrite = false;
            return {
              messages: { delete: async (id: string) => writes.push(id) },
              send: async () => writes.push("notice"),
            };
          },
        },
      };
      const mayStillWrite = () => mayWrite;
      const result =
        operation === "delete"
          ? await adapter.deleteMsg(ref, mayStillWrite)
          : await adapter.sendMsg(
              ref,
              { text: "It failed.", style: "plain" },
              { cardKey: "failed", mayStillWrite },
            );
      expect(mayWrite).toBe(false);
      expect(writes).toEqual([]);
      expect(result.isErr()).toBe(true);
    },
  );

  it("adds a reaction by id without reading the message first", async () => {
    const calls: string[] = [];
    const adapter = createTestDiscordAdapter();
    (adapter as unknown as { client: unknown }).client = {
      channels: {
        fetch: async () => ({
          messages: {
            fetch: async () => {
              calls.push("fetch");
              throw new Error("unexpected message read");
            },
            react: async (messageId: string, emoji: string) => {
              calls.push(`react:${messageId}:${emoji}`);
            },
          },
        }),
      },
    };

    const result = await adapter.addReaction(ref, "👀");

    expect(result.status).toBe("ok");
    expect(calls).toEqual(["react:m1:👀"]);
  });

  it.each([
    ["deleteMsg", (adapter: DiscordAdapter) => adapter.deleteMsg(ref)],
    ["addReaction", (adapter: DiscordAdapter) => adapter.addReaction(ref, "👀")],
  ])("classifies a missing message in %s", async (_operation, write) => {
    const missing = async () => {
      throw Object.assign(new Error("Unknown Message"), { code: 10_008, status: 404 });
    };
    const adapter = createTestDiscordAdapter();
    (adapter as unknown as { client: unknown }).client = {
      channels: { fetch: async () => ({ messages: { delete: missing, react: missing } }) },
    };

    const result = await write(adapter);

    if (result.status === "ok") throw new Error("expected a missing message failure");
    expect(result.error).toBeInstanceOf(SurfaceMessageNotFound);
  });
});

describe("DiscordAdapter reactions", () => {
  it("removes a reaction through a cache-backed message read", async () => {
    const fetchCalls: unknown[] = [];
    const removed: string[] = [];
    const adapter = createTestDiscordAdapter();
    (adapter as unknown as { client: unknown }).client = {
      channels: {
        fetch: async () => ({
          messages: {
            fetch: async (input: unknown) => {
              fetchCalls.push(input);
              return {
                reactions: {
                  resolve: (emoji: string) =>
                    emoji === "👀" ? { remove: async () => void removed.push(emoji) } : null,
                },
              };
            },
          },
        }),
      },
    };
    const ref = { platform: "discord", channelId: "c1", messageId: "m1" } as const;

    const present = await adapter.removeReaction(ref, "👀");
    const absent = await adapter.removeReaction(ref, "✅");

    expect(present.status).toBe("ok");
    expect(absent.status).toBe("ok");
    expect(fetchCalls).toEqual([
      { message: "m1" },
      { message: "m1" },
      { message: "m1", force: true },
    ]);
    expect(removed).toEqual(["👀"]);
  });

  it("removes a reaction it added before the gateway updated the cached message", async () => {
    const client = new Client({ intents: [] });
    // discord.js keeps these constructors private; the test needs a real cached message.
    const DMChannelConstructor = DMChannel as unknown as new (
      client: Client,
      data: { id: string; type: number },
    ) => DMChannel;
    const channel = new DMChannelConstructor(client, { id: "100000000000000001", type: 1 });
    const messageCache = channel.messages as unknown as { _add(data: unknown): unknown };
    const author = {
      id: "100000000000000003",
      username: "user",
      discriminator: "0",
      avatar: null,
    };
    const messageData = (reactions: unknown[]) => ({
      id: "100000000000000002",
      channel_id: channel.id,
      type: 0,
      content: "hello",
      author,
      timestamp: new Date(0).toISOString(),
      edited_timestamp: null,
      embeds: [],
      attachments: [],
      mentions: [],
      mention_roles: [],
      pinned: false,
      tts: false,
      reactions,
    });
    const userCache = client.users as unknown as { _add(data: unknown): typeof client.user };
    client.user = userCache._add({
      id: "100000000000000004",
      username: "bot",
      discriminator: "0",
      avatar: null,
      bot: true,
    });
    messageCache._add(messageData([]));
    let reacted = false;
    const deletes: string[] = [];
    client.rest.put = async () => {
      reacted = true;
    };
    client.rest.get = async () =>
      messageData(
        reacted
          ? [
              {
                emoji: { id: null, name: "👀" },
                count: 1,
                count_details: { normal: 1, burst: 0 },
                me: true,
                me_burst: false,
              },
            ]
          : [],
      );
    client.rest.delete = async (route: string) => {
      deletes.push(route);
    };
    const adapter = createTestDiscordAdapter();
    (adapter as unknown as { client: unknown }).client = {
      channels: { fetch: async () => channel },
    };
    const ref = {
      platform: "discord",
      channelId: channel.id,
      messageId: "100000000000000002",
    } as const;

    expect((await adapter.addReaction(ref, "👀")).status).toBe("ok");
    expect((await adapter.removeReaction(ref, "👀")).status).toBe("ok");

    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toContain("/reactions/");
  });
});

describe("DiscordAdapter.editMsg", () => {
  it("reports an edit as unavailable when the client is destroyed before it is done", async () => {
    const client = new Client({ intents: [] });
    client.token = "token";
    client.rest.setToken("token");
    const adapter = createTestDiscordAdapter();
    (adapter as unknown as { client: unknown }).client = {
      user: { id: "bot" },
      channels: {
        fetch: async () => {
          await client.destroy();
          return { messages: { fetch: () => client.rest.get("/channels/c1/messages/m1") } };
        },
      },
    };

    const edited = await adapter.editMsg(
      { platform: "discord", channelId: "c1", messageId: "m1" },
      { text: "Question interrupted" },
    );

    expect(edited.isErr() && edited.error).toBeInstanceOf(SurfaceUnavailable);
  });

  it("replaces only the embed description for single-embed bot messages", async () => {
    const editCalls: Array<Record<string, unknown>> = [];
    const fetchCalls: unknown[] = [];
    const message = {
      author: { id: "bot" },
      embeds: [
        {
          toJSON: () => ({
            title: "keep-title",
            description: "old-description",
            fields: [{ name: "field-1", value: "value-1" }],
            footer: { text: "keep-footer" },
          }),
        },
      ],
      edit: async (options: Record<string, unknown>) => {
        editCalls.push(options);
      },
    } as unknown as Message;

    const adapter = createTestDiscordAdapter();
    (adapter as unknown as { client: unknown }).client = {
      user: { id: "bot" },
      channels: {
        fetch: async () => ({
          messages: {
            fetch: async (options: unknown) => {
              fetchCalls.push(options);
              return message;
            },
          },
        }),
      },
    };

    await adapter.editMsg(
      { platform: "discord", channelId: "c1", messageId: "m1" },
      { text: "new-description", accentColor: 0x57f287 },
    );

    expect(editCalls).toHaveLength(1);
    expect(fetchCalls).toEqual([{ message: "m1" }]);
    expect(editCalls[0]?.content).toBeUndefined();

    const embeds = editCalls[0]?.embeds as Array<{ toJSON(): Record<string, unknown> }> | undefined;
    expect(embeds).toHaveLength(1);

    const edited = embeds?.[0]?.toJSON();
    expect(edited?.title).toBe("keep-title");
    expect(edited?.description).toBe("new-description");
    expect(edited?.color).toBe(0x57f287);
    expect(edited?.fields).toEqual([{ name: "field-1", value: "value-1" }]);
    expect(edited?.footer).toEqual({ text: "keep-footer" });
  });

  it("clears existing attachments when an edit supplies an empty attachment list", async () => {
    const editCalls: Array<Record<string, unknown>> = [];
    const message = {
      author: { id: "bot" },
      embeds: [
        {
          toJSON: () => ({ description: "old-description" }),
        },
      ],
      edit: async (options: Record<string, unknown>) => {
        editCalls.push(options);
      },
    } as unknown as Message;

    const adapter = createTestDiscordAdapter();
    (adapter as unknown as { client: unknown }).client = {
      user: { id: "bot" },
      channels: {
        fetch: async () => ({
          messages: {
            fetch: async () => message,
          },
        }),
      },
    };

    await adapter.editMsg(
      { platform: "discord", channelId: "c1", messageId: "m1" },
      { text: "new-description", attachments: [] },
    );

    expect(editCalls).toHaveLength(1);
    expect(editCalls[0]?.attachments).toEqual([]);
    expect(editCalls[0]?.files).toEqual([]);
  });

  it("rejects embed text past the description limit", async () => {
    const editCalls: unknown[] = [];
    const message = {
      author: { id: "bot" },
      embeds: [{ toJSON: () => ({ description: "old-description" }) }],
      edit: async (options: unknown) => {
        editCalls.push(options);
      },
    } as unknown as Message;
    const adapter = createTestDiscordAdapter();
    (adapter as unknown as { client: unknown }).client = {
      user: { id: "bot" },
      channels: { fetch: async () => ({ messages: { fetch: async () => message } }) },
    };

    const result = await adapter.editMsg(
      { platform: "discord", channelId: "c1", messageId: "m1" },
      { text: "x".repeat(4097) },
    );

    expect(result.status).toBe("error");
    if (result.status === "ok") throw new Error("expected oversized embed failure");
    expect(result.error).toBeInstanceOf(SurfaceInvalidInput);
    expect(result.error).toMatchObject({ operation: "edit-message", field: "content.text" });
    expect(editCalls).toEqual([]);
  });

  it("fails for non-bot-authored messages", async () => {
    const message = {
      author: { id: "user" },
      embeds: [],
      edit: async () => undefined,
    } as unknown as Message;

    const adapter = createTestDiscordAdapter();
    (adapter as unknown as { client: unknown }).client = {
      user: { id: "bot" },
      channels: {
        fetch: async () => ({
          messages: {
            fetch: async () => message,
          },
        }),
      },
    };

    const result = await adapter.editMsg(
      { platform: "discord", channelId: "c1", messageId: "m1" },
      { text: "updated" },
    );
    expect(result.status).toBe("error");
    if (result.status === "ok") throw new Error("expected edit failure");
    expect(result.error).toBeInstanceOf(SurfacePermissionDenied);
    expect(result.error.message).toContain("authored by the Lilac Discord bot");
  });

  it("edits content when a bot message has visible content plus one embed", async () => {
    const editCalls: Array<Record<string, unknown>> = [];
    const message = {
      author: { id: "bot" },
      content: "old content",
      embeds: [
        {
          toJSON: () => ({
            title: "preview-title",
            description: "preview-description",
          }),
        },
      ],
      edit: async (options: Record<string, unknown>) => {
        editCalls.push(options);
      },
    } as unknown as Message;

    const adapter = createTestDiscordAdapter();
    (adapter as unknown as { client: unknown }).client = {
      user: { id: "bot" },
      channels: {
        fetch: async () => ({
          messages: {
            fetch: async () => message,
          },
        }),
      },
    };

    await adapter.editMsg(
      { platform: "discord", channelId: "c1", messageId: "m1" },
      { text: "new content" },
    );

    expect(editCalls).toHaveLength(1);
    expect(editCalls[0]?.content).toBe("new content");
    expect(editCalls[0]?.embeds).toBeUndefined();
  });
});
