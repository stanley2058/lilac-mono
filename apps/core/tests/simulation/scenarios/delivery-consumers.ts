import type { SimulatedRedis } from "../models/redis";
import type { RedisKeyspace } from "../models/redis-commands";

/**
 * Finds the consumers whose name nothing removes from their group any more: those whose registration was gone
 * when their name came back, and those whose registration Redis has lost.
 */
export class UnregisteredConsumers {
  readonly names = new Set<string>();
  readonly #registered = new Set<string>();
  #present: ReadonlySet<string> = new Set();
  readonly #registry: string;

  constructor(
    private readonly redis: SimulatedRedis,
    private readonly topic: string,
    private readonly group: string,
  ) {
    this.#registry = `${redis.streamKey(topic)}:subscription-owners:v1`;
  }

  #registrations(keyspace: RedisKeyspace): Set<string> {
    const registrations = [...(keyspace.hash(this.#registry)?.keys() ?? [])];
    return new Set(registrations.map((text) => (JSON.parse(text) as [string, string])[1]));
  }

  /** Call it after every event. */
  observe(): void {
    const stream = this.redis.keyspace.stream(this.redis.streamKey(this.topic));
    const present = new Set(stream?.groups.get(this.group)?.consumers);
    const before = this.#present;
    this.#present = present;
    const registrations = this.#registrations(this.redis.keyspace);
    for (const name of registrations) this.#registered.add(name);
    for (const name of present) {
      if (before.has(name) || registrations.has(name)) continue;
      if (this.#registered.has(name)) this.names.add(name);
    }
  }

  forgotten(before: RedisKeyspace): void {
    const kept = this.#registrations(this.redis.keyspace);
    for (const name of this.#registrations(before)) if (!kept.has(name)) this.names.add(name);
  }
}
