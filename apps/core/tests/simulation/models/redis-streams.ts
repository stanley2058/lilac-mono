export type StreamId = { readonly ms: number; readonly sequence: number };
export type StreamEntry = {
  readonly id: string;
  readonly fields: Readonly<Record<string, string>>;
};
export type PendingEntry = {
  readonly id: string;
  consumer: string;
  deliveredAt: number;
  deliveries: number;
};
export type ConsumerGroup = {
  lastDelivered: StreamId;
  readonly pending: PendingEntry[];
  /** By name, when it last asked for entries. */
  readonly consumers: Map<string, number>;
};

/** What a reader sees of a group. Only the keyspace changes one. */
export type ConsumerGroupView = {
  readonly lastDelivered: StreamId;
  readonly pending: readonly Readonly<PendingEntry>[];
  readonly consumers: ReadonlyMap<string, number>;
};
export type StreamView = Pick<SimulatedStream, "entries" | "after" | "hasTrimmedAfter"> & {
  readonly lastId: StreamId;
  readonly groups: ReadonlyMap<string, ConsumerGroupView>;
};

/** What Redis answers with "-ERR ...". */
export class RedisReplyError extends Error {
  override readonly name = "ReplyError";
}

const LOWEST: StreamId = { ms: 0, sequence: 0 };
const HIGHEST: StreamId = { ms: Number.MAX_SAFE_INTEGER, sequence: Number.MAX_SAFE_INTEGER };

export function parseStreamId(text: string, missingSequence = 0): StreamId {
  const match = /^(\d+)(?:-(\d+))?$/u.exec(text);
  if (!match) {
    throw new RedisReplyError("ERR Invalid stream ID specified as stream command argument");
  }
  const sequence = match[2] === undefined ? missingSequence : Number(match[2]);
  return { ms: Number(match[1]), sequence };
}

export function streamIdText({ ms, sequence }: StreamId): string {
  return `${ms}-${sequence}`;
}

export function compareStreamIds(left: StreamId, right: StreamId): number {
  return left.ms - right.ms || left.sequence - right.sequence;
}

type Bound = { readonly id: StreamId; readonly exclusive: boolean };

function bound(text: string, end: "lower" | "upper"): Bound {
  if (text === "-") return { id: LOWEST, exclusive: false };
  if (text === "+") return { id: HIGHEST, exclusive: false };
  const exclusive = text.startsWith("(");
  const missing = end === "lower" ? 0 : HIGHEST.sequence;
  return { id: parseStreamId(exclusive ? text.slice(1) : text, missing), exclusive };
}

/** The place of the first entry for which `isPast` holds, when it holds for all that follow. */
function firstPast(entries: readonly StreamEntry[], isPast: (id: StreamId) => boolean): number {
  let from = 0;
  let to = entries.length;
  while (from < to) {
    const middle = (from + to) >>> 1;
    if (isPast(parseStreamId(entries[middle]!.id))) to = middle;
    else from = middle + 1;
  }
  return from;
}

function within(id: string, lower: Bound, upper: Bound): boolean {
  const at = parseStreamId(id);
  const above = compareStreamIds(at, lower.id);
  const below = compareStreamIds(at, upper.id);
  return (lower.exclusive ? above > 0 : above >= 0) && (upper.exclusive ? below < 0 : below <= 0);
}

/** Entries stay in the order of their ids, and so do the pending entries of each group. */
export class SimulatedStream {
  readonly type = "stream";
  readonly #entries: StreamEntry[] = [];
  #shown: readonly StreamEntry[] | undefined;
  readonly groups = new Map<string, ConsumerGroup>();
  lastId: StreamId = LOWEST;
  /** The last entry that was trimmed. */
  #lastTrimmed: StreamId = LOWEST;

  /** The same array until an entry comes or goes, so that a reader can keep what it has made of it. */
  get entries(): readonly StreamEntry[] {
    this.#shown ??= [...this.#entries];
    return this.#shown;
  }

  copy(): SimulatedStream {
    const copy = new SimulatedStream();
    copy.lastId = this.lastId;
    copy.#lastTrimmed = this.#lastTrimmed;
    copy.#entries.push(...this.#entries);
    for (const [name, { lastDelivered, pending, consumers }] of this.groups) {
      copy.groups.set(name, {
        lastDelivered,
        pending: pending.map((entry) => ({ ...entry })),
        consumers: new Map(consumers),
      });
    }
    return copy;
  }

