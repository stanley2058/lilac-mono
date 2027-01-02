import { z } from "zod";
import type { MsgRef, SurfaceMessage, SurfacePlatform } from "./types";

/** The original delivery window stays with a scheduled input through surface requeues. */
export const scheduledWakeSchema = z.strictObject({
  scheduleId: z.string().min(1),
  dueAt: z.number().int(),
  composedAt: z.number().int(),
  deadline: z.number().int().optional(),
  intervalMs: z.number().int().positive().optional(),
});
export type ScheduledWake = z.output<typeof scheduledWakeSchema>;

export type AdapterEventBase = {
  platform: SurfacePlatform;
  ts: number;
};

export type AdapterMessageCreatedEvent = AdapterEventBase & {
  type: "adapter.message.created";
  message: SurfaceMessage;
  channelName?: string;
};

export type AdapterMessageUpdatedEvent = AdapterEventBase & {
  type: "adapter.message.updated";
  message: SurfaceMessage;
  channelName?: string;
};

export type AdapterMessageDeletedEvent = AdapterEventBase & {
  type: "adapter.message.deleted";
  messageRef: SurfaceMessage["ref"];
  session: SurfaceMessage["session"];
  channelName?: string;
  raw?: unknown;
};

export type AdapterReactionAddedEvent = AdapterEventBase & {
  type: "adapter.reaction.added";
  messageRef: SurfaceMessage["ref"];
  session: SurfaceMessage["session"];
  channelName?: string;
  reaction: string;
  userId?: string;
  userName?: string;
  raw?: unknown;
};

export type AdapterReactionRemovedEvent = AdapterEventBase & {
  type: "adapter.reaction.removed";
  messageRef: SurfaceMessage["ref"];
  session: SurfaceMessage["session"];
  channelName?: string;
  reaction: string;
  userId?: string;
  userName?: string;
  raw?: unknown;
};

export type AdapterRequestCancelEvent = AdapterEventBase & {
  type: "adapter.request.cancel";
  requestId: string;
  sessionId: string;
  cancelScope?: "active_only" | "active_or_queued";
  /** `orchestrate` is an agent on another surface. */
  source?: "button" | "context_menu" | "orchestrate";
  userId?: string;
  messageId?: string;
};

export type AdapterCommandInvokedEvent = Omit<AdapterEventBase, "platform"> & {
  type: "adapter.command.invoked";
  platform: "discord";
  requestId: string;
  sessionId: string;
  commandName: string;
  args: unknown[];
  prompt?: string;
  text: string;
  userId?: string;
  userName?: string;
  sessionMode: "mention" | "active";
  sessionConfigId: string;
  parentChannelId?: string;
  guildId?: string;
  modelOverride?: string;
};

export type AdapterActionInvokedEvent = AdapterEventBase & {
  type: "adapter.action.invoked";
  actionId: string;
  userId: string;
  messageRef: MsgRef;
  sourceMessageId?: string;
};

export type AdapterEvent =
  | AdapterMessageCreatedEvent
  | AdapterMessageUpdatedEvent
  | AdapterMessageDeletedEvent
  | AdapterReactionAddedEvent
  | AdapterReactionRemovedEvent
  | AdapterRequestCancelEvent
  | AdapterCommandInvokedEvent
  | AdapterActionInvokedEvent;
