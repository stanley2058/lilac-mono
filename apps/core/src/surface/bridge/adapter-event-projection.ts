import type {
  EvtAdapterMessageCreatedData,
  EvtAdapterMessageDeletedData,
  EvtAdapterReactionAddedData,
} from "@stanley2058/lilac-event-bus";

import type { AdapterEvent } from "@stanley2058/lilac-surface-contracts/events";

type AdapterMessageEvent = Extract<
  AdapterEvent,
  { type: "adapter.message.created" | "adapter.message.updated" }
>;
type AdapterMessageDeletedEvent = Extract<AdapterEvent, { type: "adapter.message.deleted" }>;
type AdapterReactionEvent = Extract<
  AdapterEvent,
  { type: "adapter.reaction.added" | "adapter.reaction.removed" }
>;

export function toBusEvtAdapterMessage(evt: AdapterMessageEvent): EvtAdapterMessageCreatedData {
  return {
    platform: evt.message.ref.platform,
    channelId: evt.message.session.channelId,
    channelName: evt.channelName,
    messageId: evt.message.ref.messageId,
    userId: evt.message.userId,
    userName: evt.message.userName,
    text: evt.message.text,
    ts: evt.message.ts,
    raw: evt.message.raw,
  };
}

export function toBusEvtAdapterMessageDeleted(
  evt: AdapterMessageDeletedEvent,
): EvtAdapterMessageDeletedData {
  return {
    platform: evt.messageRef.platform,
    channelId: evt.session.channelId,
    channelName: evt.channelName,
    messageId: evt.messageRef.messageId,
    ts: evt.ts,
    raw: evt.raw,
  };
}

export function toBusEvtAdapterReaction(evt: AdapterReactionEvent): EvtAdapterReactionAddedData {
  return {
    platform: evt.messageRef.platform,
    channelId: evt.session.channelId,
    channelName: evt.channelName,
    messageId: evt.messageRef.messageId,
    reaction: evt.reaction,
    userId: evt.userId,
    userName: evt.userName,
    ts: evt.ts,
    raw: evt.raw,
  };
}
