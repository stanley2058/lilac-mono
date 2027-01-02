import type {
  APIDMChannel,
  APIEmbed,
  APIGuildMember,
  APIMessage,
  APIPublicThreadChannel,
  APIReaction,
  APITextChannel,
  APIUser,
  MessageFlags,
  RESTPatchAPIChannelMessageJSONBody,
  RESTPostAPIChannelMessageJSONBody,
} from "discord.js";
import {
  gatewayMessage,
  guildCreate,
  member,
  messageLimitViolation,
  textChannel,
  user,
} from "../../../helpers/discord-payloads";
import type { Simulation } from "../../engine/simulation";
import { DiscordInteractions } from "./interactions";
import { directChannel, thread } from "./payloads";
import { refusal, UNKNOWN_CHANNEL, UNKNOWN_MESSAGE, type Reply } from "./replies";

export { refusal, UNKNOWN_CHANNEL, UNKNOWN_MESSAGE, type Reply };

const DISCORD_EPOCH_MS = 1_420_070_400_000;
/** What existed before the case began. */
const EARLIER_MS = 365 * 24 * 60 * 60_000;
/**
 * Discord repeats the first answer to a nonce for "the past few minutes", as its documentation says. This is longer
 * than any pause of a case, because a client that wakes up later cannot avoid to send twice. That somebody has deleted
 * the message in the meantime makes no difference.
 */
const NONCE_MS = 10 * 60_000;
const REPLY = 19;
/** How many texts keep their translation. A case has fewer, unless it is very long. */
const REMEMBERED_TEXTS = 10_000;
const SNOWFLAKE = /\b\d{17,20}\b/gu;

/** "Lost if re-fetched", as discord.js says of it. */
function withoutNonce({ nonce: _nonce, ...message }: Readonly<APIMessage>): APIMessage {
  return message;
}

export type Message = {
  readonly id: string;
  /** What decisions, the trace and the scenario call it. */
  readonly name: string;
  readonly channel: string;
  /** Its author is the bot. */
  readonly own: boolean;
  /** The message that it shows as answered, by its name. It stays when that one is deleted. */
  readonly replyTo: string | undefined;
  /** The message that the bot meant to answer. Discord shows none when it was deleted before. */
  readonly meantFor: string | undefined;
  readonly createdAt: number;
  /** As Discord sends it. */
  readonly payload: Readonly<APIMessage>;
  readonly deleted: boolean;
  readonly deletedAt: number | undefined;
  /** Whether the bot has heard from Discord that this message of it exists. */
  readonly isKnown: boolean;
};

/** Only the server changes a message, because it has to tell those who remember something of it. */
type StoredMessage = { -readonly [Field in keyof Message]: Message[Field] };

/** Something that Discord tells over the gateway. */
export type GatewayEvent = {
  readonly name: string;
  readonly type: string;
  readonly data: unknown;
  /** The message of a user that it brings, by its name. */
  readonly brings?: string;
};

export type Attachment = {
  readonly name: string;
  readonly url: string;
  readonly size: number;
  readonly type?: string;
};

type Page = {
  readonly limit?: number;
  readonly before?: string;
  readonly after?: string;
  readonly around?: string;
};

/**
 * What Discord stores: one guild, or direct messages with the bot, and their messages. It outlives every Core.
 * The rest of the simulation speaks of names, and Discord of snowflakes, which it draws from the clock.
 */
