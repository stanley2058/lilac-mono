import { MANAGED_REDIS_LEASE_MS, MANAGED_REDIS_MAX_ATTEMPTS } from "@stanley2058/lilac-event-bus";
import type { Generation, Simulation } from "../engine/simulation";
import type { Disturbances } from "../models/disturbances";
import type { SimulatedRedis } from "../models/redis";
import { compareStreamIds, parseStreamId } from "../models/redis-streams";

/** A lease lives 60 s and is renewed every 15 s, so a shorter delay cannot end one. */
const LEASE_MARGIN_MS = 45_000;

export type Ending = "commit" | "retry" | "park-pending" | "dead-letter";

/** One call of the handler. */
export type Run = {
  readonly entry: Entry;
  readonly attempt: number;
  readonly generation: Generation;
  /** Production sets it when it knows that the lease is gone. */
  readonly signal: AbortSignal;
  /** When Redis gave out the lease that it runs under. */
  readonly leasedAt: number;
  ending: Ending | undefined;
};

export type Entry = {
  readonly name: string;
  readonly id: string;
  readonly runs: Run[];
  attempts: number;
  /** Since when Redis has forgotten a part of what came before. */
  forgottenAt: number;
  settledAt: number | undefined;
};

/** What has to be true about each entry of a consumer group, whatever happens to its consumers. */
export class DeliveryLedger {
  readonly entries = new Map<string, Entry>();
  #acknowledged = 0;
  /** How many attempts Redis has counted. The state of an entry is gone with its last command. */
  readonly #attempts = new Map<string, number>();

  constructor(
    private readonly options: {
      readonly simulation: Simulation;
      readonly redis: SimulatedRedis;
      readonly disturbances: Disturbances;
      readonly topic: string;
      readonly group: string;
      readonly ordered: boolean;
      /** Whether a consumer has begun to stop in an orderly way. */
      readonly isStopping: (generation: Generation) => boolean;
    },
  ) {}

  begin(input: Omit<Run, "entry" | "ending"> & { readonly id: string }): Run | undefined {
    this.observe();
    const entry = this.entries.get(input.id);
    // Redis has lost it since it gave it out.
    if (!entry) return undefined;
    const { attempt, generation, signal, leasedAt } = input;
    const run: Run = { entry, attempt, generation, signal, leasedAt, ending: undefined };
    // An answer can take longer than the lease. Such a repeated run is what at-least-once delivery allows.
    if (run.leasedAt + MANAGED_REDIS_LEASE_MS > this.options.simulation.now) {
      this.#requireReason(entry, run);
      this.#requireTurn(run);
    }
    entry.runs.push(run);
    return run;
  }

  /** Entries that are neither settled nor left to an operator. */
  get open(): Entry[] {
    const parked = this.#parked();
    return [...this.entries.values()].filter(
      ({ id, settledAt }) => settledAt === undefined && !parked.has(id),
    );
  }

