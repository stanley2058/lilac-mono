import { GUEST } from "../../native-production";

const SECRET = "made-up-secret";
const SHOWN = "made-up-name";
/** A program, a log or a database can write some of these in another way. */
const TAILS = ["", ` "it's" \\n`, "&<$HOME>%20", "ü+/=="];

/** One press of the button on a card, with what its user has typed there. */
export type Attempt = {
  /** The ID of the card. */
  readonly card: string;
  readonly by: string;
  readonly kind: "save" | "decline";
  readonly values: Readonly<Record<string, string>>;
  /** Whether a field is empty. */
  readonly isPartial: boolean;
  readonly at: number;
  /** What the host of Core takes for that time. */
  readonly wallAt: number;
  /** What Core has said to it, if the answer has arrived. */
  reply: "accepted" | "refused" | undefined;
};

/** The values that users have made up, each for one field of one attempt. */
export class SecretValues {
  readonly attempts: Attempt[] = [];
  /** Whether a command may have shown the values that are no secrets. */
  areNamesShown = false;
  #count = 0;

  make(isSecret: boolean): string {
    this.#count += 1;
    return isSecret
      ? `${SECRET}-${this.#count}${TAILS[this.#count % TAILS.length]}`
      : `${SHOWN}-${this.#count}`;
  }

  get isEmpty(): boolean {
    return this.#count === 0;
  }

  attemptWith(value: string): Attempt | undefined {
    return this.attempts.find(({ values }) => Object.values(values).includes(value));
  }

  /** What may be nowhere but in the file of a value. */
  get marks(): readonly string[] {
    return this.areNamesShown ? [SECRET] : [SECRET, SHOWN];
  }

  attemptsFor(card: string): readonly Attempt[] {
    return this.attempts.filter((attempt) => attempt.card === card);
  }

  get ofGuest(): readonly Attempt[] {
    return this.attempts.filter(({ by }) => by === GUEST);
  }
}
