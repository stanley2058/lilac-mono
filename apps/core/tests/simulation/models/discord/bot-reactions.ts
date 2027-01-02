import type { APIReaction } from "discord.js";
import { refusal, UNKNOWN_MESSAGE, type Reply } from "./replies";
import { reactedBy } from "./reactions";
import type { DiscordServer } from "./server";

const reactionNamed =
  (emoji: string) =>
  (reaction: APIReaction): boolean =>
    reaction.emoji.name === emoji;

/** The bot puts its emoji on a message or takes it back. Both do nothing when that is done already. */
export function botReacts(
  server: DiscordServer,
  messageId: string,
  emoji: string,
  isWanted: boolean,
): Reply {
  const message = server.find(messageId);
  if (!message) return UNKNOWN_MESSAGE;
  const { reactions = [], id, channel_id, author } = message.payload;
  const known = reactions.find(reactionNamed(emoji));
  if (!known && !isWanted) return refusal(404, 10_014, "Unknown Emoji");
  if ((known?.me ?? false) === isWanted) return { status: 204 };
  const count = (known?.count ?? 0) + (isWanted ? 1 : -1);
  const changed: APIReaction = {
    emoji: { id: null, name: emoji },
    count,
    count_details: { burst: 0, normal: count },
    burst_colors: [],
    me: isWanted,
    me_burst: false,
  };
  const others = reactions.filter((reaction) => reaction !== known);
  server.setReactions(id, count > 0 ? [...others, changed] : others);
  const name = `${isWanted ? "react" : "unreact"}(${message.name})`;
  server.simulation.note(`bot ${name} with ${emoji}`);
  server.tell({
    name,
    type: isWanted ? "MESSAGE_REACTION_ADD" : "MESSAGE_REACTION_REMOVE",
    data: {
      user_id: server.bot.id,
      channel_id,
      message_id: id,
      message_author_id: author.id,
      emoji: changed.emoji,
      burst: false,
      type: 0,
      ...(server.direct ? {} : { guild_id: server.guildId }),
    },
  });
  return { status: 204 };
}

/** Who has put an emoji on a message, as `GET .../reactions/{emoji}` says it. */
export function reactedWith(server: DiscordServer, messageId: string, emoji: string): Reply {
  const message = server.find(messageId);
  if (!message) return UNKNOWN_MESSAGE;
  const found = message.payload.reactions?.find(reactionNamed(emoji));
  if (!found) return refusal(404, 10_014, "Unknown Emoji");
  const people = reactedBy(server, messageId, emoji);
  return { status: 200, body: found.me ? [...people, server.bot] : people };
}
