import type { SimulatedChat } from "../../models/chat";
import type { Message } from "../../models/discord/server";

/** All that a message has been, each time with the number of the event that made it so. */
export type MessageLife = {
  readonly id: string;
  readonly name: string;
  readonly channelId: string;
  readonly bornIn: number;
  goneIn: number | undefined;
  /** What it has said, the latest last. */
  readonly texts: string[];
  /** The emojis that the bot has put on it, also those that it has taken back. */
  readonly emojis: Set<string>;
  /** Whether users see its text outside of an embed, as all tools show it. */
  isPlain: boolean;
};

const MENTION = /<@(\d+)>/gu;

/** What the messages of a chat have been. A tool can answer with any state that there was while it worked. */
export class MessageHistory {
  readonly #lives = new Map<string, MessageLife>();
  readonly #payloads = new Map<string, Message["payload"]>();
  #isDirty = true;

  constructor(
    private readonly chat: SimulatedChat,
    private readonly eventNumber: () => number,
  ) {
    chat.server.onChange(() => {
      this.#isDirty = true;
    });
  }

  get(id: string): MessageLife | undefined {
    return this.#lives.get(id);
  }

  in(channelId: string): readonly MessageLife[] {
    return [...this.#lives.values()].filter((life) => life.channelId === channelId);
  }

  /** The messages that have said this at some time. */
  withText(text: string): readonly MessageLife[] {
    return [...this.#lives.values()].filter(({ texts }) => texts.includes(text));
  }

  /** The messages that the bot has put this on at some time. */
  withEmoji(emoji: string): readonly MessageLife[] {
    return [...this.#lives.values()].filter(({ emojis }) => emojis.has(emoji));
  }

  /** Called after each event, in which a message changes at most once. */
  update(): void {
    if (!this.#isDirty) return;
    this.#isDirty = false;
    for (const message of this.chat.server.messages) this.#follow(message);
  }

  #follow({ id, name, payload, deleted }: Message): void {
    const known = this.#lives.get(id);
    const life: MessageLife = known ?? {
      id,
      name,
      channelId: payload.channel_id,
      bornIn: this.eventNumber(),
      goneIn: undefined,
      texts: [],
      emojis: new Set(),
      isPlain: false,
    };
    if (!known) this.#lives.set(id, life);
    if (deleted) life.goneIn ??= this.eventNumber();
    if (this.#payloads.get(id) === payload) return;
    this.#payloads.set(id, payload);
    life.isPlain = payload.content !== "" && payload.embeds.length === 0;
    life.texts.push(this.#readable(payload.content));
    for (const { me, emoji } of payload.reactions ?? []) if (me) life.emojis.add(emoji.name!);
  }

  #readable(text: string): string {
    return text.replace(
      MENTION,
      (mention, id: string) => `@${this.chat.server.memberOf(id)?.user.username ?? mention}`,
    );
  }
}
