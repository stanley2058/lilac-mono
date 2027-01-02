import type { DecisionValue, Domain } from "../../engine/decisions";
import { BOT, USER } from "../../models/chat";
import type { Attachment } from "../../models/discord/server";
import type { SimulatedCore } from "../../models/core";
import { instruction } from "../../models/language-model";
import { isBusy } from "../../models/model-conduct";
import { receptionOf } from "./reception";
import type { Calendar } from "./calendar";
import type { CoreState, Message, Request } from "./state";

export const GAPS: Domain = [0, 10, 200, 3_000, 40_000];
/** Core ends a connection to an SSH host that nobody has used for ten minutes. */
const GAPS_WITH_HOST: Domain = [...GAPS, 700_000];
/**
 * What a user does next. What needs an answer or a request of the bot becomes a mention without one. A cancel
 * names the message of a user, and a stop is the button on an answer.
 */
const ACTS: Domain = ["mention", "plain", "reply", "reply-mention", "interrupt", "cancel", "stop"];

/** Whether a user changes their mind about a message after they wrote it. */
const REGRETS: Domain = ["no", "cancel", "stop"];

/** Everything that a user can decide about one message. */
export type Words = {
  readonly index: number;
  readonly channel: string;
  readonly user?: string;
  readonly text: string;
  readonly addressed: boolean;
  readonly interrupts?: boolean;
  readonly replyTo?: string;
  readonly attachments?: readonly Attachment[];
};

/** How long after a change of Core its users write what they have in mind. */
const SOON: Domain = [-1, 0, 10, 300];

type Choices = { readonly act: DecisionValue; readonly tools: DecisionValue };

/** The people who write to the bot. They wait while Core is down. */
export class Users {
  readonly #waiting: Array<() => void> = [];
  readonly #total: number;
  sent = 0;
  /** When one of them last did something. */
  askedAt = 0;
  lastSentAt: number | undefined;
  /** The next message of the case, as long as nobody has written it. */
  #next:
    | { readonly id: string; readonly write: () => void; readonly cancel: () => void }
    | undefined;

  constructor(
    private readonly state: CoreState,
    private readonly calendar: Calendar,
    /** Hears of a message just before somebody writes it. */
    private readonly onWrite?: (message: string) => void,
  ) {
    this.#total = Number(state.parameters.messages);
  }

  /** Whether they have written all that the case chose for them. */
  get done(): boolean {
    return this.sent >= this.#total;
  }

  /** Core is there again. */
  welcome(): void {
    for (const act of this.#waiting.splice(0)) act();
  }

  act(name: string, delay: number, act: (core: SimulatedCore) => void): void {
    const { simulation } = this.state;
    simulation.schedule({
      id: `user ${name}`,
      at: simulation.now + delay,
      owner: undefined,
      run: () => this.#withCore(act),
    });
  }

  /** Something happens to Core. Users do not see that, and may write at this very moment. */
  hurry(moment: string): void {
    const next = this.#next;
    if (!next || !this.#isImpatient) return;
    const { simulation } = this.state;
    const soon = Number(simulation.choose(`hurry:${next.id}@${moment}`, SOON));
    if (soon < 0) return;
    next.cancel();
    this.#next = undefined;
    simulation.schedule({
      id: `user writes ${next.id} now`,
      at: simulation.now + soon,
      owner: undefined,
      run: next.write,
    });
  }

  /** Whether users write without regard to whether Core is there. */
  get #isImpatient(): boolean {
    return this.state.parameters.users === "anytime";
  }

  #withCore(act: (core: SimulatedCore) => void): void {
    const { live } = this.state;
    if (!live?.generation.alive) {
      this.#waiting.push(() => this.#withCore(act));
      return;
    }
    this.askedAt = this.state.simulation.now;
    act(live);
  }

