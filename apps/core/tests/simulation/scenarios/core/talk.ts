import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Domain } from "../../engine/decisions";
import type { Generation } from "../../engine/simulation";
import { BOT, USER, type ChatMessage } from "../../models/chat";
import { fileText, userFile } from "../../models/discord/cdn";
import { MODELS } from "../../models/core-settings";
import { fileFor, instruction, type Wish } from "../../models/language-model";
import { missingOf } from "./answers";
import { isWaitingForRequest, receptionOf } from "./reception";
import type { CoreState } from "./state";
import { GAPS, type Users } from "./users";

export const GUEST = "guest";
const EMOJI = "🎉";
const MINUTE_MS = 60_000;
/** The numbers of the messages that these people write, and of those that are older than the case. */
const FIRST_OF_TALK = 21;
const FIRST_OF_HISTORY = 101;
const TALKS = 4;
/** How many people write in a row while nobody expects an answer. A prompt has at most eight messages. */
const BURST = 10;

/** What somebody does beside the messages that a case always has. */
const ACTS: Domain = [
  "nothing",
  "guest-plain",
  "guest-mention",
  "edit",
  "delete",
  "delete-answer",
  "react",
  "divide",
  "continue",
  "other-model",
  "cancel-any",
  "reply-any",
  "attach",
  "at-length",
  "want-file",
  "burst",
];
/** What somebody does when nothing disturbs Core any more, before they ask the bot. A prompt must have all of it. */
const CALM: Domain = ["nothing", "edit", "delete", "react", "divide", "continue"];
const CALM_ID = "talk-calm";
/** Long enough for Core to hear of a change. */
const CHANGE_MS = 3_000;

/** How long before the case the last of the older messages was written, in minutes, and the time between two. */
const HISTORIES: Domain = [
  "none",
  "3 last 5 every 1",
  "12 last 30 every 1",
  "4 last 90 every 100",
  "4 last 150 every 1",
];

/** One text of a message, and since when it has it. */
export type Version = { readonly text: string; readonly at: number };

/** What became of a message after it was written. */
export type Fate = {
  readonly versions: Version[];
  deletedAt: number | undefined;
  /** When somebody first put an emoji on it. */
  reactedAt: number | undefined;
};

export type Division = { readonly channel: string; readonly name: string };
export type MenuCancel = {
  readonly channel: string;
  readonly message: string;
  readonly at: number;
  readonly core: Generation;
  /** The message is for the bot, and no request has it yet. */
  readonly isWaiting: boolean;
};

/** What people do in a chat apart from asking the bot: each on their own, beside the messages of `Users`. */
export class Talk {
  readonly fates = new Map<string, Fate>();
  readonly cancels: MenuCancel[] = [];
  /** The messages that ask for the last so many messages, by their name. */
  readonly continues = new Map<string, number>();
  /** The messages that ask for the other model. */
  readonly overrides = new Set<string>();
  /** By the message, the file that comes with it. */
  readonly files = new Map<string, string>();
  /** By the message, the file that it wants in the answer. */
  readonly wanted = new Map<string, string>();
  readonly #total: number;
  #done = 0;
  /** The changes that somebody still has to ask about. */
  #asking = 0;
  /** What somebody still does after the last fault. It is chosen before, because nothing is chosen after that. */
  #lastAct = "nothing";
  #written = FIRST_OF_TALK;

  constructor(
    private readonly state: CoreState,
    private readonly users: Users,
    private readonly directory: string,
  ) {
    this.#total = state.parameters.talk === "lively" ? TALKS : 0;
  }

  get done(): boolean {
    return this.#done >= this.#total && this.#asking === 0;
  }

