import { describe, expect, it } from "bun:test";

import {
  toBusEvtAdapterMessage,
  toBusEvtAdapterMessageDeleted,
  toBusEvtAdapterReaction,
} from "../../../src/surface/bridge/adapter-event-projection";
import type { AdapterEvent } from "@stanley2058/lilac-surface-contracts/events";

type MessageCreatedEvent = Extract<AdapterEvent, { type: "adapter.message.created" }>;
type MessageUpdatedEvent = Extract<AdapterEvent, { type: "adapter.message.updated" }>;
type MessageDeletedEvent = Extract<AdapterEvent, { type: "adapter.message.deleted" }>;
type ReactionAddedEvent = Extract<AdapterEvent, { type: "adapter.reaction.added" }>;
type ReactionRemovedEvent = Extract<AdapterEvent, { type: "adapter.reaction.removed" }>;

const discordMessage = {
  ref: { platform: "discord", channelId: "channel-1", messageId: "message-1" },
  session: { platform: "discord", channelId: "channel-1", guildId: "guild-1" },
  userId: "user-1",
  userName: "Alice",
  text: "hello",
  ts: 1_700_000_000_001,
  raw: { discord: { mentionsBot: false } },
} satisfies MessageCreatedEvent["message"];

const githubMessage = {
  ref: { platform: "github", channelId: "owner/repo#1", messageId: "42" },
  session: { platform: "github", channelId: "owner/repo#1" },
  userId: "octocat",
  userName: "Octocat",
  text: "github hello",
  ts: 1_700_000_000_501,
  raw: { github: { issueNumber: 1 } },
} satisfies MessageCreatedEvent["message"];