export class DiscordServer {
  readonly guildId: string;
  readonly applicationId: string;
  readonly bot: APIUser;
  readonly channels = new Map<string, APITextChannel | APIPublicThreadChannel | APIDMChannel>();
  /** When the gateway or the REST API last did something else than what the bot hoped for. */
  unsteadyAt = Number.NEGATIVE_INFINITY;
  readonly #users = new Map<string, APIUser>();
  readonly #ids = new Map<string, string>();
  readonly #names = new Map<string, string>();
  /** By text, for texts whose IDs all have names, because an ID keeps its name. */
  readonly #named = new Map<string, string>();
  readonly #messages: StoredMessage[] = [];
  readonly #byId = new Map<string, StoredMessage>();
  readonly #nonces = new Map<string, { readonly id: string; readonly at: number }>();
  readonly interactions = new DiscordInteractions(this, {
    name: (name) => this.#name(name),
    account: (name) => this.userNamed(name),
    tell: (event) => this.tell(event),
  });
  readonly #listeners: Array<(event: GatewayEvent) => void> = [];
  readonly #observers: Array<() => void> = [];
  /** Names a message that the bot sends for somebody else. Those who read the chat take it for one of a user. */
  nameRelay = (_content: string, _channel: string): string | undefined => undefined;
  #last = 0n;
  #ownMessages = 0;

  constructor(
    readonly simulation: Simulation,
    options: {
      readonly botName: string;
      readonly channels: readonly string[];
      readonly users: readonly string[];
      /** Whether the channels are direct messages, each with the first user. */
      readonly direct: boolean;
      /** The channels that are threads. Each belongs to the same channel, which nobody writes to. */
      readonly threads?: readonly string[];
    },
  ) {
    this.guildId = this.#name("guild", EARLIER_MS);
    this.applicationId = this.#name("application", EARLIER_MS);
    this.bot = user(this.#name(options.botName, EARLIER_MS), options.botName, true);
    for (const name of options.users) this.#users.set(name, this.#account(name));
    const { threads = [] } = options;
    if (threads.length > 0) {
      const id = this.#name("parent", EARLIER_MS);
      this.channels.set(id, this.#textChannel(id, "parent"));
    }
    for (const name of options.channels) {
      const id = this.#name(name, EARLIER_MS);
      const channel = threads.includes(name)
        ? thread(id, this.idOf("parent"), this.guildId, name)
        : this.#textChannel(id, name);
      this.channels.set(
        id,
        options.direct ? directChannel(id, this.userNamed(options.users[0]!)) : channel,
      );
    }
  }

  #account(name: string): APIUser {
    return user(this.#name(name, EARLIER_MS), name);
  }

  #textChannel(id: string, name: string): APITextChannel {
    return textChannel(id, this.guildId, name);
  }

  #snowflake(ageMs = 0): string {
    const at = BigInt(this.simulation.wallNow - ageMs - DISCORD_EPOCH_MS) << 22n;
    this.#last = at > this.#last ? at : this.#last + 1n;
    return this.#last.toString();
  }

  #name(name: string, ageMs = 0): string {
    const id = this.#snowflake(ageMs);
    if (this.#ids.has(name)) this.simulation.defect(`Discord has ${name} twice`);
    this.#ids.set(name, id);
    this.#names.set(id, name);
    this.#changed();
    return id;
  }

  idOf(name: string): string {
    return this.#ids.get(name) ?? this.simulation.defect(`Discord does not know ${name}`);
  }