  append(requested: string, now: number, fields: Readonly<Record<string, string>>): string {
    const id = this.#nextId(requested, now);
    this.lastId = id;
    this.#entries.push({ id: streamIdText(id), fields });
    this.#shown = undefined;
    return streamIdText(id);
  }

  #nextId(requested: string, now: number): StreamId {
    if (requested !== "*") {
      const id = parseStreamId(requested);
      if (compareStreamIds(id, this.lastId) > 0) return id;
      throw new RedisReplyError(
        "ERR The ID specified in XADD is equal or smaller than the target stream top item",
      );
    }
    if (now > this.lastId.ms) return { ms: now, sequence: 0 };
    return { ms: this.lastId.ms, sequence: this.lastId.sequence + 1 };
  }

  range(start: string, end: string, count = Number.POSITIVE_INFINITY): StreamEntry[] {
    const lower = bound(start, "lower");
    const upper = bound(end, "upper");
    const from = firstPast(this.#entries, (id) => {
      const above = compareStreamIds(id, lower.id);
      return lower.exclusive ? above > 0 : above >= 0;
    });
    const to = firstPast(this.#entries, (id) => {
      const below = compareStreamIds(id, upper.id);
      return upper.exclusive ? below >= 0 : below > 0;
    });
    return this.#entries.slice(from, Math.min(Math.max(from, to), from + count));
  }

  /** The offset "$" means the last id that the stream has given out, also when that entry is gone. */
  after(offset: string, count: number): StreamEntry[] {
    const from = offset === "$" ? this.lastId : parseStreamId(offset);
    const at = firstPast(this.#entries, (id) => compareStreamIds(id, from) > 0);
    return this.#entries.slice(at, at + count);
  }

  trimBefore(minimum: string): number {
    const first = parseStreamId(minimum);
    const count = firstPast(this.#entries, (id) => compareStreamIds(id, first) >= 0);
    if (count > 0) this.#shown = undefined;
    const trimmed = this.#entries.splice(0, count);
    if (trimmed.length > 0) this.#lastTrimmed = parseStreamId(trimmed.at(-1)!.id);
    return trimmed.length;
  }

  /** Whether an entry after this one was trimmed, so that nobody who reads on from here gets it. */
  hasTrimmedAfter(offset: string): boolean {
    return offset !== "$" && compareStreamIds(this.#lastTrimmed, parseStreamId(offset)) > 0;
  }

  createGroup(name: string, start: string): void {
    if (this.groups.has(name)) {
      throw new RedisReplyError("BUSYGROUP Consumer Group name already exists");
    }
    const lastDelivered = start === "$" ? this.lastId : parseStreamId(start);
    this.groups.set(name, { lastDelivered, pending: [], consumers: new Map() });
  }

  deliver(group: ConsumerGroup, consumer: string, count: number, now: number): StreamEntry[] {
    const entries = this.after(streamIdText(group.lastDelivered), count);
    if (entries.length > 0) group.consumers.set(consumer, now);
    for (const { id } of entries) {
      group.pending.push({ id, consumer, deliveredAt: now, deliveries: 1 });
      group.lastDelivered = parseStreamId(id);
    }
    return entries;
  }

  claim(group: ConsumerGroup, consumer: string, id: string, now: number): StreamEntry | undefined {
    const at = group.pending.findIndex((entry) => entry.id === id);
    const pending = group.pending[at];
    if (!pending) return undefined;
    const entry = this.#entries.find((candidate) => candidate.id === id);
    if (!entry) {
      group.pending.splice(at, 1);
      return undefined;
    }
    group.consumers.set(consumer, now);
    Object.assign(pending, { consumer, deliveredAt: now, deliveries: pending.deliveries + 1 });
    return entry;
  }
}

export function pendingRange(
  group: ConsumerGroup,
  start: string,
  end: string,
  count: number,
  consumer?: string,
): PendingEntry[] {
  const lower = bound(start, "lower");
  const upper = bound(end, "upper");
  return group.pending
    .filter((entry) => consumer === undefined || entry.consumer === consumer)
    .filter((entry) => within(entry.id, lower, upper))
    .slice(0, count);
}
