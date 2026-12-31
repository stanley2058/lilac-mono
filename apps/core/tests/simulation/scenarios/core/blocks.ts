import type { CoreState } from "./state";

/** As in merge-window.ts: Discord shows what a user writes in a row within this time as one block. */
const BLOCK_MS = 7 * 60_000;

/**
 * Whether the message mentions the bot in a block that begins with a reply. Its prompt then has what that reply is about,
 * in the place of the channel.
 */
export function mentionsBesideAReply(state: CoreState, name: string): boolean {
  const newest = state.messageNamed(name);
  if (!newest) return false;
  const shown = state.chat.list(newest.channel);
  const end = shown.findIndex(({ id }) => id === newest.id);
  if (!shown[end]?.text.includes(`<@${state.chat.server.bot.id}>`)) return false;
  const other = shown.findLastIndex(({ author }, index) => index < end && author !== newest.user);
  const reply = shown.slice(other + 1, end + 1).findLast(({ replyTo }) => replyTo !== undefined);
  if (!reply) return false;
  const { sentAt } = state.messageNamed(`${newest.channel}/${reply.id}`)!;
  return newest.sentAt - sentAt <= BLOCK_MS;
}
