import type { Domain } from "../engine/decisions";
import type { Simulation } from "../engine/simulation";
import type { SimulatedRedis } from "./redis";

/** How many of its last writes a restart takes from Redis. No more than those of the last second are at risk. */
const LOSSES: Domain = ["none", "keeps all", 1, 3, 10, "the last second"];
const DOWNTIMES: Domain = [100, 2_000, 10_000];
/** Longer than ioredis tries again. */
const LONG_DOWNTIME_MS = 40_000;
/** Short, longer than a retry of a publication, and longer than a lease. */
const FULL_TIMES: Domain = [0, 1_000, 15_000, 70_000];

export type RedisFaultOptions = {
  /** Redis restarts, and with "recent" it can lose what it wrote in about the last second. */
  readonly restarts?: "keeps all" | "recent";
  /** Lets a restart also lose everything, as when its volume is gone. */
  readonly losesEverything?: boolean;
  /** Redis has no memory left for a time and refuses what would need more. */
  readonly full?: boolean;
  /** Lets Redis stay away for longer than a client waits. */
  readonly outlastsRetries?: boolean;
};

/**
 * What goes wrong with Redis itself, for all clients at once. Its rates are `redis-restart`, `redis-down` and
 * `redis-full`.
 */
export class RedisFaults {
  readonly #losses: Domain;
  readonly #downtimes: Domain;

  constructor(
    private readonly simulation: Simulation,
    private readonly redis: SimulatedRedis,
    private readonly options: RedisFaultOptions,
  ) {
    const { restarts, losesEverything, outlastsRetries } = options;
    const recent: Domain = restarts === "recent" ? LOSSES : ["none", "keeps all"];
    this.#losses = losesEverything ? [...recent, "everything"] : recent;
    this.#downtimes = outlastsRetries ? [...DOWNTIMES, LONG_DOWNTIME_MS] : DOWNTIMES;
    if (restarts === "recent" || losesEverything) redis.keepJournal();
  }

  disturbAround(event: string): void {
    if (this.options.restarts) this.#restart(event);
    if (!this.options.full || this.redis.isFull) return;
    const full = Number(this.simulation.choose(`redis-full:${event}`, FULL_TIMES));
    if (full > 0) this.redis.fillUp(full);
  }

  #restart(event: string): void {
    // Until then a client would have to lose a connection that it does not have.
    if (this.redis.isCutOff) return;
    const chosen = this.simulation.choose(`redis-restart:${event}`, this.#losses);
    if (chosen === "none") return;
    const downMs = Number(this.simulation.choose(`redis-down:${event}`, this.#downtimes));
    this.redis.restart(lossOf(chosen), downMs);
  }
}

function lossOf(chosen: string | number): number | "all" {
  switch (chosen) {
    case "keeps all":
      return 0;
    case "the last second":
      return Number.POSITIVE_INFINITY;
    case "everything":
      return "all";
    default:
      return Number(chosen);
  }
}