  /** The text with names for the IDs of Discord, which differ whenever something else happens earlier. */
  named(text: string): string {
    const known = this.#named.get(text);
    if (known !== undefined) return known;
    let isFinal = true;
    const named = text.replace(SNOWFLAKE, (id) => {
      const name = this.#names.get(id);
      isFinal &&= name !== undefined;
      return name ?? "unknown";
    });
    if (!isFinal) return named;
    if (this.#named.size === REMEMBERED_TEXTS) this.#named.clear();
    this.#named.set(text, named);
    return named;
  }

  /** Every message, also those that are deleted, in the order in which they were written. */
  get messages(): readonly Message[] {
    return this.#messages;
  }

  /** Calls the observer whenever a message or a name is added or changes. */
  onChange(observer: () => void): void {
    this.#observers.push(observer);
  }

  #changed(): void {
    for (const observer of this.#observers) observer();
  }

  get direct(): boolean {
    return [...this.channels.values()].some((channel) => channel.type === 1);
  }

  onEvent(listener: (event: GatewayEvent) => void): void {
    this.#listeners.push(listener);
  }

  tell(event: GatewayEvent): void {
    for (const listener of this.#listeners) listener(event);
  }

  guild() {
    const people = [...this.#users.values()];
    const channels = [...this.channels.values()];
    return {
      ...guildCreate({
        id: this.guildId,
        name: "guild",
        owner: people[0]!,
        accounts: [this.bot, ...people],
        channels: channels.filter((channel) => channel.type === 0),
      }),
      threads: channels.filter((channel) => channel.type === 11),
    };
  }

  memberOf(id: string): APIGuildMember | undefined {
    const account = [this.bot, ...this.#users.values()].find((candidate) => candidate.id === id);
    return account && member(account);
  }

  find(id: string): Message | undefined {
    return this.#present(id);
  }

  #present(id: string): StoredMessage | undefined {
    const message = this.#byId.get(id);
    return message?.deleted ? undefined : message;
  }

  /** By its name, also when it is deleted. */
  get(name: string): Message | undefined {
    return this.#byId.get(this.#ids.get(name) ?? "");
  }

  /** In the order in which users see them. */
  in(channel: string): readonly Message[] {
    return this.messages.filter((message) => message.channel === channel && !message.deleted);
  }

  /** One message, as GET /channels/{id}/messages/{id}. */
  read(id: string): Reply {
    const found = this.#present(id);
    return found ? { status: 200, body: withoutNonce(found.payload) } : UNKNOWN_MESSAGE;
  }

  /** Newest first, and at most 100, as GET /channels/{id}/messages. Its limits are IDs, known or not. */
  page(channelId: string, { limit = 50, before, after, around }: Page): Reply {
    const channel = this.channels.get(channelId);
    if (!channel) return UNKNOWN_CHANNEL;
    if (limit < 1 || limit > 100) return refusal(400, 50_035, "Invalid Form Body");
    const all = this.messages
      .filter(({ deleted, payload }) => !deleted && payload.channel_id === channelId)
      .map(({ payload }) => withoutNonce(payload));
    const is = (id: string, compare: (a: bigint, b: bigint) => boolean, limitId: string) =>
      compare(BigInt(id), BigInt(limitId));
    if (after) {
      const younger = all.filter(({ id }) => is(id, (a, b) => a > b, after));
      return { status: 200, body: younger.slice(0, limit).toReversed() };
    }
    if (around) {
      const half = Math.floor(limit / 2);
      const before = all.filter(({ id }) => is(id, (a, b) => a < b, around));
      const older = before.slice(before.length - Math.min(half, before.length));
      const rest = all.filter(({ id }) => is(id, (a, b) => a >= b, around));
      return { status: 200, body: [...older, ...rest.slice(0, half + 1)].toReversed() };
    }
    const older = before ? all.filter(({ id }) => is(id, (a, b) => a < b, before)) : all;
    return { status: 200, body: older.slice(-limit).toReversed() };
  }

  #add(input: {
    readonly name: string;
    readonly channelId: string;
    readonly author: APIUser;
    readonly replyTo?: Message;
    readonly meantFor?: string;
    readonly mentions?: readonly APIUser[];
    readonly body: Partial<RESTPostAPIChannelMessageJSONBody>;
    readonly attachments: readonly Attachment[];
    readonly ageMs?: number;
    readonly isRelay?: boolean;
  }): Message {
    const { ageMs = 0, author, body, channelId, name, replyTo } = input;
    const id = this.#name(name, ageMs);
    const createdAt = this.simulation.now - ageMs;
    const mentions = [...(input.mentions ?? [])];
    const answered = replyTo?.payload.author;
    if (answered && answered.id !== author.id && !mentions.includes(answered)) {
      mentions.push(answered);
    }
    const payload: APIMessage = {
      id,
      channel_id: channelId,
      author,
      content: body.content ?? "",
      timestamp: new Date(this.simulation.wallNow - ageMs).toISOString(),
      edited_timestamp: null,
      tts: false,
      mention_everyone: false,
      mentions,
      mention_roles: [],
      attachments: this.#attachments(id, input.attachments),
      embeds: (body.embeds ?? []) as APIEmbed[],
      components: (body.components ?? []) as APIMessage["components"],
      pinned: false,
      type: replyTo ? REPLY : 0,
      flags: (body.flags ?? 0) as MessageFlags,
      ...(body.nonce === undefined ? {} : { nonce: body.nonce }),
      ...(replyTo
        ? {
            message_reference: {
              type: 0,
              message_id: replyTo.id,
              channel_id: channelId,
              ...(this.direct ? {} : { guild_id: this.guildId }),
            },
            referenced_message: { ...replyTo.payload },
          }
        : {}),
    };
    const message: StoredMessage = {
      id,
      name,
      channel: this.named(channelId),
      own: author === this.bot && !input.isRelay,
      replyTo: replyTo?.name,
      meantFor: input.meantFor ?? replyTo?.name,
      createdAt,
      payload,
      deleted: false,
      deletedAt: undefined,
      isKnown: false,
    };
    this.#messages.push(message);
    this.#byId.set(id, message);
    this.#changed();
    const channel = this.channels.get(channelId);
    if (channel) channel.last_message_id = id;
    this.tell({
      name: `create(${name})`,
      type: "MESSAGE_CREATE",
      data: this.#told(payload),
      ...(message.own ? {} : { brings: name }),
    });
    return message;
  }

  #now(): string {
    return new Date(this.simulation.wallNow).toISOString();
  }

