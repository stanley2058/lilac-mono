import type { CoreConfig } from "@stanley2058/lilac-utils";

/** Where a channel sits in Discord. A thread's parent is the channel it was opened in. */
export type DiscordChannelScope = {
  readonly channelId: string;
  readonly parentChannelId?: string | null;
  readonly guildId?: string | null;
};

export function isDiscordChannelAllowed(cfg: CoreConfig, scope: DiscordChannelScope): boolean {
  const { allowedChannelIds, allowedGuildIds } = cfg.surface.discord;
  const { channelId, parentChannelId, guildId } = scope;
  if (allowedChannelIds.includes(channelId)) return true;
  if (parentChannelId && allowedChannelIds.includes(parentChannelId)) return true;
  return Boolean(guildId && allowedGuildIds.includes(guildId));
}
