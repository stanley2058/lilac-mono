import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DiscordSurfaceStore } from "../src/discord-surface-store";

describe("discord surface store message relations", () => {
  it("orders sessions by messages rather than metadata refreshes", () => {
    const store = new DiscordSurfaceStore(":memory:");
    for (const [channelId, ts, updatedTs] of [
      ["older", 100, 900],
      ["newer", 200, 300],
    ] as const) {
      store.upsertSession({ channelId, type: "thread", updatedTs });
      store.upsertMessageRelation({
        channelId,
        messageId: channelId,
        authorId: "user",
        ts,
        isChat: true,
        updatedTs,
      });
    }
    expect(
      store.listSessions().map((session) => [session.channel_id, session.activity_ts]),
    ).toEqual([
      ["newer", 200],
      ["older", 100],
    ]);
    store.close();
  });
  it("goes on when a write fails", () => {
    const store = new DiscordSurfaceStore(":memory:");
    const { db } = store as unknown as { db: Database };
    db.run("DROP TABLE discord_user_names");
    store.upsertUserName({ userId: "user", username: "user", updatedTs: 1 });
    store.upsertChannelName({ channelId: "channel", name: "general", updatedTs: 1 });
    expect(store.getChannelName("channel")?.name).toBe("general");
    store.close();
  });
  it("keeps the id of a name that cannot be read", () => {
    const store = new DiscordSurfaceStore(":memory:");
    const { db } = store as unknown as { db: Database };
    for (const table of [
      "discord_user_names",
      "discord_user_ids_by_username",
      "discord_channel_names",
    ])
      db.run(`DROP TABLE ${table}`);
    expect(store.getUserName("user")).toBeNull();
    expect(store.getUserIdByUsername("name")).toBeNull();
    expect(store.getChannelName("channel")).toBeNull();
    store.close();
  });

  it("upgrades a relay store without inventing fingerprints for old rows", () => {
    const directory = mkdtempSync(join(tmpdir(), "lilac-old-relays-"));
    const file = join(directory, "discord-surface.db");
    try {
      new DiscordSurfaceStore(file).close();
      const old = new Database(file);
      old.run("DROP INDEX idx_discord_relay_messages_pending");
      old.run("ALTER TABLE discord_relay_messages DROP COLUMN post_hash");
      old.run(`INSERT INTO discord_relay_messages VALUES
        ('old', 'channel', 'message', 'native', 'web', 'owner', 'user', 'steer', 1)`);
      old.close();
      const reopened = new DiscordSurfaceStore(file);
      expect(reopened.getRelayMessageByMessageId("channel", "message")).toMatchObject({
        nonce: "old",
        post_hash: null,
      });
      reopened.close();
    } finally {
      rmSync(directory, { recursive: true });
    }
  });

  it("matches a pending relay to its reply target until Discord confirms its id", () => {
    const store = new DiscordSurfaceStore(":memory:");
    const post = { content: "question", replyToMessageId: "parent" };
    const relay = {
      channelId: "channel",
      sourcePlatform: "native",
      sourceThreadId: "web",
      sourceUserId: "owner",
      discordUserId: "user",
      mode: "steer",
      createdTs: 1,
    };
    store.insertRelayMessage({ ...relay, nonce: "old" });
    store.insertRelayMessage({ ...relay, nonce: "new", post });
    expect(store.findPendingRelayForHistory("channel", 2, { content: "question" })).toBeNull();
    expect(store.findPendingRelayForHistory("channel", 2, post)?.nonce).toBe("new");
    store.bindRelayMessage({ nonce: "new", channelId: "channel", messageId: "relay", ts: 3 });
    expect(store.findPendingRelayForHistory("channel", 2, post)).toBeNull();
    store.close();
  });

  it("binds a relay at the next read of its message after a refused write", () => {
    const store = new DiscordSurfaceStore(":memory:");
    const { db } = store as unknown as { db: Database };
    store.insertRelayMessage({
      nonce: "nonce",
      channelId: "channel",
      sourcePlatform: "native",
      sourceThreadId: "web",
      sourceUserId: "owner",
      discordUserId: "user",
      mode: "steer",
      createdTs: 1,
    });
    const bind = () =>
      store.bindRelayMessage({ nonce: "nonce", channelId: "channel", messageId: "relay", ts: 2 });
    for (const write of ["INSERT ON discord_relay_refs", "UPDATE ON discord_relay_messages"]) {
      db.run(
        `CREATE TRIGGER refuse BEFORE ${write} BEGIN SELECT RAISE(ABORT, 'database is full'); END`,
      );
      bind();
      expect(store.getRelayMessageByNonce("nonce")?.message_id).toBeNull();
      db.run("DROP TRIGGER refuse");
    }
    bind();
    expect(store.getRelayMessageByMessageId("channel", "relay")?.nonce).toBe("nonce");
    expect(store.listRelaySourcesForChannel("channel")).toHaveLength(1);

    db.run("DROP TABLE discord_relay_refs");
    store.insertRelayRef({
      channelId: "channel",
      messageId: "output",
      nonce: "nonce",
      kind: "output",
      ts: 3,
    });
    store.close();
  });
  it("stores and reads relation metadata", () => {
    const store = new DiscordSurfaceStore(":memory:");

    store.upsertMessageRelation({
      channelId: "c1",
      messageId: "100",
      guildId: "g1",
      authorId: "u1",
      authorName: "alice",
      ts: 100,
      isChat: true,
      updatedTs: 1000,
    });

    store.upsertMessageRelation({
      channelId: "c1",
      messageId: "101",
      guildId: "g1",
      authorId: "u1",
      authorName: "alice",
      ts: 200,
      isChat: true,
      replyToChannelId: "c1",
      replyToMessageId: "100",
      updatedTs: 1001,
    });

    const row = store.getMessageRelation("c1", "101");
    expect(row?.reply_to_message_id).toBe("100");
    expect(row?.author_name).toBe("alice");
    expect(row?.is_chat).toBe(1);

    const list = store.listMessageRelationsBeforeOrAt({
      channelId: "c1",
      messageId: "101",
      limit: 10,
    });

    expect(list.map((m) => m.message_id)).toEqual(["100", "101"]);

    store.close();
  });

  it("marks relation rows deleted", () => {
    const store = new DiscordSurfaceStore(":memory:");

    store.upsertMessageRelation({
      channelId: "c1",
      messageId: "200",
      authorId: "u2",
      ts: 300,
      isChat: true,
      updatedTs: 2000,
    });

    store.markMessageRelationDeleted({
      channelId: "c1",
      messageId: "200",
      updatedTs: 2001,
    });

    const row = store.getMessageRelation("c1", "200");
    expect(row?.deleted).toBe(1);
    expect(row?.updated_ts).toBe(2001);

    const list = store.listMessageRelationsBeforeOrAt({
      channelId: "c1",
      messageId: "200",
      limit: 10,
    });
    expect(list).toEqual([]);

    store.close();
  });

  it("keeps a deleted relation deleted when an older read of the message is stored", () => {
    const store = new DiscordSurfaceStore(":memory:");
    const relation = (messageId: string, authorId: string, ts: number) => ({
      channelId: "c1",
      messageId,
      authorId,
      ts,
      isChat: true,
      updatedTs: ts,
    });
    store.upsertMessageRelation(relation("100", "u1", 100));
    store.upsertMessageRelation(relation("200", "u2", 200));
    store.upsertMessageRelation(relation("300", "u1", 300));

    store.markMessageRelationDeleted({ channelId: "c1", messageId: "200", updatedTs: 400 });
    store.upsertMessageRelation(relation("200", "u2", 200));

    expect(
      store
        .listMessageRelationsBeforeOrAt({ channelId: "c1", messageId: "300", limit: 10 })
        .map((row) => row.message_id),
    ).toEqual(["100", "300"]);
    store.close();
  });
});

