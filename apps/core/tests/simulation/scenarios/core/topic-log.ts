import type { SimulatedRedis } from "../../models/redis";

type Entry = { readonly id: string; readonly fields: Readonly<Record<string, string>> };

/** Follows what is published to a topic, and in which order one of its readers takes it for handled. */
export class TopicLog {
  readonly #streamKey: string;
  #newest = "";
  #acknowledged = 0;

  constructor(
    private readonly redis: SimulatedRedis,
    private readonly topic: string,
    private readonly reader: RegExp,
  ) {
    this.#streamKey = redis.streamKey(topic);
  }

  /** What is new since the last call. */
  published(): readonly Entry[] {
    const entries = this.redis.streams.get(this.topic) ?? [];
    const last = entries.at(-1);
    if (!last || String(last.id) === this.#newest) return [];
    const known = entries.findLastIndex(({ id }) => String(id) === this.#newest);
    this.#newest = String(last.id);
    return entries.slice(known + 1).map(({ id, fields }) => ({ id: String(id), fields }) as Entry);
  }

  /** The IDs that the reader has acknowledged since the last call. */
  handled(): readonly string[] {
    const { acknowledgements } = this.redis;
    const recent = acknowledgements.slice(this.#acknowledged);
    this.#acknowledged = acknowledgements.length;
    return recent
      .filter(({ streamKey, group }) => streamKey === this.#streamKey && this.reader.test(group))
      .map(({ id }) => id);
  }
}
