import {
  type CacheType,
  type Channel,
  Client,
  MessageFlags,
  MessageType,
  type Message,
  type PartialGroupDMChannel,
  type RepliableInteraction,
} from "discord.js";

import { callOr } from "./discord-external-call";

/** Threads only: a regular channel's `parentId` is its category, which must not grant access. */
export function threadParentId(channel: Channel | PartialGroupDMChannel | null): string | null {
  if (!channel || !("isThread" in channel) || !channel.isThread()) return null;
  return channel.parentId;
}

export type SendableDiscordChannel = {
  send: Extract<Channel, { send: (...args: never[]) => unknown }>["send"];
};

export function isTextSendableChannel(ch: Channel | null): ch is Channel & SendableDiscordChannel {
  return ch !== null && "send" in ch && typeof ch.send === "function";
}

export async function resolveTextSendableChannel(
  client: Client,
  channelId: string,
): Promise<SendableDiscordChannel | null> {
  const channel = await callOr(() => client.channels.fetch(channelId), null);
  return isTextSendableChannel(channel) ? channel : null;
}

export async function replyEphemeral(
  interaction: RepliableInteraction<CacheType>,
  content: string,
): Promise<void> {
  if (interaction.deferred || interaction.replied) {
    await interaction.followUp({
      content,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.reply({
    content,
    flags: MessageFlags.Ephemeral,
  });
}

export async function editOrReplyEphemeral(
  interaction: RepliableInteraction<CacheType>,
  content: string,
): Promise<void> {
  if (interaction.deferred || interaction.replied) {
    await interaction.editReply({ content });
    return;
  }

  await interaction.reply({
    content,
    flags: MessageFlags.Ephemeral,
  });
}

export async function tryReplyEphemeral(
  interaction: RepliableInteraction<CacheType>,
  content: string,
): Promise<void> {
  await callOr(() => replyEphemeral(interaction, content), null);
}

export async function tryEditOrReplyEphemeral(
  interaction: RepliableInteraction<CacheType>,
  content: string,
): Promise<void> {
  await callOr(() => editOrReplyEphemeral(interaction, content), null);
}

export function isRoutableDiscordUserMessage(msg: Message): boolean {
  if (msg.author.bot) return false;
  if (msg.system) return false;

  return msg.type === MessageType.Default || msg.type === MessageType.Reply;
}

export function hasExplicitDiscordUserMentionInContent(input: {
  content: string;
  userId: string;
}): boolean {
  return (
    input.content.includes(`<@${input.userId}>`) || input.content.includes(`<@!${input.userId}>`)
  );
}

export function isExplicitDiscordUserMention(input: {
  content: string;
  userId: string;
  hasParsedMention: boolean;
}): boolean {
  return (
    input.hasParsedMention &&
    hasExplicitDiscordUserMentionInContent({
      content: input.content,
      userId: input.userId,
    })
  );
}