describe("discord surface store relays", () => {
  const relay = {
    nonce: "nonce-1",
    channelId: "c1",
    sourcePlatform: "native",
    sourceThreadId: "web",
    sourceUserId: "owner",
    discordUserId: "d-owner",
    mode: "steer",
    createdTs: 1,
  };

  it("binds a relay to its message once", () => {
    const store = new DiscordSurfaceStore(":memory:");

    store.insertRelayMessage(relay);
    expect(store.getRelayMessageByNonce("nonce-1")).toMatchObject({ message_id: null });
    store.bindRelayMessage({ nonce: "nonce-1", channelId: "c1", messageId: "m1", ts: 2 });
    store.bindRelayMessage({ nonce: "nonce-1", channelId: "c1", messageId: "m2", ts: 3 });

    expect(store.getRelayMessageByNonce("nonce-1")).toMatchObject({
      message_id: "m1",
      source_thread_id: "web",
    });
    expect(store.getRelayMessageByMessageId("c1", "m1")).toMatchObject({ nonce: "nonce-1" });
    expect(store.getRelayMessageByMessageId("c1", "m2")).toBeNull();
    store.close();
  });

  it("lists a channel's relay sources from its relay and output refs", () => {
    const store = new DiscordSurfaceStore(":memory:");
    store.insertRelayMessage(relay);
    store.insertRelayMessage({ ...relay, nonce: "nonce-2", channelId: "c2", sourceThreadId: "t2" });
    store.bindRelayMessage({ nonce: "nonce-1", channelId: "c1", messageId: "m1", ts: 2 });
    store.insertRelayRef({
      channelId: "c1",
      messageId: "out",
      nonce: "nonce-1",
      kind: "output",
      ts: 3,
    });

    expect(store.listRelaySourcesForChannel("c1")).toEqual([
      { source_platform: "native", source_thread_id: "web", source_user_id: "owner" },
    ]);
    expect(store.listRelaySourcesForChannel("c2")).toEqual([]);
    store.close();
  });
});
