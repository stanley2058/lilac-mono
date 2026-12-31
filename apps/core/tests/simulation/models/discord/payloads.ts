import type {
  APIDMChannel,
  APIMessage,
  APIPublicThreadChannel,
  APIUser,
  ChannelType,
  MessageFlags,
} from "discord.js";

/** Only the one who asked can see it. */
const EPHEMERAL = 64;

export function directChannel(id: string, recipient: APIUser): APIDMChannel {
  return {
    id,
    type: 1 as ChannelType.DM,
    last_message_id: null,
    name: null,
    recipients: [recipient],
  };
}

export function thread(
  id: string,
  parentId: string,
  guildId: string,
  name: string,
): APIPublicThreadChannel {
  return {
    id,
    type: 11 as ChannelType.PublicThread,
    guild_id: guildId,
    parent_id: parentId,
    name,
    last_message_id: null,
    rate_limit_per_user: 0,
    applied_tags: [],
    thread_metadata: {
      archived: false,
      auto_archive_duration: 1440,
      archive_timestamp: new Date(0).toISOString(),
      locked: false,
    },
  };
}

/** What Discord returns for the answer to an interaction. */
export function hiddenAnswer(input: {
  readonly id: string;
  readonly channelId: string;
  readonly bot: APIUser;
  readonly content: string;
  readonly at: string;
}): APIMessage {
  return {
    id: input.id,
    type: 0,
    content: input.content,
    channel_id: input.channelId,
    author: input.bot,
    attachments: [],
    embeds: [],
    mentions: [],
    mention_roles: [],
    pinned: false,
    mention_everyone: false,
    tts: false,
    timestamp: input.at,
    edited_timestamp: null,
    flags: EPHEMERAL as MessageFlags,
    components: [],
  };
}