  begin(): void {
    if (this.#total === 0) return;
    this.#writeHistory();
    this.#lastAct = String(this.state.simulation.choose(`calm:${CALM_ID}`, CALM));
    this.#next(1);
  }

  /** One more act after the last fault. Says whether there is one, once. */
  resume(): boolean {
    const act = this.#lastAct;
    if (act === "nothing") return false;
    this.#lastAct = "nothing";
    const channel = "channel-1";
    this.state.simulation.note(`somebody will ${act} in ${channel}, and nothing disturbs it`);
    // Core can have started just now, and does not count as calm in the same instant.
    this.#asking += 1;
    this.users.act(`does ${CALM_ID}`, CHANGE_MS, () => {
      this.#asking -= 1;
      if (act === "divide" || act === "continue") this.#moveOnAndAsk(CALM_ID, act, channel);
      else this.#changeAndAsk(CALM_ID, act, channel);
    });
    return true;
  }

  /** The messages that the channels had before Core knew them. */
  #writeHistory(): void {
    const { simulation, chat, messages, parameters } = this.state;
    const history = String(simulation.choose("history:chat", HISTORIES));
    const [count, last, every] = [...history.matchAll(/\d+/gu)].map(Number);
    if (count === undefined) return;
    for (let index = 0; index < count; index += 1) {
      const channel = `channel-${1 + (index % Number(parameters.channels))}`;
      const id = `message-${FIRST_OF_HISTORY + index}`;
      const name = `${channel}/${id}`;
      const user = index % 3 === 0 ? GUEST : USER;
      const ageMs = (last! + (count - 1 - index) * every!) * MINUTE_MS;
      const writtenAt = -ageMs;
      messages.set(FIRST_OF_HISTORY + index, {
        name,
        channel,
        id,
        addressed: false,
        interrupts: false,
        writtenAt,
        sentAt: simulation.wallNow - ageMs,
        replyTo: undefined,
        user,
        core: undefined,
      });
      this.fates.set(id, {
        versions: [{ text: name, at: writtenAt }],
        deletedAt: undefined,
        reactedAt: undefined,
      });
      chat.write({ channel, id, text: name, user, ageMs });
    }
  }

  #next(number: number): void {
    const { simulation } = this.state;
    const id = `talk-${number}`;
    const act = String(simulation.choose(`talk:${id}`, ACTS));
    this.users.act(`does ${id}`, Number(simulation.choose(`gap:${id}`, GAPS)), (core) => {
      this.#done += 1;
      this.#do(id, act, core.generation);
      if (number < this.#total) this.#next(number + 1);
    });
  }

  #do(id: string, act: string, core: Generation): void {
    const { simulation, chat, parameters } = this.state;
    if (act === "nothing") return;
    const channel = `channel-${1 + (Number(simulation.choose(`where:${id}`, [0, 1])) % Number(parameters.channels))}`;
    const pick = (among: readonly ChatMessage[]): ChatMessage | undefined => {
      // The newest is the neutral choice, because most acts are about it.
      const distance = Number(simulation.choose(`which:${id}`, [0, 1, 2, 5]));
      return among.at(-1 - distance) ?? among.at(-1);
    };
    const own = chat.list(channel).filter(({ author }) => author !== BOT);
    /** A prompt keeps a message as it first had it. So a change matters most before that, and then for a reply. */
    const among = (messages: readonly ChatMessage[], those: string): readonly ChatMessage[] => {
      if (simulation.choose(`among:${id}`, ["all", those]) === "all") return messages;
      const wanted = messages.filter((message) =>
        those === "new"
          ? !this.state.routed.has(`${channel}/${message.id}`)
          : this.fates.has(message.id) && message.id.startsWith("message-"),
      );
      return wanted.length > 0 ? wanted : messages;
    };
    const answers = chat.answersIn(channel);
    simulation.note(`somebody will ${act} in ${channel}`);
    switch (act) {
      case "guest-plain":
        this.#write({ channel, user: GUEST });
        return;
      case "guest-mention":
        this.#write({ channel, user: GUEST, mention: true, tools: 1 });
        return;
      case "edit":
      case "delete":
        if (this.#isAskedAbout(id)) return this.#changeAndAsk(id, act, channel);
        this.#change(act, pick(among(own, "new")));
        return;
      case "delete-answer":
        this.#deleteAnswer(pick(answers));
        return;
      case "react":
        if (this.#isAskedAbout(id)) return this.#changeAndAsk(id, act, channel);
        this.#change(act, pick(among(chat.list(channel), "new")));
        return;
      case "divide":
        chat.divide(channel, GUEST);
        return;
      case "continue": {
        const count = Number(simulation.choose(`count:${id}`, [8, 2, 20]));
        this.#continue(channel, count);
        return;
      }
      case "other-model":
        this.overrides.add(this.#write({ channel, mention: true, directive: `!m:${MODELS[1]}` }));
        return;
      case "cancel-any": {
        const target = pick(chat.list(channel));
        if (!target) return;
        this.#cancelAt(target, core);
        return;
      }
      case "reply-any": {
        // A reply to the bot that mentions somebody else can be meant for that one, so the gate decides.
        const mention = String(simulation.choose(`mention:${id}`, ["nobody", BOT, GUEST]));
        this.#write({
          channel,
          mention: mention === BOT,
          ...(mention === GUEST ? { directive: `@${GUEST}` } : {}),
          replyTo: pick(among(chat.list(channel), "changed"))?.id,
        });
        return;
      }
      case "attach":
        this.#write({ channel, mention: true, attach: true });
        return;
      case "at-length":
        this.#write({ channel, mention: true, wishes: ["at length"] });
        return;
      case "want-file":
        this.#write({ channel, mention: true, wishes: ["with a file"] });
        return;
      case "burst":
        this.#burst(channel);
        return;
      default:
        simulation.defect(`Nobody knows how to ${act}`);
    }
  }