  /** Jobs and questions begin with a tool, so their cases need more of them. */
  #toolsFor(index: number): DecisionValue {
    const { simulation, parameters, model } = this.state;
    if (isBusy(model.conduct.kind)) return simulation.choose(`many:message-${index}`, [0, 2, 3, 5]);
    const needsTools = ["jobs", "questions", "tools", "subagents", "schedules"].includes(
      String(parameters.extra),
    );
    return simulation.choose(`${needsTools ? "wants" : "tools"}:message-${index}`, [0, 1, 2]);
  }

  /** Writes one message after the other, as the case chooses. */
  sendChosen(index: number): void {
    const { simulation } = this.state;
    this.send(index, {
      act: simulation.choose(`act:message-${index}`, ACTS),
      tools: this.#toolsFor(index),
    });
  }

  send(index: number, choices: Choices): void {
    const { simulation, parameters } = this.state;
    const id = `message-${index}`;
    const gaps = parameters.host === "remote" ? GAPS_WITH_HOST : GAPS;
    const gap = Number(simulation.choose(`gap:${id}`, gaps));
    const write = (): void => {
      this.sent += 1;
      this.askedAt = simulation.now;
      this.onWrite?.(id);
      this.#write(index, choices);
      if (index > this.#total) this.lastSentAt = simulation.now;
      if (index < this.#total)
        this.calendar.before(`message-${index + 1}`, () => this.sendChosen(index + 1));
    };
    // The case ends with messages that Core has to answer, so those wait for it.
    if (index > this.#total || !this.#isImpatient) return this.act(`writes ${id}`, gap, write);
    const cancel = simulation.schedule({
      id: `user writes ${id}`,
      at: simulation.now + gap,
      owner: undefined,
      run: () => {
        this.#next = undefined;
        write();
      },
    });
    this.#next = { id, write, cancel };
  }

  #write(index: number, choices: Choices): void {
    const { parameters, chat, isActive } = this.state;
    const channel = `channel-${1 + (index % Number(parameters.channels))}`;
    const id = `message-${index}`;
    const name = `${channel}/${id}`;
    const act = String(choices.act);
    if ((act === "cancel" || act === "stop") && this.#cancel(channel, act)) return;
    const replies = act.startsWith("reply") || (act === "interrupt" && !isActive);
    const replyTo = replies ? chat.answersIn(channel).at(-1)?.id : undefined;
    const mentions = act !== "plain" && !(act === "reply" && replyTo);
    const words = [
      ...(mentions ? [`@${BOT}`] : []),
      ...(act === "interrupt" ? ["!int"] : []),
      instruction(name, Number(choices.tools)),
    ];
    this.say({
      index,
      channel,
      text: words.join(" "),
      addressed: isActive || act !== "plain",
      interrupts: act === "interrupt",
      ...(replyTo ? { replyTo } : {}),
    });
    // The case ends its work with messages of its own, which nobody takes back.
    if (index <= this.#total) this.#regret(id, channel);
  }

  /** Puts a message into the chat, and remembers it. */
  say({ index, addressed, interrupts = false, ...words }: Words): void {
    const { simulation, chat, messages } = this.state;
    const { channel, replyTo, text, user = USER } = words;
    const id = `message-${index}`;
    const name = `${channel}/${id}`;
    simulation.note(`${user} writes ${text}${replyTo ? ` to ${replyTo}` : ""}`);
    chat.write({ ...words, id });
    const message: Message = {
      name,
      channel,
      id,
      addressed,
      interrupts,
      writtenAt: simulation.now,
      sentAt: simulation.wallNow,
      replyTo,
      user,
      core: this.state.core,
    };
    messages.set(index, message);
  }

  #regret(id: string, channel: string): void {
    const { simulation } = this.state;
    const act = String(simulation.choose(`regret:${id}`, REGRETS));
    if (act === "no") return;
    const gap = Number(simulation.choose(`gap:regret(${id})`, GAPS));
    const cancel = (): void => void this.#cancel(channel, act);
    if (!this.#isImpatient) return this.act(`regrets ${id}`, gap, cancel);
    const at = simulation.now + gap;
    simulation.schedule({ id: `user regrets ${id}`, at, owner: undefined, run: cancel });
  }

  /** Ends the request of a delivery over the message that it began with, if it is one of a message. */
  cancelDelivery(core: SimulatedCore, deliveryId: string): void {
    const { simulation, chat, requests, cancelled } = this.state;
    const { requestId, channel } = requests.get(deliveryId)!;
    const first = chat.list(channel).find(({ id }) => requestId === `discord:${channel}:${id}`);
    if (!first) return;
    chat.cancelRequestOf(first.id);
    if (receptionOf(this.state) === "open")
      cancelled.set(requestId, { deliveryId, at: simulation.now, core: core.generation });
  }

  /** Ends a request over the button of its answer, or over the message that it began with. */
  #cancel(channel: string, act: string): boolean {
    const { simulation, chat, requests, cancelled } = this.state;
    const isOpen = ({ queue, outcome }: Request): boolean => queue === "prompt" && !outcome;
    const answer = chat.answersIn(channel).findLast(({ cancels }) => cancels !== undefined);
    const request = [...requests.values()].findLast(
      (candidate) => candidate.channel === channel && isOpen(candidate),
    );
    const requestId = act === "stop" ? answer?.cancels : request?.requestId;
    const first = chat.list(channel).find(({ id }) => requestId === `discord:${channel}:${id}`);
    if (requestId === undefined || (act === "cancel" && !first)) return false;
    const deliveryId = [...requests.values()].findLast(
      (candidate) => candidate.requestId === requestId && isOpen(candidate),
    )?.id;
    const { core } = this.state;
    if (act === "stop") chat.pressCancel(answer!.id);
    else chat.cancelRequestOf(first!.id);
    // Discord tells the user at once that the bot does not react.
    if (core && receptionOf(this.state) === "open")
      cancelled.set(requestId, { deliveryId, at: simulation.now, core });
    return true;
  }
}