  /** At least once, but not more often than a failure explains. */
  #requireReason(entry: Entry, run: Run): void {
    const { simulation } = this.options;
    for (const earlier of entry.runs) {
      const reason = this.#reasonToRepeat(earlier);
      if (reason) continue;
      const works = earlier.ending === undefined;
      simulation.violation({
        invariant: works ? "one-handler-at-a-time" : "no-needless-redelivery",
        operation: "beginInvocation",
        detail:
          `${run.generation.id} handles ${entry.name} as attempt ${run.attempt}, although ` +
          `${earlier.generation.id} ${works ? "still works on it" : `ended it with ${earlier.ending}`} ` +
          `as attempt ${earlier.attempt} and nothing has held it up`,
      });
    }
  }

  #reasonToRepeat({ entry, ending, generation, signal, leasedAt }: Run): boolean {
    const { disturbances, isStopping } = this.options;
    if (ending === "retry") return true;
    if (!generation.alive || isStopping(generation)) return true;
    if (entry.forgottenAt >= leasedAt) return true;
    if (signal.aborted && disturbances.hit(generation.process, leasedAt)) return true;
    return disturbances.heldUp(generation, leasedAt) >= LEASE_MARGIN_MS;
  }

  /** An attempt counts once, and an ordered group hands out nothing before what is older. */
  #requireTurn({ entry, attempt, generation }: Run): void {
    const { simulation, ordered } = this.options;
    if (attempt <= entry.attempts || attempt > MANAGED_REDIS_MAX_ATTEMPTS) {
      simulation.violation({
        invariant: "attempts-count-up",
        operation: "beginInvocation",
        detail: `${generation.id} has attempt ${attempt} of ${entry.name} after attempt ${entry.attempts}`,
      });
    }
    entry.attempts = attempt;
    if (!ordered) return;
    const older = this.open.find((open) => compareIds(open.id, entry.id) < 0);
    if (!older) return;
    simulation.violation({
      invariant: "ordered-delivery",
      operation: "beginInvocation",
      detail: `${generation.id} handles ${entry.name}, although ${older.name} is still open`,
    });
  }

  /** Follows what Redis holds, because settled entries are trimmed from the stream. */
  observe(): void {
    const { simulation, redis, topic, group } = this.options;
    for (const { id, fields } of redis.streams.get(topic) ?? []) {
      if (this.entries.has(id)) continue;
      const { name } = (JSON.parse(fields.data!) as { json: { name: string } }).json;
      this.entries.set(id, {
        id,
        name,
        runs: [],
        attempts: 0,
        forgottenAt: Number.NEGATIVE_INFINITY,
        settledAt: undefined,
      });
    }
    this.#observeAcknowledgements();
    const settled = this.#settled();
    for (const entry of this.entries.values()) {
      if (settled(entry.id)) entry.settledAt ??= simulation.now;
      else if (entry.settledAt !== undefined)
        simulation.violation({
          invariant: "settled-entry-stays-settled",
          operation: "xreadgroup",
          detail: `${entry.name} is pending again in ${group}`,
        });
    }
  }

  /** Redis may acknowledge an entry only for a handler that has ended, and never without a trace. */
  #observeAcknowledgements(): void {
    const { simulation, redis, topic, group } = this.options;
    for (; this.#acknowledged < redis.acknowledgements.length; this.#acknowledged += 1) {
      const { streamKey, group: name, id, by } = redis.acknowledgements[this.#acknowledged]!;
      const entry = this.entries.get(id);
      if (!entry || name !== group || streamKey !== redis.streamKey(topic)) continue;
      if (by === "commit" && entry.runs.some(({ ending }) => ending === "commit")) continue;
      if (by === "finalize-terminal" && this.#mayDie(entry)) continue;
      simulation.violation({
        invariant: "settled-entry-has-an-outcome",
        operation: by,
        detail: `${entry.name} left ${group} by ${by}, but its handler ended with ${
          entry.runs.map(({ ending }) => ending ?? "nothing yet").join(", ") || "no run at all"
        }`,
      });
    }
    const letters = redis.deadLetters().length;
    const dead = [...this.entries.values()].filter(
      ({ settledAt, runs }) =>
        settledAt !== undefined && !runs.some(({ ending }) => ending === "commit"),
    );
    if (dead.length <= letters) return;
    simulation.violation({
      invariant: "settled-entry-has-an-outcome",
      operation: "acknowledge",
      detail: `${dead.map(({ name }) => name).join(", ")} ended without a commit, with ${letters} dead letters`,
    });
  }

  #mayDie({ id, runs, attempts }: Entry): boolean {
    if (runs.some(({ ending }) => ending === "dead-letter")) return true;
    // An attempt whose lease ended before its consumer heard of it has no run.
    return (
      attempts === MANAGED_REDIS_MAX_ATTEMPTS ||
      this.#attempts.get(id) === MANAGED_REDIS_MAX_ATTEMPTS
    );
  }

  #settled(): (id: string) => boolean {
    const { redis, topic, group } = this.options;
    if (!redis.groups(topic).includes(group)) return () => false;
    const frontier = parseStreamId(redis.frontier(topic, group)!);
    const pending = redis.pending(topic, group);
    for (const { id, attempt } of pending) this.#attempts.set(id, attempt);
    const open = new Set(pending.map(({ id }) => id));
    return (id) => compareStreamIds(parseStreamId(id), frontier) <= 0 && !open.has(id);
  }

  #parked(): Set<string> {
    const { redis, topic, group } = this.options;
    if (!redis.groups(topic).includes(group)) return new Set();
    return new Set(
      redis
        .pending(topic, group)
        .filter(({ state }) => state === "parked-manual")
        .map(({ id }) => id),
    );
  }

  /** Redis has lost its last writes. What it has never seen cannot be expected of it. */
  forget(): void {
    const { simulation, redis, topic, group } = this.options;
    const stream = redis.keyspace.stream(redis.streamKey(topic));
    for (const entry of this.entries.values()) {
      if (!stream || compareStreamIds(parseStreamId(entry.id), stream.lastId) > 0) {
        simulation.note(`${entry.name} is lost`);
        this.entries.delete(entry.id);
        continue;
      }
      entry.forgottenAt = simulation.now;
      entry.settledAt = undefined;
      entry.attempts = 0;
    }
    if (!redis.groups(topic).includes(group)) return;
    for (const { id, attempt } of redis.pending(topic, group)) {
      const entry = this.entries.get(id);
      if (entry) entry.attempts = attempt;
    }
  }
}

function compareIds(left: string, right: string): number {
  return compareStreamIds(parseStreamId(left), parseStreamId(right));
}
