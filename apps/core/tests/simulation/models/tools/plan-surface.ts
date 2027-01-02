import { valueOf } from "./answers";
import { kitOf, last, type Kit } from "./kits";
import { noteOf, server, type Maker } from "./plan";
import type { PromptedCall } from "./prompt";

/** Fewer than most channels have, so that the model has to page. */
export const PAGE = 3;
const PAGES = 4;

type Sent = { readonly ref: { readonly messageId: string } };
type Listed = { readonly messages: ReadonlyArray<{ readonly messageId: string }> };

/** What a call makes of the message that an earlier one sent. */
export function editedNoteOf(id: string): string {
  return `changed ${noteOf(id)}`;
}

/** An emoji that tells which call has put it on a message. */
export function emojiOf(id: string): string {
  return id.replace(/\W+/gu, "-");
}

/** Whether an agent has made the emoji. Those of users are signs. */
export function isOfTool(emoji: string): boolean {
  return emoji.startsWith("channel-");
}

const send: Maker = (id) => server("surface.messages.send", { text: noteOf(id) });
const sentIn = (done: readonly PromptedCall[]): string | undefined =>
  valueOf<Sent>(done[0])?.ref?.messageId;
/** Goes on with the message of the first stage, if the model knows that there is one. */
const withSent =
  (act: (messageId: string) => Maker) =>
  (done: readonly PromptedCall[]): readonly Maker[] => {
    const messageId = sentIn(done);
    return messageId ? [act(messageId)] : [];
  };
const readSent = withSent((messageId) => () => server("surface.messages.read", { messageId }));

const listFrom = (cursor: object): Maker => {
  return () => server("surface.messages.list", { limit: PAGE, ...cursor });
};
/** The page before the last one, which has its newest message first. */
const listOlder = (done: readonly PromptedCall[]): readonly Maker[] => {
  const oldest = valueOf<Listed>(last(done))?.messages?.at(-1)?.messageId;
  return oldest ? [listFrom({ beforeMessageId: oldest })] : [];
};

/** What an agent does to the messages of its conversation. */
export function surfaceKit(): Kit {
  return kitOf(
    {
      "rewrites-a-message": [
        () => [send],
        withSent(
          (messageId) => (id) =>
            server("surface.messages.edit", { messageId, text: editedNoteOf(id) }),
        ),
        readSent,
      ],
      "takes-a-message-back": [
        () => [send],
        withSent((messageId) => () => server("surface.messages.delete", { messageId })),
        readSent,
      ],
      reacts: [
        () => [(id) => server("surface.reactions.add", { reaction: emojiOf(id) })],
        () => [() => server("surface.reactions.listDetailed", {})],
        (done) => [() => server("surface.reactions.remove", { reaction: emojiOf(done[0]!.id) })],
        () => [() => server("surface.reactions.list", {})],
      ],
      "pages-messages": [
        () => [listFrom({})],
        ...Array.from({ length: PAGES - 1 }, () => listOlder),
        // Back to the newest messages, from the oldest one that the model knows.
        (done) => {
          const oldest = valueOf<Listed>(last(done))?.messages?.at(-1)?.messageId;
          return oldest ? [listFrom({ afterMessageId: oldest })] : [];
        },
      ],
    },
    ["sends-a-message", "runs-slow"],
  );
}
