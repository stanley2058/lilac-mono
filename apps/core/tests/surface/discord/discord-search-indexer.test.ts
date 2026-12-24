import { describe, expect, it } from "bun:test";
import { parseCoreConfigV1ToUniversal, type CoreConfig } from "@stanley2058/lilac-utils";

import type { AdapterEventHandler } from "@stanley2058/lilac-surface-contracts/adapter";
import type { AdapterEvent } from "@stanley2058/lilac-surface-contracts/events";
import { startDiscordSearchIndexer } from "../../../src/surface/discord/discord-search-indexer";
import type {
  DiscordSearchIndexedMessage,
  DiscordSearchMessageMutation,
} from "@stanley2058/lilac-discord-store/discord-search-store";
import type { SurfaceMessage } from "@stanley2058/lilac-surface-contracts/types";

class FakeAdapter {
  handler: AdapterEventHandler | null = null;

  async subscribe(handler: AdapterEventHandler) {
    this.handler = handler;
    return { stop: async () => {} };
  }
}

function testConfig(): CoreConfig {
  return parseCoreConfigV1ToUniversal({
    surface: {
      discord: {
        botName: "lilac",
        allowedChannelIds: ["c1"],
      },
      router: {
        defaultMode: "mention",
        sessionModes: {},
      },
    },
  });
}

function discordMessage(): SurfaceMessage {
  return {
    ref: { platform: "discord", channelId: "c1", messageId: "m1" },
    session: { platform: "discord", channelId: "c1", guildId: "g1" },
    userId: "u1",
    text: "hello",
    ts: 1,
  };
}

function indexedMessage(text: string): DiscordSearchIndexedMessage {
  return {
    ref: { platform: "discord", channelId: "c1", messageId: "m1" },
    session: { platform: "discord", channelId: "c1", guildId: "g1" },
    userId: "u1",
    text,
    ts: 1,
    deleted: false,
    updatedTs: 1,
    attachments: [],
  };
}

type DirtyInput =
  | { channelId: string; kind: "topology" }
  | { channelId: string; kind: "content"; messageId: string };

describe("discord search indexer", () => {
  it("marks creates topology-dirty without waiting for materialization", async () => {
    const adapter = new FakeAdapter();
    const cfg = testConfig();
    const createdMessages: SurfaceMessage[] = [];
    const dirties: DirtyInput[] = [];

    await startDiscordSearchIndexer({
      eventSource: adapter,
      search: {
        async onMessageCreated(message) {
          createdMessages.push(message);
        },
        onMessageUpdated() {
          return null;
        },
        onMessageDeleted() {},
      },
      getConfig: async () => cfg,
      materializer: {
        markDirty(input) {
          dirties.push(input);
        },
      },
    });

    const evt: AdapterEvent = {
      type: "adapter.message.created",
      platform: "discord",
      ts: 1,
      message: discordMessage(),
    };

    await adapter.handler?.(evt);

    expect(createdMessages).toHaveLength(1);
    expect(dirties).toEqual([{ channelId: "c1", kind: "topology" }]);
  });

  it("classifies ordinary, structural and duplicate edits", async () => {
    const adapter = new FakeAdapter();
    const dirties: DirtyInput[] = [];
    const before = indexedMessage("partial reply");
    const after = { ...before, text: "final reply", editedTs: 2, updatedTs: 2 };
    let mutation: DiscordSearchMessageMutation = { before, after, changed: true };

    await startDiscordSearchIndexer({
      eventSource: adapter,
      search: {
        async onMessageCreated() {},
        onMessageUpdated() {
          return mutation;
        },
        onMessageDeleted() {},
      },
      getConfig: async () => testConfig(),
      materializer: {
        markDirty(input) {
          dirties.push(input);
        },
      },
    });

    await adapter.handler?.({
      type: "adapter.message.updated",
      platform: "discord",
      ts: 2,
      message: { ...discordMessage(), text: "final reply", editedTs: 2 },
    });

    expect(dirties).toEqual([{ channelId: "c1", messageId: "m1", kind: "content" }]);

    dirties.length = 0;
    const divider = "[LILAC_SESSION_DIVIDER]";
    const structuralEdit: AdapterEvent = {
      type: "adapter.message.updated",
      platform: "discord",
      ts: 2,
      message: { ...discordMessage(), text: divider },
    };
    mutation = { before, after: { ...before, text: divider, updatedTs: 2 }, changed: true };
    await adapter.handler?.(structuralEdit);
    mutation = { before, after: before, changed: false };
    await adapter.handler?.(structuralEdit);

    expect(dirties).toEqual([{ channelId: "c1", kind: "topology" }]);
  });
});
