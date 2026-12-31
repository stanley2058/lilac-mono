import type { Generation, Simulation } from "../engine/simulation";
import type { SimulatedRedis } from "../models/redis";
import { compareStreamIds, parseStreamId } from "../models/redis-streams";

/** Requires that a reader without a group gets every entry of a topic, in order and once. */
export class TailReader {
  /** The last entry that it has read, or after which it has started. */
  #last = "0-0";
  #start = "0-0";
  #expecting = false;
  readonly #early: string[] = [];

  constructor(
    private readonly options: {
      readonly simulation: Simulation;
      readonly redis: SimulatedRedis;
      readonly topic: string;
      readonly generation: Generation;
      readonly offset: string;
    },
  ) {}

  get generation(): Generation {
    return this.options.generation;
  }

  #ids(): string[] {
    const { redis, topic } = this.options;
    return (redis.streams.get(topic) ?? []).map(({ id }) => id);
  }

  /** A reader from "now" may also see what arrived while it subscribed. */
  expect(): void {
    if (this.options.offset === "now") this.#start = this.#ids().at(-1) ?? "0-0";
    this.#last = this.#start;
    this.#expecting = true;
    for (const id of this.#early) this.#require(id);
  }

  read(id: string): void {
    if (this.#expecting) this.#require(id);
    else this.#early.push(id);
  }

  #require(id: string): void {
    if (!isAfter(id, this.#start)) return;
    const ids = this.#ids();
    const expected = this.#next();
    if (id !== expected) {
      this.options.simulation.violation({
        invariant: "tail-reads-every-entry",
        operation: `offset ${this.options.offset}`,
        detail: `${this.generation.id} read note ${ids.indexOf(id) + 1} instead of note ${ids.indexOf(expected ?? "") + 1}`,
      });
    }
    this.#last = id;
  }

  #next(): string | undefined {
    return this.#ids().find((id) => isAfter(id, this.#last));
  }

  get misses(): boolean {
    return this.#next() !== undefined;
  }
}

function isAfter(left: string, right: string): boolean {
  return compareStreamIds(parseStreamId(left), parseStreamId(right)) > 0;
}
