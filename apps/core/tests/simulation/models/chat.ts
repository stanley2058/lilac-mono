import type { CoreConfig } from "@stanley2058/lilac-utils";
import type {
  DiscordAdapter,
  DiscordAdapterOptions,
} from "@stanley2058/lilac-surface-discord/discord-adapter";
import type { DiscordSearchStore } from "@stanley2058/lilac-discord-store/discord-search-store";
import path from "node:path";
import type { Generation, Simulation } from "../engine/simulation";
import type { CoreProduction } from "../production";
import { DiscordGateway } from "./discord/gateway";
import { simulateNetwork } from "./discord/host-modules";
import type { LogEntry, keepLogs } from "./logs";
import { DiscordCdn } from "./discord/cdn";
import { react } from "./discord/reactions";
import { DiscordRest } from "./discord/rest";
import { DiscordServer, type Attachment, type Message } from "./discord/server";
import {
  actionButtonsOf,
  answerTo,
  cancelButtonOf,
  isPreview,
  isUnfinished,
  leftoversFor,
  leftoversIn,
  textOf,
  type ActionButton,
  type Answer,
} from "./discord/view";

/** The name of the bot. */
export const BOT = "lilac";
/** Who writes, unless a case has more people. */
export const USER = "user";
/** Who seems to write what the bot posts for somebody of the other surface. */
export const RELAY = "relay";
const CANCEL_COMMAND = "Cancel Request";
const TOKEN_ENV = "LILAC_SIMULATED_DISCORD_TOKEN";
const LOG_OF_START = "connecting, older Discord messages stay unread";

/**
 * How Core shows an answer. "default" is what an installation without settings has: the final message alone, and
 * a preview of a run that takes longer than a minute. "preview" shows it at once, and "inline" has no other.
 */
export type ChatOutput = "default" | "preview" | "inline";

/** A message as the scenario reads it. Its ID and the others here are names, not snowflakes. */
export type ChatMessage = {
  readonly id: string;
  readonly channel: string;
  readonly author: string;
  readonly replyTo: string | undefined;
  readonly text: string;
  /** Whether a user can take it for an answer that is done. */
  readonly complete: boolean;
  /** Whether it is a preview, or what stays of one. */
  readonly preview: boolean;
  /** The request that its Cancel button ends, while it has one. */
  readonly cancels: string | undefined;
  /** What else it offers: answers to a question, or control over a workflow run. */
  readonly offers: readonly ActionButton[];
};

/** A message of the bot. Nobody knows the request of one whose Core ended before it heard that the message exists. */
export type ChatAnswer = ChatMessage & { readonly requestId: string | undefined };

/** Discord as its users see it. It keeps its messages when Core ends. */
export class SimulatedChat {
  readonly server: DiscordServer;
  readonly gateway: DiscordGateway;
  readonly rest: DiscordRest;
  readonly cdn: DiscordCdn;
  readonly output: ChatOutput;
  /** The requests with an answer that Discord refused to take, in part or as a whole. */
  readonly harmed = new Set<string>();
  /** Since when each life of Core reads messages, by the wall clock. It says so once, before it connects. */
  readonly readsSince = new Map<Generation, number>();
  /** By the message, the request that Core wrote it for. */
  readonly #requests = new Map<string, string>();
  /** The messages that Core sent beside its answers. */
  readonly #asides = new Set<string>();
  /** What Core is sending beside its answers. It can end before it hears that the message exists. */
  readonly #asidesToCome = new Set<string>();
  readonly #shown = new WeakMap<object, ChatMessage>();
  readonly #withIds = new Map<string, string>();
  /** These hold until a message changes, or Core says what one is for. */
  #answers: readonly ChatAnswer[] | undefined;
  #finished: ReadonlyMap<string | undefined, string> | undefined;
  readonly #leftovers = new Map<string, readonly string[]>();
  #actions = 0;