  #continue(channel: string, count: number): void {
    const directive = `!continue=${count}`;
    this.continues.set(this.#write({ channel, mention: true, directive }), count);
  }

  /** Whether somebody asks the bot about a message soon after it changes. By chance few prompts have such a message. */
  #isAskedAbout(id: string): boolean {
    return this.state.simulation.choose(`about:${id}`, ["nothing", "asks"]) === "asks";
  }

  /** Changes a message that no prompt has yet. In the channels of a mention, only a question brings it into one. */
  #changeAndAsk(id: string, change: string, channel: string): void {
    const { chat, parameters, routed } = this.state;
    const isMention = !this.state.isActive;
    if (isMention) this.#write({ channel, user: GUEST });
    const target = chat
      .list(channel)
      .findLast((message) => message.author !== BOT && !routed.has(`${channel}/${message.id}`));
    // Of a deleted message, only a reply to it can still tell.
    if (isMention && change === "delete")
      this.#write({ channel, user: GUEST, ...(target ? { replyTo: target.id } : {}) });
    const answer = chat.list(channel).findLast(({ author }) => author !== BOT);
    this.#asking += 1;
    this.users.act(`${change}s for ${id}`, CHANGE_MS, () => {
      this.#change(change, target);
      this.users.act(`asks for ${id}`, CHANGE_MS, () => {
        this.#asking -= 1;
        const asked = change === "delete" ? answer : target;
        if (isMention && asked) this.#write({ channel, mention: true, replyTo: asked.id });
        else this.#continue(channel, 20);
      });
    });
  }

  /** Asks about more messages than a prompt has by itself, or about none that came before. */
  #moveOnAndAsk(id: string, act: string, channel: string): void {
    this.#asking += 1;
    if (act === "divide") this.state.chat.divide(channel, GUEST);
    else this.#burst(channel);
    this.users.act(`asks for ${id}`, CHANGE_MS, () => {
      this.#asking -= 1;
      if (act === "divide") this.#write({ channel, mention: true });
      else this.#continue(channel, 20);
    });
  }

  #burst(channel: string): void {
    for (let index = 0; index < BURST; index += 1) this.#write({ channel, user: GUEST });
  }

  #write(input: {
    readonly channel: string;
    readonly user?: string;
    readonly mention?: boolean;
    readonly directive?: string;
    readonly tools?: number;
    readonly wishes?: readonly Wish[];
    readonly attach?: boolean;
    readonly replyTo?: string;
  }): string {
    const { parameters, chat } = this.state;
    const { channel, mention = false, directive, tools = 0, wishes = [], attach, replyTo } = input;
    const index = this.#written;
    this.#written += 1;
    const name = `${channel}/message-${index}`;
    const words = [
      ...(mention ? [`@${BOT}`] : []),
      ...(directive ? [directive] : []),
      instruction(name, tools, wishes),
    ];
    if (attach) this.files.set(name, `${name}/file`);
    const isReplyToBot = chat.answersIn(channel).some(({ id }) => id === replyTo);
    if (wishes.includes("with a file")) {
      this.wanted.set(name, fileFor(name));
      writeFileSync(path.join(this.directory, fileFor(name)), fileText(fileFor(name)));
    }
    this.users.say({
      index,
      channel,
      user: input.user ?? USER,
      text: words.join(" "),
      addressed: this.state.isActive || mention || isReplyToBot,
      ...(replyTo ? { replyTo } : {}),
      ...(attach ? { attachments: [userFile(`${name}/file`)] } : {}),
    });
    return name;
  }

  #fateOf(message: ChatMessage): Fate {
    const known = this.fates.get(message.id);
    if (known) return known;
    const { writtenAt } = [...this.state.messages.values()].find(({ id }) => id === message.id) ?? {
      writtenAt: 0,
    };
    const fate: Fate = {
      versions: [{ text: message.text, at: writtenAt }],
      deletedAt: undefined,
      reactedAt: undefined,
    };
    this.fates.set(message.id, fate);
    return fate;
  }

  #change(change: string, message: ChatMessage | undefined): void {
    if (change === "edit") this.#edit(message);
    if (change === "delete") this.#delete(message);
    if (change === "react") this.#react(message);
  }

  #edit(message: ChatMessage | undefined): void {
    if (!message) return;
    const { simulation, chat } = this.state;
    const { versions } = this.#fateOf(message);
    const text = `${versions[0]!.text} (version ${versions.length + 1})`;
    versions.push({ text, at: simulation.now });
    simulation.note(`${message.id} now says ${chat.named(text)}`);
    chat.edit(message.id, text);
  }

  #delete(message: ChatMessage | undefined): void {
    if (!message) return;
    const { simulation, chat } = this.state;
    this.#fateOf(message).deletedAt = simulation.now;
    const name = `${message.channel}/${message.id}`;
    const written = this.state.messageNamed(name);
    if (written && isWaitingForRequest(this.state, written)) this.state.deletedEarly.add(name);
    simulation.note(`somebody deletes ${message.id}`);
    chat.delete(message.id);
  }

  #deleteAnswer(message: ChatMessage | undefined): void {
    const { requestId } = this.state.chat.answers.find(({ id }) => id === message?.id) ?? {};
    // Nobody deletes a card that they still need.
    if (!requestId) return;
    this.state.damaged.add(requestId);
    this.#delete(message);
  }

  /** Chooses the command in the menu of a message, be it of a user or an answer. */
  #cancelAt({ id, channel }: ChatMessage, core: Generation): void {
    const { simulation, chat, requests, cancelled, routed } = this.state;
    simulation.note(`${GUEST} cancels at ${id}`);
    const command = chat.cancelRequestOf(id, GUEST);
    // Discord tells the user at once that the bot does not react.
    if (receptionOf(this.state) !== "open") return;
    const name = `${channel}/${id}`;
    const at = simulation.now;
    const isWaiting = this.state.messageNamed(name)?.addressed === true && !routed.has(name);
    this.cancels.push({ channel, message: id, at, core, isWaiting });
    // The cancel can still wait when a request comes that has the message in its conversation.
    if (!routed.has(name)) this.state.cancelledEarly.add(`discord:${channel}:${id}`);
    const answer = chat.answers.find((shown) => shown.id === id);
    // Core can wait for the reply of Discord to a message that the chat shows. Its button then tells what it is for.
    const shownFor = answer?.cancels ?? answer?.requestId;
    const cancel = answer && !answer.cancels ? { at, core, menu: command } : { at, core };
    const ofChannel = [...requests.values()].filter((request) => request.channel === channel);
    // The run can have ended while the chat still waits for the rest. The answer then ends with what it shows.
    const unshown = ofChannel.filter(
      (request) =>
        request.outcome &&
        (request.inputs.includes(name) || request.requestId === shownFor) &&
        missingOf(this.state, request) !== undefined,
    );
    for (const { requestId } of unshown) {
      if (!cancelled.has(requestId)) cancelled.set(requestId, { deliveryId: undefined, ...cancel });
    }
    const open = ofChannel.filter((request) => !request.outcome);
    for (const { requestId, names, inputs } of open) {
      const isAbout = inputs.includes(name) || requestId === shownFor;
      if (!isAbout && !names.has(name)) continue;
      if (answer && !answer.cancels && cancelled.get(requestId)?.deliveryId) continue;
      // One that has the message only for context can end too, but nobody has asked for that.
      const run = open.find((other) => other.requestId === requestId && other.queue === "prompt");
      cancelled.set(requestId, { deliveryId: isAbout ? run?.id : undefined, ...cancel });
    }
  }

  #react(message: ChatMessage | undefined): void {
    if (!message) return;
    this.#fateOf(message).reactedAt ??= this.state.simulation.now;
    this.state.chat.react(message.id, EMOJI, GUEST);
  }
}
