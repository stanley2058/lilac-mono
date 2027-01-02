import type { APIReaction, APIUser } from "discord.js";
import { member } from "../../../helpers/discord-payloads";
import type { DiscordServer } from "./server";

/** By message and emoji, which a payload only counts. */
const people = new WeakMap<DiscordServer, Map<string, APIUser[]>>();

/** The users who have put an emoji on a message, without the bot. */
export function reactedBy(server: DiscordServer, messageId: string, emoji: string) {
  return people.get(server)?.get(`${messageId} ${emoji}`) ?? [];
}

function remember(server: DiscordServer, key: string, account: APIUser): void {
  const known = people.get(server) ?? new Map<string, APIUser[]>();
  people.set(server, known);
  known.set(key, [...(known.get(key) ?? []), account]);
}

/** A user puts an emoji on a message, or adds to those that are there. */
export function react(
  server: DiscordServer,
  input: { readonly message: string; readonly user: string; readonly emoji: string },
): void {
  const message = server.get(input.message);
  if (!message || message.deleted) return;
  const account = server.userNamed(input.user);
  const { payload } = message;
  const { reactions = [], id, channel_id } = payload;
  const emoji = { id: null, name: input.emoji };
  const known = reactions.find((reaction) => reaction.emoji.name === input.emoji);
  const count = (known?.count ?? 0) + 1;
  const reaction: APIReaction = {
    emoji,
    count,
    count_details: { burst: 0, normal: count },
    burst_colors: [],
    me: known?.me ?? false,
    me_burst: false,
  };
  remember(server, `${id} ${input.emoji}`, account);
  server.setReactions(id, [...reactions.filter((other) => other !== known), reaction]);
  server.tell({
    name: `react(${input.message})`,
    type: "MESSAGE_REACTION_ADD",
    data: {
      user_id: account.id,
      channel_id,
      message_id: id,
      message_author_id: payload.author.id,
      emoji,
      burst: false,
      type: 0,
      ...(server.direct ? {} : { guild_id: server.guildId, member: member(account) }),
    },
  });
}