  constructor(
    simulation: Simulation,
    options: {
      readonly channels: number;
      /** Whether the channels are direct messages with the bot. */
      readonly direct: boolean;
      readonly outages: boolean;
      readonly output: ChatOutput;
      readonly users?: readonly string[];
      /** Whether the channels are threads of one channel. */
      readonly threads?: boolean;
    },
  ) {
    const { users = [USER], channels: count, direct } = options;
    const channels = Array.from({ length: count }, (_, index) => `channel-${index + 1}`);
    this.server = new DiscordServer(simulation, {
      botName: BOT,
      channels,
      users,
      direct,
      ...(options.threads ? { threads: channels } : {}),
    });
    this.server.onChange(() => this.#forget());
    this.server.onEvent(({ type }) => {
      if (type === "MESSAGE_CREATE") this.#noteAside(this.server.messages.at(-1)!);
    });
    this.gateway = new DiscordGateway(this.server);
    this.rest = new DiscordRest(this.server, options.outages);
    this.cdn = new DiscordCdn(simulation);
    this.output = options.output;
  }

  #forget(): void {
    this.#answers = undefined;
    this.#finished = undefined;
    this.#leftovers.clear();
  }

  /** Puts names in the place of IDs, as in `discord:channel-1:message-1`. */
  named(text: string): string {
    return this.server.named(text);
  }

  /** The reverse of `named`. */
  withIds(text: string): string {
    const known = this.#withIds.get(text);
    if (known !== undefined) return known;
    const replaced = text.replaceAll(/\b(?:channel|message)-\d+\b/gu, (name) =>
      this.server.idOf(name),
    );
    this.#withIds.set(text, replaced);
    return replaced;
  }

  write(input: {
    readonly channel: string;
    readonly id: string;
    readonly text: string;
    readonly replyTo?: string;
    readonly user?: string;
    readonly attachments?: readonly Attachment[];
    /** How long before the case it was written. */
    readonly ageMs?: number;
  }): void {
    const { id: name, user = USER, ...rest } = input;
    this.server.write({ name, user, ...rest });
  }

  /** The author changes the text of a message. */
  edit(id: string, text: string): void {
    this.server.edit(this.server.idOf(id), { content: text });
  }

  react(id: string, emoji: string, user = USER): void {
    react(this.server, { message: id, user, emoji });
  }

  /** `/lilac divider`: what the bot knows of the conversation ends here. */
  divide(channel: string, user = USER): void {
    this.#actions += 1;
    const name = `command-${this.#actions}`;
    this.server.interactions.type(name, user, channel, "lilac", "divider");
  }

  /** Somebody deletes a message, their own or, as a moderator, any other. */
  delete(id: string): void {
    this.server.delete(this.server.idOf(id));
  }

  /** Presses the Cancel button of a message of the bot. */
  pressCancel(id: string, user = USER): void {
    const press = cancelButtonOf(this.server.get(id)!);
    if (press === undefined) return;
    this.press(id, press, user);
  }

  /** Presses a button by what it sends, also one that is no longer there. Returns the name of the interaction. */
  press(id: string, press: string, user = USER): string {
    this.#actions += 1;
    const name = `press-${this.#actions}`;
    this.server.interactions.send(name, user, id, { press });
    return name;
  }

  /** Sends the form that Discord shows after the press of a button, and tells whether there is one. */
  fill(id: string, press: string, text: string, user = USER): boolean {
    const { form } = this.server.interactions.get(press);
    if (!form) return false;
    this.#actions += 1;
    const act = { form: form.id, field: form.field, text };
    this.server.interactions.send(`form-${this.#actions}`, user, id, act);
    return true;
  }

  /** Chooses the command that cancels the request of a message from its menu. */
  cancelRequestOf(id: string, user = USER): string {
    this.#actions += 1;
    const name = `command-${this.#actions}`;
    this.server.interactions.send(name, user, id, { command: CANCEL_COMMAND });
    return name;
  }

  /** Oldest first. */
  list(channel: string): readonly ChatMessage[] {
    return this.server.in(channel).map((message) => this.#show(message));
  }

  /** What the bot has written in all channels. */
  get answers(): readonly ChatAnswer[] {
    this.#answers ??= [...this.server.channels.keys()].flatMap((id) =>
      this.answersIn(this.named(id)),
    );
    return this.#answers;
  }

  /** What the finished answers of a request say together. A steer ends one answer and begins the next. */
  finishedFor(requestId: string): string {
    this.#finished ??= this.#finishedTexts();
    return this.#finished.get(requestId) ?? "";
  }

