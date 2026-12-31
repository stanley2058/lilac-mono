import { decisionKind } from "../engine/decisions";
import type { Parameters, Scenario } from "../engine/run-case";
import type { CaseReport, RecordedDecisions } from "./protocol";

const ENTRIES = 1_500;
/** Drawn to find parameters that differ in little from those of an entry, and that the scenario allows. */
const PARAMETER_DRAWS = 64;

export type CorpusEntry = {
  readonly parameters: Parameters;
  readonly decisions: RecordedDecisions;
  /** The finding that ended the case, when it did not pass. */
  readonly failure?: string;
  /** What it is the example of. */
  readonly features: readonly number[];
};

export type SavedCorpus = {
  readonly entries: readonly CorpusEntry[];
  /** How many cases had each feature. */
  readonly hits: readonly (readonly [feature: number, cases: number])[];
};

type Held = {
  readonly entry: Omit<CorpusEntry, "features">;
  readonly size: number;
  readonly owned: Set<number>;
};

/**
 * The cases of one scenario that are worth another look. Each feature has one case as its example, and a case
 * that is the example of nothing leaves. The rarer the features of a case are, the more often it is picked.
 */
export class Corpus {
  readonly #hits: Map<number, number>;
  readonly #owners = new Map<number, Held>();
  readonly #held = new Set<Held>();
  #ranking: { readonly entries: readonly Held[]; readonly sums: readonly number[] } | undefined;

  constructor(saved: SavedCorpus = { entries: [], hits: [] }) {
    this.#hits = new Map(saved.hits);
    for (const { features, ...entry } of saved.entries) {
      const held = { entry, size: Object.keys(entry.decisions).length, owned: new Set(features) };
      this.#held.add(held);
      for (const feature of features) this.#owners.set(feature, held);
    }
  }

  get size(): number {
    return this.#held.size;
  }

  get features(): number {
    return this.#hits.size;
  }

  hits(feature: number): number {
    return this.#hits.get(feature) ?? 0;
  }

  add(report: CaseReport, failure?: string): void {
    this.#ranking = undefined;
    const { parameters, decisions } = report;
    const held: Held = {
      entry: { parameters, decisions, ...(failure === undefined ? {} : { failure }) },
      size: Object.keys(decisions).length,
      owned: new Set(),
    };
    for (const feature of report.features) {
      this.#hits.set(feature, this.hits(feature) + 1);
      const owner = this.#owners.get(feature);
      if (owner && !isBetter(held, owner)) continue;
      this.#owners.set(feature, held);
      held.owned.add(feature);
      if (owner) this.#disown(owner, feature);
    }
    if (held.owned.size === 0) return;
    this.#held.add(held);
    if (this.#held.size > ENTRIES) this.#evictCommonest();
  }

  #disown(held: Held, feature: number): void {
    held.owned.delete(feature);
    if (held.owned.size === 0) this.#held.delete(held);
  }

  #evictCommonest(): void {
    const commonest = [...this.#held].reduce((a, b) => (this.#rarity(b) < this.#rarity(a) ? b : a));
    this.#held.delete(commonest);
    for (const feature of commonest.owned) this.#owners.delete(feature);
  }

  #rarity({ owned }: Held): number {
    let sum = 0;
    for (const feature of owned) sum += 1 / this.hits(feature);
    return sum;
  }

  pick(random: () => number): CorpusEntry {
    this.#ranking ??= this.#rank();
    const { entries, sums } = this.#ranking;
    const drawn = random() * sums.at(-1)!;
    const { entry, owned } = entries[sums.findIndex((sum) => drawn < sum)] ?? entries.at(-1)!;
    return { ...entry, features: [...owned] };
  }

  #rank() {
    const entries = [...this.#held];
    let sum = 0;
    return { entries, sums: entries.map((held) => (sum += this.#rarity(held))) };
  }

  save(): SavedCorpus {
    return {
      entries: [...this.#held].map(({ entry, owned }) => ({ ...entry, features: [...owned] })),
      hits: [...this.#hits],
    };
  }
}

/** A much smaller case is a better example, and one that passed is better than one that ended early. */
function isBetter(candidate: Held, owner: Held): boolean {
  const failed = candidate.entry.failure !== undefined;
  if (failed !== (owner.entry.failure !== undefined)) return !failed;
  return candidate.size * 2 < owner.size;
}

/** Everything that the first case decides, and some kinds of decisions of the second. */
export function combined(
  first: RecordedDecisions,
  second: RecordedDecisions,
  random: () => number,
): RecordedDecisions {
  const kinds = [...new Set(Object.keys(second).map(decisionKind))];
  const taken = new Set(kinds.filter(() => random() < 0.5));
  const added = Object.entries(second).filter(([key]) => taken.has(decisionKind(key)));
  return { ...Object.fromEntries(added), ...first };
}

/** Values of parameters can depend on each other, so only the scenario can make a set of them. */
export function nearbyParameters(
  scenario: Scenario,
  parameters: Parameters,
  random: () => number,
): Parameters {
  // With one parameter, a near set of them is as good as a random one.
  if (Object.keys(parameters).length < 2) return parameters;
  const distance = (other: Parameters): number =>
    Object.keys(other).filter((name) => other[name] !== parameters[name]).length;
  let nearest = parameters;
  for (let draw = 0; draw < PARAMETER_DRAWS; draw += 1) {
    const drawn = scenario.parameters(random);
    if (distance(drawn) === 0) continue;
    if (nearest === parameters || distance(drawn) < distance(nearest)) nearest = drawn;
    if (distance(nearest) === 1) break;
  }
  return nearest;
}
