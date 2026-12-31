import type {
  APIEmbed,
  APIGuildMember,
  APIMessage,
  APIRole,
  APITextChannel,
  APIUser,
  ChannelType,
  GatewayGuildCreateDispatchData,
  GatewayMessageCreateDispatchData,
  GuildMemberFlags,
  GuildSystemChannelFlags,
  RESTPostAPIChannelMessageJSONBody,
  RoleFlags,
} from "discord.js";

/** What a fake Discord sends, and what it refuses. Only types, so that it does not load discord.js. */

/** Discord's documented message limits that the fake enforces with a 400 like the real API. */
export const DISCORD_LIMITS = {
  content: 2000,
  embeds: 10,
  embedTitle: 256,
  embedDescription: 4096,
  embedFields: 25,
  embedFieldName: 256,
  embedFieldValue: 1024,
  embedFooter: 2048,
  embedAuthor: 256,
  embedTotal: 6000,
} as const;

export function user(id: string, username: string, bot = false): APIUser {
  return {
    id,
    username,
    discriminator: "0",
    global_name: username,
    avatar: null,
    ...(bot ? { bot: true } : {}),
  };
}

export function textChannel(id: string, guildId: string, name: string): APITextChannel {
  return {
    id,
    type: 0 as ChannelType.GuildText,
    guild_id: guildId,
    name,
    position: 0,
    permission_overwrites: [],
    parent_id: null,
    nsfw: false,
    topic: null,
    last_message_id: null,
    rate_limit_per_user: 0,
  };
}

export function member(account: APIUser): APIGuildMember {
  return {
    user: account,
    roles: [],
    joined_at: new Date(0).toISOString(),
    deaf: false,
    mute: false,
    flags: 0 as GuildMemberFlags,
    nick: null,
    avatar: null,
    banner: null,
    premium_since: null,
    pending: false,
    communication_disabled_until: null,
  };
}

export function messageLimitViolation(body: Partial<RESTPostAPIChannelMessageJSONBody>) {
  if (typeof body.content === "string" && body.content.length > DISCORD_LIMITS.content)
    return `content length ${body.content.length} > ${DISCORD_LIMITS.content}`;
  const embeds = (body.embeds ?? []) as APIEmbed[];
  if (embeds.length > DISCORD_LIMITS.embeds) return `${embeds.length} embeds`;
  let total = 0;
  for (const embed of embeds) {
    const checks: [string, string | undefined, number][] = [
      ["title", embed.title, DISCORD_LIMITS.embedTitle],
      ["description", embed.description, DISCORD_LIMITS.embedDescription],
      ["footer", embed.footer?.text, DISCORD_LIMITS.embedFooter],
      ["author", embed.author?.name, DISCORD_LIMITS.embedAuthor],
    ];
    for (const field of embed.fields ?? []) {
      checks.push(["field name", field.name, DISCORD_LIMITS.embedFieldName]);
      checks.push(["field value", field.value, DISCORD_LIMITS.embedFieldValue]);
    }
    if ((embed.fields?.length ?? 0) > DISCORD_LIMITS.embedFields)
      return `${embed.fields!.length} embed fields`;
    for (const [name, value, limit] of checks) {
      const length = value?.length ?? 0;
      if (length > limit) return `embed ${name} length ${length} > ${limit}`;
      total += length;
    }
  }
  if (total > DISCORD_LIMITS.embedTotal)
    return `embed total length ${total} > ${DISCORD_LIMITS.embedTotal}`;
  return undefined;
}

function everyoneRole(guildId: string): APIRole {
  return {
    id: guildId,
    name: "@everyone",
    color: 0,
    colors: { primary_color: 0, secondary_color: null, tertiary_color: null },
    hoist: false,
    icon: null,
    unicode_emoji: null,
    position: 0,
    // Administrator, so permission checks in discord.js never block the bot.
    permissions: "8",
    managed: false,
    mentionable: false,
    flags: 0 as RoleFlags,
  };
}

export function guildCreate(input: {
  readonly id: string;
  readonly name: string;
  readonly owner: APIUser;
  readonly accounts: readonly APIUser[];
  readonly channels: readonly APITextChannel[];
}): GatewayGuildCreateDispatchData {
  return {
    id: input.id,
    name: input.name,
    icon: null,
    splash: null,
    discovery_splash: null,
    banner: null,
    description: null,
    owner_id: input.owner.id,
    afk_channel_id: null,
    afk_timeout: 60,
    verification_level: 0,
    default_message_notifications: 0,
    explicit_content_filter: 0,
    roles: [everyoneRole(input.id)],
    emojis: [],
    stickers: [],
    features: [],
    mfa_level: 0,
    application_id: null,
    system_channel_id: null,
    system_channel_flags: 0 as GuildSystemChannelFlags,
    rules_channel_id: null,
    max_members: 100,
    vanity_url_code: null,
    premium_tier: 0,
    preferred_locale: "en-US" as GatewayGuildCreateDispatchData["preferred_locale"],
    public_updates_channel_id: null,
    nsfw_level: 0,
    premium_progress_bar_enabled: false,
    safety_alerts_channel_id: null,
    hub_type: null,
    incidents_data: null,
    joined_at: new Date(0).toISOString(),
    large: false,
    member_count: input.accounts.length,
    members: input.accounts.map(member),
    channels: [...input.channels],
    threads: [],
    presences: [],
    voice_states: [],
    stage_instances: [],
    guild_scheduled_events: [],
    soundboard_sounds: [],
  };
}

export function gatewayMessage(
  message: APIMessage,
  guildId: string,
): GatewayMessageCreateDispatchData {
  const { user: _user, ...authorMember } = member(message.author);
  return { ...message, guild_id: guildId, member: authorMember };
}