  #finishedTexts(): ReadonlyMap<string | undefined, string> {
    const texts = new Map<string | undefined, string>();
    for (const { requestId, complete, text } of this.answers)
      if (complete) texts.set(requestId, (texts.get(requestId) ?? "") + text);
    return texts;
  }

  answersIn(channel: string): readonly ChatAnswer[] {
    return this.list(channel)
      .filter(({ author }) => author === BOT)
      .map((message) => ({ ...message, requestId: this.#requests.get(message.id) }));
  }

  /** What a message of the bot has said last, also when it is deleted. */
  saidBy(id: string): ChatAnswer | undefined {
    const message = this.server.get(id);
    return message && { ...this.#show(message), requestId: this.#requests.get(id) };
  }

  /** Core has learned that a message exists that it wrote for a request. */
  assign(id: string, requestId: string): void {
    this.#requests.set(id, requestId);
    this.#asides.delete(id);
    this.#forget();
  }

  /** Core has learned that a message exists that is no part of an answer. */
  setAside(id: string): void {
    this.#asides.add(id);
    this.#forget();
  }

  /** Core sends a message that is no part of an answer. */
  sendsAside(text: string): void {
    this.#asidesToCome.add(text);
  }

  #noteAside(message: Message): void {
    if (!message.own || !this.#asidesToCome.delete(textOf(message))) return;
    this.setAside(message.name);
  }

  repliesTo(id: string): readonly ChatMessage[] {
    const channel = this.server.get(id)?.channel;
    return channel ? this.list(channel).filter(({ replyTo }) => replyTo === id) : [];
  }

  /** All that the bot shows for a message, as one text. */
  answerTo(id: string): Answer {
    return answerTo(this.server, id);
  }

  /** The files that the bot has sent, by their names. */
  filesIn(channel: string): readonly string[] {
    return this.server
      .in(channel)
      .filter(({ own }) => own)
      .flatMap(({ payload }) => payload.attachments.map(({ filename }) => filename));
  }

  /** Messages that still promise more, or that still offer to cancel. */
  leftoversIn(channel: string): readonly string[] {
    const known = this.#leftovers.get(channel);
    if (known) return known;
    const found = this.#findLeftovers(channel);
    this.#leftovers.set(channel, found);
    return found;
  }

  #findLeftovers(channel: string): readonly string[] {
    const origin = {
      requestOf: (name: string) => this.#requests.get(name),
      isAside: (name: string) => this.#asides.has(name),
    };
    return leftoversIn(this.server, channel, origin).map(({ name }) => name);
  }

  /** Those among all that the bot shows for one message. */
  leftoversFor(id: string): readonly string[] {
    return leftoversFor(this.server, id).map(({ name }) => name);
  }

  #show(message: Message): ChatMessage {
    const known = this.#shown.get(message.payload);
    if (known) return known;
    const button = cancelButtonOf(message);
    const isRelay = !message.own && message.payload.author.id === this.server.bot.id;
    const shown = {
      id: message.name,
      channel: message.channel,
      author: isRelay ? RELAY : message.payload.author.username,
      replyTo: message.replyTo,
      text: textOf(message),
      complete: message.own && !button && !isUnfinished(message) && !isPreview(message),
      preview: isPreview(message),
      cancels: button && this.named(requestOf(button)),
      offers: actionButtonsOf(message),
    };
    this.#shown.set(message.payload, shown);
    return shown;
  }
}

/**
 * `lilac_cancel:v2:<channel>:m:<message>`, as discord-cancel.ts writes it for the request of a message, and
 * `lilac_cancel:v1:<channel>:<request>` for another one.
 */
function requestOf(button: string): string {
  const [, version, channel, kind, message] = button.split(":");
  if (version === "v1") return Buffer.from(kind!, "base64url").toString();
  return kind === "m" ? `discord:${channel}:${message}` : button;
}

/** What `surface.discord` of the configuration needs for this chat. */
export function chatConfig(chat: SimulatedChat, directory: string): object {
  const { server, output } = chat;
  const channels = [...server.channels.keys()];
  return {
    botName: BOT,
    tokenEnv: TOKEN_ENV,
    dbPath: path.join(directory, "discord-surface.db"),
    ...(server.direct ? { allowedChannelIds: channels } : { allowedGuildIds: [server.guildId] }),
    ...(output === "inline" ? { outputMode: "inline" } : {}),
    ...(output === "preview" ? { outputPreviewDelay: 0 } : {}),
  };
}

export type ConnectedChat = {
  readonly adapter: DiscordAdapter;
  /** The messages that Core has indexed. The router reads the context of a request from it. */
  readonly searchStore: DiscordSearchStore;
  /** Indexes the events of the adapter. */
  startIndexer(): Promise<{ stop(): Promise<void> }>;
};

/** Notes which message belongs to which request or to none, and which request Discord has failed. */
function recordOutputs(adapter: DiscordAdapter, chat: SimulatedChat): void {
  const send = adapter.sendMsg.bind(adapter);
  adapter.sendMsg = async (...args) => {
    const [, { text }] = args;
    if (text) chat.sendsAside(text);
    const sent = await send(...args);
    return sent.tap(({ messageId }) => chat.setAside(chat.named(messageId)));
  };
  const start = adapter.startOutput.bind(adapter);
  adapter.startOutput = async (session, options = {}) => {
    const requestId = chat.named(options.requestId ?? "");
    const started = await start(session, {
      ...options,
      onMessageCreated(message) {
        chat.assign(chat.named(message.messageId), requestId);
        options.onMessageCreated?.(message);
      },
    });
    if (started.isErr()) chat.harmed.add(requestId);
    return started.map((stream) => {
      const watched =
        <Args extends readonly unknown[], Done extends { isErr(): boolean }>(
          act: (...args: Args) => Promise<Done>,
        ) =>
        async (...args: Args): Promise<Done> => {
          const done = await act(...args);
          if (done.isErr()) chat.harmed.add(requestId);
          return done;
        };
      return {
        postsWholeText: stream.postsWholeText,
        push: watched(stream.push.bind(stream)),
        finish: watched(stream.finish.bind(stream)),
        abort: watched(stream.abort.bind(stream)),
      };
    });
  };
}

/**
 * Discord for one instance of Core: production's own adapter, with the client of discord.js and the databases that
 * it uses, over a simulated network.
 */
export function createChatAdapter(input: {
  readonly generation: Generation;
  readonly chat: SimulatedChat;
  readonly core: CoreProduction;
  readonly config: CoreConfig;
  /** How the indexer learns of changes. */
  readonly getConfig?: () => Promise<CoreConfig>;
  readonly directory: string;
  readonly fatal: (error: Error) => void;
  /** Keeps the warnings and errors of the adapter. */
  readonly keepLog?: ReturnType<typeof keepLogs>;
  readonly cancelMessage?: DiscordAdapterOptions["cancelMessage"];
}): ConnectedChat {
  const { generation, chat, core, config } = input;
  process.env[TOKEN_ENV] = "simulated";
  simulateNetwork(generation, {
    request: (url, options) => chat.rest.request(generation, url, options),
    connect: (url) => chat.gateway.connect(generation, url),
  });
  const adapter = new core.adapter.DiscordAdapter({
    config,
    cancelMessage: input.cancelMessage,
    reportFatalPanic: input.fatal,
  });
  const log =
    (level: LogEntry["level"]) =>
    (message: string, context: LogEntry["context"] = {}): void => {
      generation.note(`logs ${chat.named(message)}`);
      input.keepLog?.({ generation, level, message, context });
    };
  const info = (message: string, { since }: { since?: number } = {}): void => {
    if (message !== LOG_OF_START || chat.readsSince.has(generation)) return;
    generation.note(`logs ${message}`);
    chat.readsSince.set(generation, since!);
  };
  Reflect.set(adapter, "logger", { debug() {}, info, warn: log("warn"), error: log("error") });
  // `disconnect` closes it in an orderly stop.
  generation.onEnd(() => (Reflect.get(adapter, "store") as { close(): void } | null)?.close());
  recordOutputs(adapter, chat);
  const searchStore = new core.searchStore.DiscordSearchStore(
    path.join(input.directory, "discord-search.db"),
  );
  generation.onEnd(() => searchStore.close());
  const search = new core.searchStore.DiscordSearchService({ adapter, store: searchStore });
  return {
    adapter,
    searchStore,
    startIndexer: () =>
      core.indexer.startDiscordSearchIndexer({
        eventSource: adapter,
        search,
        getConfig: input.getConfig ?? (async () => config),
      }),
  };
}
