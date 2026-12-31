import type { Domain } from "../../engine/decisions";
import type { Generation } from "../../engine/simulation";
import type { ChatAnswer } from "../../models/chat";
import type { SimulatedCore } from "../../models/core";
import { OPTIONS, type SimulatedQuestions } from "../../models/questions";
import { KNOWN_FAULTS } from "./known-faults";
import type { CoreState } from "./state";
import { GAPS, type Users } from "./users";

const HEADER = /\b(question-\d+)\.(\d+)\b/u;
/**
 * What a user does with a question. "changed" presses another option after the first one, and "never" leaves the
 * question alone until it expires, or until they cancel a request that would wait for ever.
 */
const ANSWERS: Domain = ["option", "text", "twice", "changed", "late", "never", "never"];
/** The service gives up a question after 10 min, so this comes just before or after that. */
const LATE: Domain = [599_900, 600_000, 600_300];
const GIVES_UP_MS = 60_000;
/** A user who sees that nothing has happened tries again. */
const AGAIN_MS = 20_000;
const TRIES = 5;

/** One answer that a user has given. */
export type Given = {
  readonly question: string;
  readonly part: number;
  readonly value: string;
  readonly at: number;
  readonly core: Generation;
  /** What the user pressed, by the message and what the button sends. */
  readonly message: string;
  readonly press: string;
};

/** What a card asks at this moment. */
export type Card = {
  readonly message: ChatAnswer;
  readonly question: string;
  readonly part: number;
};

export function cardOf(message: ChatAnswer): Card | undefined {
  const [, question, part] = HEADER.exec(message.text) ?? [];
  return question && message.offers.length > 0
    ? { message, question, part: Number(part) }
    : undefined;
}

/** The people who answer the questions of the model. They see only what the chat shows. */
export class QuestionUsers {
  readonly given: Given[] = [];
  readonly #seen = new Set<string>();
  #isHurried = false;

  constructor(
    private readonly state: CoreState,
    private readonly questions: SimulatedQuestions,
    private readonly users: Users,
  ) {}

  /** From now on they answer everything soon. */
  hurry(): void {
    this.#isHurried = true;
    for (const card of this.cards) this.#plan(card, "option", 0);
  }

  /** The cards in the chat that offer an answer. */
  get cards(): readonly Card[] {
    return this.state.chat.answers.flatMap((message) => cardOf(message) ?? []);
  }

  /** Looks for new questions. */
  look(): void {
    const { simulation } = this.state;
    for (const card of this.cards) {
      const key = `${card.question}.${card.part}`;
      if (this.#seen.has(key)) continue;
      this.#seen.add(key);
      const how = this.#isHurried ? "option" : String(simulation.choose(`answers:${key}`, ANSWERS));
      const gap = Number(simulation.choose(`gap:answer(${key})`, GAPS));
      this.#plan(card, how, gap);
    }
  }

  #plan(card: Card, how: string, gap: number): void {
    const { simulation } = this.state;
    const name = `${card.question}.${card.part}`;
    const isSync = this.questions.asked.get(card.question)?.mode === "sync";
    switch (how) {
      case "late":
        if (!isSync) return this.#later(`answers ${name}`, gap, () => this.#choose(card, 0));
        return this.#later(
          `answers ${name} late`,
          Number(simulation.choose(`gap:late(${name})`, LATE)),
          () => this.#press(card, 0),
        );
      case "never":
        if (!isSync)
          this.#later(`gives up ${name}`, GIVES_UP_MS, (core) => {
            const { deliveryId } = this.questions.asked.get(card.question)!;
            if (this.#isOpen(card)) this.users.cancelDelivery(core, deliveryId);
          });
        return;
      case "text":
        return this.#later(`answers ${name}`, gap, () => this.#write(card));
      default:
        return this.#later(`answers ${name}`, gap, () => {
          this.#choose(card, 0);
          if (how === "twice") this.#press(card, 0);
          if (how === "changed") this.#later(`changes ${name}`, 200, () => this.#press(card, 1));
        });
    }
  }

  #userOf(question: string): string {
    return this.state.chat.named(this.questions.askerOf(question)!);
  }

  #later(name: string, delay: number, act: (core: SimulatedCore) => void): void {
    this.users.act(this.state.simulation.uniqueId(name), delay, act);
  }

  /** Whether the chat still shows what the card had. */
  #isOpen(card: Card): boolean {
    const shown = this.state.chat.answers.find(({ id }) => id === card.message.id);
    const [first] = card.message.offers;
    return shown?.offers.some(({ press }) => press === first?.press) ?? false;
  }

  /** A user does not give up before Core is back. */
  #triesAfter(tries: number): number {
    const { now, disturbedUntil } = this.state.simulation;
    return now < disturbedUntil ? tries : tries - 1;
  }

  /** Core can ask again after a restart. The user then sees two cards, and tries the younger one. */
  #next(card: Card): Card {
    const same = this.cards.filter(
      ({ question, part }) => question === card.question && part === card.part,
    );
    if (!KNOWN_FAULTS.has("card-is-sent-twice")) return same.at(-1) ?? card;
    // Only one of them works, and nothing tells which.
    const at = same.findIndex(({ message }) => message.id === card.message.id);
    return same.at(Math.max(at, 0) - 1) ?? card;
  }

  /** Presses an option, and again when the card does not change. */
  #choose(card: Card, option: number, tries = TRIES): void {
    if (!this.#isOpen(card)) return;
    this.#press(card, option);
    if (tries > 1)
      this.#later(`looks at ${card.question}.${card.part}`, AGAIN_MS, () =>
        this.#choose(this.#next(card), option, this.#triesAfter(tries)),
      );
  }

  /** A slow user can press a button that has just gone. */
  #press({ message, question, part }: Card, option: number): void {
    const { press } = message.offers[option]!;
    const value = OPTIONS[option]!;
    this.#note({ message: message.id, question, part, value, press });
    this.state.chat.press(message.id, press, this.#userOf(question));
  }

  /** Opens the form for another answer, and sends it. */
  #write(card: Card, tries = TRIES): void {
    if (!this.#isOpen(card)) return;
    const { chat } = this.state;
    const { message, question, part } = card;
    const { press } = message.offers.at(-1)!;
    const value = `my own answer to ${question}`;
    const user = this.#userOf(question);
    const opened = chat.press(message.id, press, user);
    this.#later(`writes to ${question}.${part}`, 2_000, () => {
      this.#note({ message: message.id, question, part, value, press });
      if (!chat.fill(message.id, opened, value, user)) this.given.pop();
    });
    if (tries > 1)
      this.#later(`looks at ${question}.${part}`, AGAIN_MS, () =>
        this.#write(this.#next(card), this.#triesAfter(tries)),
      );
  }

  #note(given: Omit<Given, "at" | "core">): void {
    const { simulation, live } = this.state;
    this.given.push({ ...given, at: simulation.now, core: live!.generation });
    simulation.note(`user answers ${given.question}.${given.part}: ${given.value}`);
  }
}
