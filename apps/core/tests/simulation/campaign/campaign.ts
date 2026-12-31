import { hostNow } from "../engine/globals";
import { conditionOf, decisionKind, seededRandom } from "../engine/decisions";
import { scenarioNamed } from "../scenarios";
import { causeOf } from "./cause";
import { combined, Corpus, nearbyParameters, type CorpusEntry } from "./corpus";
import {
  addVariant,
  failureOf,
  findingFor,
  isUnexamined,
  matchingVariant,
  wantsVariant,
  type Failure,
} from "./findings";
import { hashesOf } from "./features";
import { WorkerPool, type JobOutcome } from "./pool";
import type { CaseReport, Job, RecordedDecisions } from "./protocol";
import type { CampaignSettings, CampaignState, CampaignStore } from "./state";

const CASES_PER_BATCH = 40;
/** One case in this many runs twice, and both runs must do the same. A prime, so that every scenario gets its turn. */
const REPEAT_EVERY = 53;
const MINIMIZED_PER_ROUND = 16;
/** Of what looks like the same failure. */
const MINIMIZED_ALIKE = 3;
const FRESH = 0.5;
const COMBINED = 0.3;
const OTHER_PARAMETERS = 0.3;
/** A failure that ends more than this part of the cases of a scenario is avoided in most of the later ones. */
const FREQUENT = 0.01;
const AVOIDING = 0.75;
/** Logs that more than this part of the cases of a scenario have. */
const ROUTINE = 0.1;
const CONTROL_FAILURES_BEFORE_HALT = 3;
const EXPLORE_SHARES = 64;

export type CampaignLimits = {
  readonly durationMs: number;
  readonly cases: number;
  readonly bytes: number;
};

function mix(seed: number, index: number): number {
  return Number(Bun.hash(`${seed}/${index}`) & 0xffff_ffffn);
}

/** The order in which the scenarios take turns, with each as often as its share. */
function turnsOf(active: readonly string[]): readonly string[] {
  const shares = active.map((name) => [name, scenarioNamed(name).share ?? 1] as const);
  const longest = Math.max(...shares.map(([, share]) => share));
  return Array.from({ length: longest }, (_, turn) =>
    shares.filter(([, share]) => share > turn).map(([name]) => name),
  ).flat();
}

/**
 * Work happens in rounds. What a round runs depends only on the campaign's seed and on what the rounds
 * before it found, so the number of workers changes the speed and nothing else. The exception is the round
 * during which the time ends: only the cases that finished count, and the others never run.
 */
export class Campaign {
  constructor(
    private readonly settings: CampaignSettings,
    private readonly store: CampaignStore,
    private readonly state: CampaignState,
    private readonly pool: WorkerPool,
    private readonly log: (line: string) => void,
  ) {}

  async explore(deviations: number): Promise<void> {
    for (const name of this.settings.scenarios) {
      const scenario = scenarioNamed(name);
      for (const parameters of scenario.exhaustive) {
        const jobs = Array.from({ length: EXPLORE_SHARES }, (_, index): Job => ({
          kind: "explore",
          index,
          scenario: name,
          parameters,
          deviations,
          share: { index, of: EXPLORE_SHARES },
        }));
        const before = this.state.totals.cases;
        await this.#round(jobs, 1);
        this.log(
          `${name} ${JSON.stringify(parameters)}: ${this.state.totals.cases - before} cases with at most ${deviations} deviations`,
        );
      }
    }
  }

  async run(limits: CampaignLimits, stopping: AbortSignal): Promise<string> {
    const timeIsOver = AbortSignal.timeout(limits.durationMs);
    for (;;) {
      const active = this.settings.scenarios.filter((name) => !this.state.halted[name]);
      if (active.length === 0) return "every scenario is halted";
      if (stopping.aborted) return "it was asked to stop";
      if (timeIsOver.aborted) return "its time is over";
      const left = limits.cases - this.state.nextIndex;
      if (left <= 0) return "every case has run";
      if ((await this.store.bytes()) > limits.bytes) return "its disk budget is used";
      const count = Math.min(left, this.settings.casesPerRound);
      const turns = turnsOf(active);
      const planned = Array.from({ length: count }, (_, offset) =>
        this.#plan(this.state.nextIndex + offset, active, turns),
      );
      await this.#round(planned, CASES_PER_BATCH, timeIsOver);
      this.state.nextIndex += count;
      await this.store.save(this.state);
      this.#progress();
    }
  }

