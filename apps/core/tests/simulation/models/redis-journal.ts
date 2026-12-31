import { RedisKeyspace } from "./redis-commands";

/**
 * With `appendfsync everysec`, the default of Redis, a power cut takes the writes of about the last second. PROJECT.md
 * asks for `always`, with which it takes none that Redis has answered.
 */
const UNSAVED_MS = 1_000;

type Effect = (keyspace: RedisKeyspace) => void;
type Write = { readonly at: number; readonly effects: readonly Effect[] };

/**
 * The append-only file of Redis: an older state, and what was written since. A command, a script and a
 * transaction are each one write, so a loss never leaves a part of one.
 */
export class RedisJournal {
  #saved: RedisKeyspace;
  #now: number;
  #open: Effect[] = [];
  readonly #recent: Write[] = [];

  constructor(keyspace: RedisKeyspace, now: number) {
    this.#now = now;
    this.#saved = keyspace.copy(() => this.#now);
  }

  add(effect: Effect): void {
    this.#open.push(effect);
  }

  /** Ends the write that the last effects belong to. */
  seal(now: number): void {
    if (this.#open.length === 0) return;
    this.#recent.push({ at: now, effects: this.#open });
    this.#open = [];
    const unsaved = this.#recent.findIndex(({ at }) => at >= now - UNSAVED_MS);
    this.#save(unsaved);
  }

  #save(count: number): void {
    for (const { at, effects } of this.#recent.splice(0, count)) {
      this.#now = at;
      for (const effect of effects) effect(this.#saved);
    }
  }

  /** What Redis has after a restart that loses this many of its last writes, as far as they are recent. */
  restore(
    now: number,
    lost: number | "all",
  ): { readonly saved: RedisKeyspace; readonly lost: number } {
    if (lost === "all") {
      this.#recent.length = 0;
      this.#saved = new RedisKeyspace(() => this.#now);
      return { saved: this.#saved, lost: Number.POSITIVE_INFINITY };
    }
    const recent = this.#recent.filter(({ at }) => at >= now - UNSAVED_MS).length;
    const gone = Math.min(lost, recent);
    this.#save(this.#recent.length - gone);
    this.#recent.length = 0;
    return { saved: this.#saved, lost: gone };
  }
}