describe("adapter event bus projection", () => {
  it("preserves the literal Discord payload fixtures", () => {
    const created = {
      type: "adapter.message.created",
      platform: "discord",
      ts: 1_700_000_000_099,
      message: discordMessage,
      channelName: "general",
    } satisfies MessageCreatedEvent;
    const updated = {
      type: "adapter.message.updated",
      platform: "discord",
      ts: 1_700_000_000_199,
      message: { ...discordMessage, text: "hello edited", ts: 1_700_000_000_101 },
      channelName: "general",
    } satisfies MessageUpdatedEvent;
    const deleted = {
      type: "adapter.message.deleted",
      platform: "discord",
      ts: 1_700_000_000_201,
      messageRef: discordMessage.ref,
      session: discordMessage.session,
      channelName: "general",
      raw: { discord: { deleted: true } },
    } satisfies MessageDeletedEvent;
    const reactionAdded = {
      type: "adapter.reaction.added",
      platform: "discord",
      ts: 1_700_000_000_301,
      messageRef: discordMessage.ref,
      session: discordMessage.session,
      channelName: "general",
      reaction: "thumbsup",
      userId: "user-2",
      userName: "Bob",
      raw: { discord: { reaction: "thumbsup" } },
    } satisfies ReactionAddedEvent;
    const reactionRemoved = {
      ...reactionAdded,
      type: "adapter.reaction.removed",
      ts: 1_700_000_000_401,
    } satisfies ReactionRemovedEvent;

    expect(toBusEvtAdapterMessage(created)).toEqual({
      platform: "discord",
      channelId: "channel-1",
      channelName: "general",
      messageId: "message-1",
      userId: "user-1",
      userName: "Alice",
      text: "hello",
      ts: 1_700_000_000_001,
      raw: { discord: { mentionsBot: false } },
    });
    expect(toBusEvtAdapterMessage(updated)).toEqual({
      platform: "discord",
      channelId: "channel-1",
      channelName: "general",
      messageId: "message-1",
      userId: "user-1",
      userName: "Alice",
      text: "hello edited",
      ts: 1_700_000_000_101,
      raw: { discord: { mentionsBot: false } },
    });
    expect(toBusEvtAdapterMessageDeleted(deleted)).toEqual({
      platform: "discord",
      channelId: "channel-1",
      channelName: "general",
      messageId: "message-1",
      ts: 1_700_000_000_201,
      raw: { discord: { deleted: true } },
    });
    expect(toBusEvtAdapterReaction(reactionAdded)).toEqual({
      platform: "discord",
      channelId: "channel-1",
      channelName: "general",
      messageId: "message-1",
      reaction: "thumbsup",
      userId: "user-2",
      userName: "Bob",
      ts: 1_700_000_000_301,
      raw: { discord: { reaction: "thumbsup" } },
    });
    expect(toBusEvtAdapterReaction(reactionRemoved)).toEqual({
      platform: "discord",
      channelId: "channel-1",
      channelName: "general",
      messageId: "message-1",
      reaction: "thumbsup",
      userId: "user-2",
      userName: "Bob",
      ts: 1_700_000_000_401,
      raw: { discord: { reaction: "thumbsup" } },
    });
  });

  it("projects valid GitHub fixtures for every adapter event", () => {
    expect(
      toBusEvtAdapterMessage({
        type: "adapter.message.created",
        platform: "github",
        ts: 1_700_000_000_599,
        message: githubMessage,
        channelName: "Issue 1",
      }),
    ).toEqual({
      platform: "github",
      channelId: "owner/repo#1",
      channelName: "Issue 1",
      messageId: "42",
      userId: "octocat",
      userName: "Octocat",
      text: "github hello",
      ts: 1_700_000_000_501,
      raw: { github: { issueNumber: 1 } },
    });
    expect(
      toBusEvtAdapterMessage({
        type: "adapter.message.updated",
        platform: "github",
        ts: 1_700_000_000_699,
        message: { ...githubMessage, text: "github edited", ts: 1_700_000_000_601 },
        channelName: "Issue 1",
      }),
    ).toEqual({
      platform: "github",
      channelId: "owner/repo#1",
      channelName: "Issue 1",
      messageId: "42",
      userId: "octocat",
      userName: "Octocat",
      text: "github edited",
      ts: 1_700_000_000_601,
      raw: { github: { issueNumber: 1 } },
    });
    expect(
      toBusEvtAdapterMessageDeleted({
        type: "adapter.message.deleted",
        platform: "github",
        ts: 1_700_000_000_701,
        messageRef: githubMessage.ref,
        session: githubMessage.session,
        channelName: "Issue 1",
        raw: { github: { deleted: true } },
      }),
    ).toEqual({
      platform: "github",
      channelId: "owner/repo#1",
      channelName: "Issue 1",
      messageId: "42",
      ts: 1_700_000_000_701,
      raw: { github: { deleted: true } },
    });
    expect(
      toBusEvtAdapterReaction({
        type: "adapter.reaction.added",
        platform: "github",
        ts: 1_700_000_000_801,
        messageRef: githubMessage.ref,
        session: githubMessage.session,
        channelName: "Issue 1",
        reaction: "+1",
        userId: "hubot",
        userName: "Hubot",
        raw: { github: { reaction: "+1" } },
      }),
    ).toEqual({
      platform: "github",
      channelId: "owner/repo#1",
      channelName: "Issue 1",
      messageId: "42",
      reaction: "+1",
      userId: "hubot",
      userName: "Hubot",
      ts: 1_700_000_000_801,
      raw: { github: { reaction: "+1" } },
    });
    expect(
      toBusEvtAdapterReaction({
        type: "adapter.reaction.removed",
        platform: "github",
        ts: 1_700_000_000_901,
        messageRef: githubMessage.ref,
        session: githubMessage.session,
        channelName: "Issue 1",
        reaction: "+1",
        userId: "hubot",
        userName: "Hubot",
        raw: { github: { reaction: "+1" } },
      }),
    ).toEqual({
      platform: "github",
      channelId: "owner/repo#1",
      channelName: "Issue 1",
      messageId: "42",
      reaction: "+1",
      userId: "hubot",
      userName: "Hubot",
      ts: 1_700_000_000_901,
      raw: { github: { reaction: "+1" } },
    });
  });
});