  #plan(index: number, active: readonly string[], turns: readonly string[]): Job {
    const { seed } = this.settings;
    const random = seededRandom(mix(seed, index));
    const control = active[index % this.settings.casesPerRound];
    if (control !== undefined) {
      const parameters = scenarioNamed(control).parameters(random);
      return { kind: "control", index, scenario: control, parameters };
    }
    const scenario = turns[index % turns.length]!;
    const base = {
      index,
      scenario,
      seed: mix(seed, -1 - index),
      repeat: index % REPEAT_EVERY === 0,
      avoid: random() < AVOIDING ? this.#frequentFailures(scenario) : [],
    };
    const corpus = this.#corpus(scenario);
    if (corpus.size === 0 || random() < FRESH) return { kind: "seed", ...base };
    const entry = corpus.pick(random);
    const parameters =
      random() < OTHER_PARAMETERS
        ? nearbyParameters(scenarioNamed(scenario), entry.parameters, random)
        : entry.parameters;
    const decisions = this.#withoutFailure(entry, random);
    if (random() >= COMBINED) return { kind: "mutate", ...base, parameters, decisions };
    const second = this.#withoutFailure(corpus.pick(random), random);
    return {
      kind: "mutate",
      ...base,
      parameters,
      decisions: combined(decisions, second, random),
    };
  }

  #frequentFailures(scenario: string): readonly (readonly string[])[] {
    const enough = Math.max(20, FREQUENT * (this.state.ran[scenario] ?? 0));
    return this.state.findings
      .filter((finding) => finding.scenario === scenario && finding.kind === "violation")
      .flatMap(({ variants }) => variants)
      .filter(({ conditions, occurrences }) => conditions.length > 0 && occurrences > enough)
      .map(({ conditions }) => conditions);
  }

  /** What a case did before it failed is worth a second look, without one of the conditions that made it fail. */
  #withoutFailure(entry: CorpusEntry, random: () => number): RecordedDecisions {
    const { failure, decisions } = entry;
    const finding = this.state.findings.find(({ key }) => key === failure);
    const conditions = finding && matchingVariant(finding, decisions)?.conditions;
    if (!conditions || conditions.length === 0) return decisions;
    const removed = conditions[Math.floor(random() * conditions.length)];
    return Object.fromEntries(
      Object.entries(decisions).filter(([key, value]) => conditionOf(key, value) !== removed),
    );
  }

  async #round(planned: readonly Job[], perBatch: number, timeIsOver?: AbortSignal): Promise<void> {
    const startedAt = hostNow();
    const batches = Array.from({ length: Math.ceil(planned.length / perBatch) }, (_, batch) =>
      planned.slice(batch * perBatch, (batch + 1) * perBatch),
    );
    const outcomes = await this.pool.run(batches, timeIsOver);
    const failures: Failure[] = [];
    for (const job of planned) {
      const outcome = outcomes.get(job.index);
      if (outcome) failures.push(...this.#account(job, outcome));
      else if (!timeIsOver?.aborted) throw new Error(`Job ${job.index} has no outcome`);
    }
    await this.#group(failures);
    for (const [name, corpus] of this.#corpora) this.state.corpora[name] = corpus.save();
    this.state.totals.rounds += 1;
    this.state.totals.hostMs += hostNow() - startedAt;
  }

  #account(job: Job, outcome: JobOutcome): Failure[] {
    const { totals } = this.state;
    const failures: Failure[] = [];
    if (outcome.failure !== undefined) {
      totals.incomplete += 1;
      const { scenario } = job;
      failures.push({
        scenario,
        key: `${scenario}/host/${outcome.failure}`,
        kind: "host",
        detail: `${outcome.failure} during ${JSON.stringify(job)}`,
      });
    }
    for (const report of outcome.reports) {
      totals.cases += 1;
      totals.events += report.events;
      totals.virtualMs += report.virtualMs;
      totals.crashes += report.crashes;
      if (report.outcome.kind === "violation") totals.violations += 1;
      for (const key of Object.keys(report.decisions)) {
        const kind = decisionKind(key);
        totals.faults[kind] = (totals.faults[kind] ?? 0) + 1;
      }
      this.state.digest = Bun.hash(`${this.state.digest}${job.index}${report.traceHash}`).toString(
        16,
      );
      const failure = failureOf(job.scenario, report);
      this.state.ran[job.scenario] = (this.state.ran[job.scenario] ?? 0) + 1;
      this.#corpus(job.scenario).add(report, failure?.key);
      if (failure) failures.push(failure);
    }
    if ("repeat" in job && job.repeat) totals.repeated += 1;
    if (job.kind === "control") this.#checkControl(job.scenario, failures);
    return failures;
  }

  readonly #corpora = new Map<string, Corpus>();

  #corpus(scenario: string): Corpus {
    const existing = this.#corpora.get(scenario);
    if (existing) return existing;
    const loaded = new Corpus(this.state.corpora[scenario]);
    this.#corpora.set(scenario, loaded);
    return loaded;
  }

  /** A case without faults must pass. When it does not, results of that scenario mean nothing. */
  #checkControl(scenario: string, failures: readonly Failure[]): void {
    const failed = failures.length === 0 ? 0 : (this.state.failedControls[scenario] ?? 0) + 1;
    this.state.failedControls[scenario] = failed;
    if (failed < CONTROL_FAILURES_BEFORE_HALT) return;
    this.state.halted[scenario] = `${failed} control cases in a row failed: ${failures[0]!.detail}`;
    this.log(`${scenario} halted. ${this.state.halted[scenario]}`);
  }

  async #group(failures: readonly Failure[]): Promise<void> {
    const unexplained: Array<Failure & { readonly report: CaseReport; readonly cause: string }> =
      [];
    for (const failure of failures) {
      const finding = findingFor(this.state, failure);
      finding.occurrences += 1;
      const { report } = failure;
      if (!report) continue;
      const cause = this.#causeOf(failure.scenario, report);
      const unexplainedFailure = { ...failure, report, cause };
      const variant = matchingVariant(finding, report.decisions);
      if (isUnexamined(finding, unexplainedFailure) || (!variant && wantsVariant(finding))) {
        unexplained.push(unexplainedFailure);
      }
    }
    const chosen = this.#spread(unexplained);
    const jobs = chosen.map(({ scenario, report }, index): Job => {
      const { parameters, decisions } = report;
      return { kind: "minimize", index, scenario, parameters, decisions };
    });
    const reduced = await this.pool.run(jobs.map((job) => [job]));
    for (const [index, failure] of chosen.entries()) {
      const finding = findingFor(this.state, failure);
      if (finding.variants.length === 0)
        this.log(`${finding.id} ${finding.key}: ${finding.detail}`);
      if (isUnexamined(finding, failure)) finding.examined?.push(failure.cause);
      const smallest = reduced.get(index)?.reports[0] ?? failure.report;
      await addVariant({
        store: this.store,
        revision: this.settings.revision,
        finding,
        original: failure.report,
        smallest,
        cause: this.#causeOf(failure.scenario, smallest),
      });
    }
    // Only now, because the first failures of a finding come before its variants.
    for (const failure of failures) {
      const { report } = failure;
      const variant = report && matchingVariant(findingFor(this.state, failure), report.decisions);
      if (variant) variant.occurrences += 1;
    }
  }

  #causeOf(scenario: string, report: CaseReport): string {
    const corpus = this.#corpus(scenario);
    const often = ROUTINE * (this.state.ran[scenario] ?? 0);
    return causeOf(report, (kind) => corpus.hits(hashesOf([kind])[0]!) > often);
  }

  /** Takes the first case of every cause, then the second of each, so that a frequent one hides none. */
  #spread<T extends Failure>(failures: readonly T[]): T[] {
    const groups = Map.groupBy(failures, ({ key, cause }) => `${key} ${cause}`);
    const chosen: T[] = [];
    for (let position = 0; position < MINIMIZED_ALIKE; position += 1) {
      const row = [...groups.values()].flatMap((group) => group.slice(position, position + 1));
      if (row.length === 0) break;
      chosen.push(...row);
    }
    return chosen.slice(0, MINIMIZED_PER_ROUND);
  }

  #progress(): void {
    const { totals, findings } = this.state;
    if (totals.rounds % 10 !== 0) return;
    const features = [...this.#corpora.values()].reduce((sum, corpus) => sum + corpus.features, 0);
    this.log(
      `${totals.cases} cases, ${(totals.virtualMs / 86_400_000).toFixed(1)} simulated days, ` +
        `${features} features, ${findings.length} findings`,
    );
  }
}