  #attachments(id: string, files: readonly Attachment[]): APIMessage["attachments"] {
    return files.map(({ name, url, size, type }, index) => ({
      id: `${BigInt(id) + BigInt(index + 1)}`,
      filename: name,
      size,
      url,
      proxy_url: url,
      ...(type === undefined ? {} : { content_type: type }),
    }));
  }

  #told(payload: APIMessage): object {
    return this.direct ? payload : gatewayMessage(payload, this.guildId);
  }

  /**
   * A user writes. `@name` in the text mentions somebody, as when a client of Discord turns it into an ID. Before the
   * case begins, a message can already have an age.
   */
  write(input: {
    readonly name: string;
    readonly channel: string;
    readonly text: string;
    readonly user: string;
    readonly replyTo?: string;
    readonly attachments?: readonly Attachment[];
    readonly ageMs?: number;
  }): Message {
    const author = this.userNamed(input.user);
    const known = [this.bot, ...this.#users.values()];
    const mentions = known.filter(({ username }) => input.text.includes(`@${username}`));
    const content = mentions.reduce(
      (text, { id, username }) => text.replaceAll(`@${username}`, `<@${id}>`),
      input.text,
    );
    return this.#add({
      name: input.name,
      channelId: this.idOf(input.channel),
      author,
      mentions,
      ...(input.replyTo ? { replyTo: this.get(input.replyTo) } : {}),
      body: { content },
      attachments: input.attachments ?? [],
      ageMs: input.ageMs,
    });
  }

  userNamed(name: string): APIUser {
    return this.#users.get(name) ?? this.simulation.defect(`Discord does not know ${name}`);
  }

  /** The bot sends a message. */
  create(
    channelId: string,
    body: RESTPostAPIChannelMessageJSONBody,
    files: readonly Attachment[],
  ): Reply {
    if (!this.channels.has(channelId)) return UNKNOWN_CHANNEL;
    const violation = messageLimitViolation(body);
    if (violation) return refusal(400, 50_035, `Invalid Form Body: ${violation}`);
    if (!body.content && !body.embeds?.length && files.length === 0) {
      return refusal(400, 50_006, "Cannot send an empty message");
    }
    const once = body.enforce_nonce ? `${channelId}:${body.nonce}` : undefined;
    const earlier = this.#nonces.get(once ?? "");
    const first = earlier && this.#byId.get(earlier.id);
    if (first && this.simulation.now - earlier.at < NONCE_MS) {
      return { status: 200, body: first.payload };
    }
    const wanted = body.message_reference?.message_id;
    const replyTo = wanted ? this.find(wanted) : undefined;
    if (wanted && !replyTo && body.message_reference?.fail_if_not_exists !== false) {
      return refusal(400, 50_035, "Invalid Form Body: REPLIES_UNKNOWN_MESSAGE");
    }
    const relay = this.nameRelay(body.content ?? "", this.named(channelId));
    if (!relay) this.#ownMessages += 1;
    const message = this.#add({
      name: relay ?? `reply-${this.#ownMessages}`,
      isRelay: relay !== undefined,
      channelId,
      author: this.bot,
      ...(replyTo ? { replyTo } : {}),
      ...(wanted ? { meantFor: this.named(wanted) } : {}),
      body,
      attachments: files,
    });
    if (once) this.#nonces.set(once, { id: message.id, at: message.createdAt });
    const about = replyTo ? `for ${replyTo.name}` : "for nobody";
    this.simulation.note(`chat has ${message.name} in ${message.channel} ${about}`);
    if (replyTo && body.content?.includes("at least 24 hours old. Please send it again"))
      this.simulation.note(
        `chat reports ${replyTo.name} is at least 24 hours old and asks for it again`,
      );
    return { status: 200, body: message.payload };
  }

  /** The bot hears what became of its message. */
  confirm(id: string): void {
    const message = this.#byId.get(id);
    if (message) message.isKnown = true;
  }

  /** The bot changes a message, or its author does. What the body leaves out stays. */
  edit(
    id: string,
    body: Partial<RESTPatchAPIChannelMessageJSONBody>,
    files: readonly Attachment[] = [],
  ): Reply {
    const message = this.#present(id);
    if (!message) return UNKNOWN_MESSAGE;
    const violation = messageLimitViolation(body as Partial<RESTPostAPIChannelMessageJSONBody>);
    if (violation) return refusal(400, 50_035, `Invalid Form Body: ${violation}`);
    const kept = body.attachments?.map((attachment) => String(attachment.id));
    const { payload } = message;
    this.#replace(message, {
      ...payload,
      ...(body.content === undefined ? {} : { content: body.content ?? "" }),
      ...(body.embeds === undefined ? {} : { embeds: (body.embeds ?? []) as APIEmbed[] }),
      ...(body.components === undefined
        ? {}
        : { components: (body.components ?? []) as APIMessage["components"] }),
      ...(body.flags === undefined ? {} : { flags: (body.flags ?? 0) as MessageFlags }),
      attachments: [
        ...payload.attachments.filter((attachment) => !kept || kept.includes(attachment.id)),
        ...this.#attachments(this.#snowflake(), files),
      ],
      edited_timestamp: this.#now(),
    });
    this.tell({
      name: `update(${message.name})`,
      type: "MESSAGE_UPDATE",
      data: this.#told(message.payload),
    });
    return { status: 200, body: message.payload };
  }

  /** The users have put these emojis on a message that is there. */
  setReactions(id: string, reactions: APIReaction[]): void {
    const message = this.#present(id);
    if (message) this.#replace(message, { ...message.payload, reactions });
  }

  #replace(message: StoredMessage, payload: Readonly<APIMessage>): void {
    message.payload = payload;
    this.#changed();
  }

  /** The bot or a user deletes a message. */
  delete(id: string): Reply {
    const message = this.#present(id);
    if (!message) return UNKNOWN_MESSAGE;
    message.deleted = true;
    message.deletedAt = this.simulation.now;
    this.#changed();
    this.simulation.note(`chat has no ${message.name} any more`);
    this.tell({
      name: `delete(${message.name})`,
      type: "MESSAGE_DELETE",
      data: {
        id,
        channel_id: message.payload.channel_id,
        ...(this.direct ? {} : { guild_id: this.guildId }),
      },
    });
    return { status: 204 };
  }
}
