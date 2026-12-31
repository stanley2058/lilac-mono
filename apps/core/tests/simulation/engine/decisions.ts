export type DecisionValue = number | string;

/** The first value is neutral: the run takes it unless something chose otherwise. */
export type Domain = readonly [DecisionValue, ...DecisionValue[]];

export type Decisions = Readonly<Record<string, DecisionValue>>;

export interface Chooser {
  choose(key: string, domain: Domain): DecisionValue;
  /**
   * Whether this case can deviate in a kind of decision that comes up very often, such as one for each statement
   * of a database. If it cannot, nobody asks. A replay leaves out the kinds in which nothing deviated, so whether
   * a kind is included must not change anything else.
   */
  includes(kind: string): boolean;
}

/** What varies in every scenario that does not say otherwise. */
const COMMON_RATES: Readonly<Record<string, readonly number[]>> = { random: [1] };

/** The part of a key before the first colon. */
export function decisionKind(key: string): string {
  return key.slice(0, key.indexOf(":"));
}

/**
 * What a decision does to a case, without the numbers of its request and instance. A short delay and a long one
 * are the same condition. A refused command and a lost reply are not.
 */
export function conditionOf(key: string, value: DecisionValue): string {
  const name = key.replace(/~?\d+/gu, "");
  return typeof value === "string" ? `${name}=${value}` : name;
}

export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Each case first draws how often it deviates for each kind of decision, and leaves some kinds out. Cases with
 * one frequent fault reach states that an even mix of all faults rarely reaches.
 */
export class SeededChooser implements Chooser {
  readonly #random: () => number;
  readonly #rates = new Map<string, number>();

  constructor(
    seed: number,
    private readonly rates: Readonly<Record<string, readonly number[]>>,
  ) {
    this.#random = seededRandom(seed);
  }

  choose(key: string, domain: Domain): DecisionValue {
    const rate = this.#rateOf(decisionKind(key));
    if (domain.length === 1 || this.#random() >= rate) return domain[0];
    return domain[1 + Math.floor(this.#random() * (domain.length - 1))]!;
  }

  includes(kind: string): boolean {
    return (this.rates[kind] ?? COMMON_RATES[kind]) !== undefined && this.#rateOf(kind) > 0;
  }

  #rateOf(kind: string): number {
    const known = this.#rates.get(kind);
    if (known !== undefined) return known;
    const options = this.rates[kind] ?? COMMON_RATES[kind] ?? [0];
    const rate = options[Math.floor(this.#random() * options.length)]!;
    this.#rates.set(kind, rate);
    return rate;
  }
}

/** Takes the recorded decisions wherever their keys occur, and neutral values everywhere else. */
export class RecordedChooser implements Chooser {
  readonly #kinds: ReadonlySet<string>;

  constructor(
    private readonly decisions: Decisions,
    /** Kinds that come up very often and have to show where they could deviate. */
    kinds: readonly string[] = [],
  ) {
    this.#kinds = new Set([...kinds, ...Object.keys(decisions).map(decisionKind)]);
  }

  choose(key: string, domain: Domain): DecisionValue {
    return this.decisions[key] ?? domain[0];
  }

  includes(kind: string): boolean {
    return this.#kinds.has(kind);
  }
}

/** Follows a retained case, forgets some of its decisions and adds new ones. */
export class MutatingChooser implements Chooser {
  readonly #random: () => number;
  readonly #fresh: SeededChooser;
  readonly #forget: number;
  readonly #kinds: ReadonlySet<string>;

  constructor(
    seed: number,
    private readonly base: Decisions,
    rates: Readonly<Record<string, readonly number[]>>,
  ) {
    this.#random = seededRandom(seed);
    this.#fresh = new SeededChooser(seed + 1, rates);
    this.#forget = this.#random() * 0.3;
    this.#kinds = new Set(Object.keys(base).map(decisionKind));
  }

  choose(key: string, domain: Domain): DecisionValue {
    const kept = this.base[key];
    if (kept !== undefined && this.#random() >= this.#forget) return kept;
    return this.#fresh.choose(key, domain);
  }

  includes(kind: string): boolean {
    return this.#kinds.has(kind) || this.#fresh.includes(kind);
  }
}

/** Takes back the decision that would complete the conditions of a known failure. */
export class AvoidingChooser implements Chooser {
  readonly #missing: readonly Set<string>[];

  constructor(
    private readonly chooser: Chooser,
    causes: readonly (readonly string[])[],
  ) {
    this.#missing = causes.map((conditions) => new Set(conditions));
  }

  choose(key: string, domain: Domain): DecisionValue {
    const value = this.chooser.choose(key, domain);
    if (value === domain[0]) return value;
    const condition = conditionOf(key, value);
    const affected = this.#missing.filter((missing) => missing.has(condition));
    if (affected.some((missing) => missing.size === 1)) return domain[0];
    for (const missing of affected) missing.delete(condition);
    return value;
  }

  includes(kind: string): boolean {
    return this.chooser.includes(kind);
  }
}
