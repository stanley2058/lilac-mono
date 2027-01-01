import {
  RedisReplyError,
  SimulatedStream,
  pendingRange,
  streamIdText,
  type ConsumerGroup,
  type StreamEntry,
  type StreamView,
} from "./redis-streams";

/** Redis keeps "+OK" apart from a string. A script sees the difference, a client does not. */
export class RedisStatus {
  constructor(readonly text: string) {}
}
export type RedisReply = number | string | null | RedisStatus | readonly RedisReply[];

type StringValue = { readonly type: "string"; readonly text: string };
type HashValue = { readonly type: "hash"; readonly fields: Map<string, string> };
type SortedSetValue = { readonly type: "zset"; readonly scores: Map<string, number> };
type KeyValue = StringValue | HashValue | SortedSetValue | SimulatedStream;
type KeyRecord = { readonly value: KeyValue; expiresAt?: number };

/** The scenario reached a part of Redis that the simulation does not have. */
export class RedisUnsupported extends Error {
  constructor(what: string) {
    super(`The simulated Redis does not implement ${what}`);
  }
}

const OK = new RedisStatus("OK");
/** The commands that change a key, and for each whether Redis refuses it when its memory is full. */
export const REDIS_WRITES: ReadonlyMap<string, "refused when full" | "always runs"> = new Map([
  ["DEL", "always runs"],
  ["EXPIRE", "always runs"],
  ["HDEL", "always runs"],
  ["HSET", "refused when full"],
  ["SET", "refused when full"],
  ["XACK", "always runs"],
  ["XADD", "refused when full"],
  ["XCLAIM", "always runs"],
  ["XGROUP CREATE", "refused when full"],
  ["XGROUP DELCONSUMER", "always runs"],
  ["XGROUP DESTROY", "always runs"],
  ["XTRIM", "always runs"],
  ["ZADD", "refused when full"],
  ["ZREM", "always runs"],
  ["ZREMRANGEBYRANK", "always runs"],
]);

/** What a command does to the keys, by the name that REDIS_WRITES has for it. */
export function redisWrite(command: string, args: readonly string[]) {
  return REDIS_WRITES.get(command === "XGROUP" ? `${command} ${args[0]}` : command);
}

function copyOf(value: KeyValue): KeyValue {
  switch (value.type) {
    case "hash":
      return { type: "hash", fields: new Map(value.fields) };
    case "zset":
      return { type: "zset", scores: new Map(value.scores) };
    case "stream":
      return value.copy();
    case "string":
      return value;
  }
}

function entryReply({ id, fields }: StreamEntry): RedisReply {
  return [id, Object.entries(fields).flat()];
}

function integer(text: string | undefined): number {
  const value = Number(text);
  if (text === undefined || !Number.isInteger(value)) {
    throw new RedisReplyError("ERR value is not an integer or out of range");
  }
  return value;
}

function pattern(glob: string): (key: string) => boolean {
  const prefix = glob.slice(0, -1);
  if (!glob.endsWith("*") || /[*?[\]\\]/u.test(prefix)) {
    throw new RedisUnsupported(`the pattern ${glob}`);
  }
  return (key) => key.startsWith(prefix);
}

function requireArguments(command: string, expected: boolean, args: readonly string[]): void {
  if (!expected) throw new RedisUnsupported(`${command} with ${args.slice(1).join(" ")}`);
}

/**
 * The keys and the commands of Redis that Lilac's bus sends, or that its scripts call. Every other command and
 * every other option throws.
 */
export class RedisKeyspace {
  readonly #keys = new Map<string, KeyRecord>();
  #revision: object = {};

  constructor(private readonly now: () => number) {}

  copy(now: () => number): RedisKeyspace {
    const copy = new RedisKeyspace(now);
    for (const [key, { value, expiresAt }] of this.#keys) {
      copy.#keys.set(key, { value: copyOf(value), expiresAt });
    }
    return copy;
  }

  /** The same object until a key changes or expires. When a consumer has last asked for entries is no change. */
  get revision(): object {
    for (const key of this.#keys.keys()) this.#record(key);
    return this.#revision;
  }

  /** Like `revision`, but it leaves out what has expired since. That would remove it, as any look at a key does. */
  get lastChange(): object {
    return this.#revision;
  }

  /** The keys that have not expired, in the order of their names. */
  keys(): string[] {
    return [...this.#keys.keys()].filter((key) => this.#record(key)).toSorted();
  }

  typeOf(key: string): KeyValue["type"] | undefined {
    return this.#record(key)?.value.type;
  }

  /** Redis still returns a key in the millisecond in which it expires. */
  #record(key: string): KeyRecord | undefined {
    const record = this.#keys.get(key);
    if (record?.expiresAt === undefined || this.now() <= record.expiresAt) return record;
    this.#keys.delete(key);
    this.#revision = {};
    return undefined;
  }

  #value<T extends KeyValue["type"]>(
    key: string,
    type: T,
  ): Extract<KeyValue, { type: T }> | undefined {
    const value = this.#record(key)?.value;
    if (value === undefined) return undefined;
    if (value.type !== type) {
      throw new RedisReplyError(
        "WRONGTYPE Operation against a key holding the wrong kind of value",
      );
    }
    return value as Extract<KeyValue, { type: T }>;
  }

  #ensure<T extends KeyValue>(key: string, type: T["type"], create: () => T): T {
    const existing = this.#value(key, type) as T | undefined;
    if (existing) return existing;
    const value = create();
    this.#keys.set(key, { value });
    return value;
  }

  stream(key: string): StreamView | undefined {
    return this.#value(key, "stream");
  }

  expiresAt(key: string): number | undefined {
    return this.#record(key)?.expiresAt;
  }

  hash(key: string): ReadonlyMap<string, string> | undefined {
    return this.#value(key, "hash")?.fields;
  }

  /** A consumer asks for entries, and Redis notes when. */
  ask(key: string, name: string, consumer: string, at: number): void {
    const { consumers } = this.#groupOf(key, name, "XREADGROUP");
    if (!consumers.has(consumer)) this.#revision = {};
    consumers.set(consumer, at);
  }

  /** Hands the next entries of a group to a consumer. */
  deliver(
    key: string,
    name: string,
    consumer: string,
    count: number,
    at: number,
  ): readonly StreamEntry[] {
    const group = this.#groupOf(key, name, "XREADGROUP");
    const entries = this.#value(key, "stream")!.deliver(group, consumer, count, at);
    if (entries.length > 0) this.#revision = {};
    return entries;
  }

  #groupOf(key: string, name: string, command: string): ConsumerGroup {
    const group = this.#value(key, "stream")?.groups.get(name);
    if (group) return group;
    throw new RedisReplyError(
      `NOGROUP No such key '${key}' or consumer group '${name}'${command === "XREADGROUP" ? " in XREADGROUP with GROUP option" : ""}`,
    );
  }

  run(command: string, args: readonly string[]): RedisReply {
    const work = this.#commands[command];
    if (!work) throw new RedisUnsupported(`the command ${command}`);
    if (redisWrite(command, args) && !this.#repeats(command, args)) this.#revision = {};
    return work(args);
  }

  /** Each poll for lost work of the bus sets its cursor again, mostly to the text that it has. */
  #repeats(command: string, [key, text, ...options]: readonly string[]): boolean {
    if (command !== "SET" || options.length > 0) return false;
    const record = this.#record(key!);
    return (
      record?.value.type === "string" &&
      record.value.text === text &&
      record.expiresAt === undefined
    );
  }

  readonly #commands: Readonly<Record<string, (args: readonly string[]) => RedisReply>> = {
    PING: () => new RedisStatus("PONG"),
    TIME: () => [String(Math.floor(this.now() / 1_000)), String((this.now() % 1_000) * 1_000)],
    TYPE: ([key]) => new RedisStatus(this.#record(key!)?.value.type ?? "none"),
    EXISTS: (keys) => keys.filter((key) => this.#record(key)).length,
    DEL: (keys) => keys.filter((key) => this.#record(key) && this.#keys.delete(key)).length,
    EXPIRE: (args) => {
      requireArguments("EXPIRE", args.length === 2, args);
      const record = this.#record(args[0]!);
      if (!record) return 0;
      record.expiresAt = this.now() + integer(args[1]) * 1_000;
      return 1;
    },
    // Redis scans in an order of its own. The model has one that does not depend on how a key came to be.
    SCAN: (args) => {
      const [cursor, match, glob, count] = args;
      const known = cursor === "0" && match === "MATCH" && count === "COUNT" && args.length === 5;
      requireArguments("SCAN", known, args);
      const matches = pattern(glob!);
      return [
        "0",
        [...this.#keys.keys()].filter((key) => matches(key) && this.#record(key)).toSorted(),
      ];
    },
    GET: ([key]) => this.#value(key!, "string")?.text ?? null,
    SET: (args) => this.#set(args),
    HGET: ([key, field]) => this.#value(key!, "hash")?.fields.get(field!) ?? null,
    HGETALL: ([key]) => [...(this.#value(key!, "hash")?.fields ?? [])].flat(),
    HSET: ([key, ...pairs]) => {
      const { fields } = this.#ensure<HashValue>(key!, "hash", () => ({
        type: "hash",
        fields: new Map(),
      }));
      const before = fields.size;
      for (let index = 0; index < pairs.length; index += 2) {
        fields.set(pairs[index]!, pairs[index + 1]!);
      }
      return fields.size - before;
    },
    HDEL: ([key, ...names]) => {
      const fields = this.#value(key!, "hash")?.fields;
      const removed = names.filter((name) => fields?.delete(name)).length;
      if (fields?.size === 0) this.#keys.delete(key!);
      return removed;
    },
    HKEYS: ([key]) => [...(this.#value(key!, "hash")?.fields.keys() ?? [])],
    HSCAN: (args) => {
      const [key, cursor, option, count] = args;
      requireArguments("HSCAN", option === "COUNT" && args.length === 4, args);
      const fields = this.#value(key!, "hash")?.fields ?? new Map<string, string>();
      const from = integer(cursor);
      if (from === 0 && fields.size <= integer(count))
        return ["0", [...fields].toSorted(([left], [right]) => (left < right ? -1 : 1)).flat()];
      // A field keeps its place while others come and go, as Redis promises to a scan.
      const placeOf = (field: string): number => Number(Bun.hash.crc32(field)) + 1;
      const rest = [...fields]
        .map(([field, value]) => ({ field, value, place: placeOf(field) }))
        .filter(({ place }) => place >= from)
        .toSorted((left, right) => left.place - right.place);
      const next = rest[integer(count)]?.place;
      const page = rest.filter(({ place }) => next === undefined || place < next);
      return [String(next ?? 0), page.flatMap(({ field, value }) => [field, value])];
    },
    ZADD: (args) => {
      const [key, score, member] = args;
      requireArguments("ZADD", args.length === 3 && Number.isFinite(Number(score)), args);
      const { scores } = this.#ensure<SortedSetValue>(key!, "zset", () => ({
        type: "zset",
        scores: new Map(),
      }));
      const added = scores.has(member!) ? 0 : 1;
      scores.set(member!, Number(score));
      return added;
    },
    ZREM: ([key, ...members]) => this.#removeMembers(key!, members),
    ZCARD: ([key]) => this.#value(key!, "zset")?.scores.size ?? 0,
    ZSCORE: ([key, member]) => {
      const score = this.#value(key!, "zset")?.scores.get(member!);
      return score === undefined ? null : String(score);
    },
    ZRANGE: (args) => {
      const [key, start, stop, scores] = args;
      const known = start === "0" && stop === "-1" && [undefined, "WITHSCORES"].includes(scores);
      requireArguments("ZRANGE", known && args.length <= 4, args);
      const ranked = this.#ranked(key!);
      return scores
        ? ranked.flatMap(([member, score]) => [member, String(score)])
        : ranked.map(([member]) => member);
    },
    ZRANGEBYSCORE: (args) => {
      const [key, lowest, highest, scores, limit, from, count] = args;
      const known = lowest === "-inf" && scores === "WITHSCORES" && limit === "LIMIT";
      requireArguments("ZRANGEBYSCORE", known && from === "0" && args.length === 7, args);
      return this.#ranked(key!)
        .filter(([, score]) => score <= Number(highest))
        .slice(0, integer(count))
        .flatMap(([member, score]) => [member, String(score)]);
    },
    ZREMRANGEBYRANK: ([key, start, stop]) => {
      const ranked = this.#ranked(key!);
      const last = integer(stop) < 0 ? ranked.length + integer(stop) : integer(stop);
      requireArguments("ZREMRANGEBYRANK", start === "0", [key!, start!, stop!]);
      const members = ranked.slice(0, Math.max(0, last + 1)).map(([member]) => member);
      return this.#removeMembers(key!, members);
    },
    XADD: ([key, id, ...pairs]) => {
      if (!/^(\*|\d+-\d+)$/u.test(id!)) throw new RedisUnsupported(`XADD with ${id}`);
      const fields: Record<string, string> = {};
      for (let index = 0; index < pairs.length; index += 2)
        fields[pairs[index]!] = pairs[index + 1]!;
      return this.#stream(key!).append(id!, this.now(), fields);
    },
    XRANGE: (args) => {
      const [key, start, end, option, count] = args;
      requireArguments("XRANGE", option === undefined || option === "COUNT", args);
      const limit = count === undefined ? undefined : integer(count);
      return (this.#value(key!, "stream")?.range(start!, end!, limit) ?? []).map(entryReply);
    },
    XREVRANGE: (args) => {
      const [key, end, start, option, count] = args;
      requireArguments("XREVRANGE", option === "COUNT" && args.length === 5, args);
      const entries = this.#value(key!, "stream")?.range(start!, end!) ?? [];
      return entries.toReversed().slice(0, integer(count)).map(entryReply);
    },
    XTRIM: (args) => {
      const [key, strategy, exact, minimum] = args;
      const known = strategy === "MINID" && exact === "=" && args.length === 4;
      requireArguments("XTRIM", known, args);
      return this.#value(key!, "stream")?.trimBefore(minimum!) ?? 0;
    },
    XACK: ([key, name, ...ids]) => {
      const pending = this.#value(key!, "stream")?.groups.get(name!)?.pending ?? [];
      return ids.filter((id) => {
        const at = pending.findIndex((entry) => entry.id === id);
        return at >= 0 && pending.splice(at, 1).length === 1;
      }).length;
    },
    XCLAIM: (args) => {
      const [key, name, consumer, idle, id] = args;
      requireArguments("XCLAIM", idle === "0" && args.length === 5, args);
      const group = this.#groupOf(key!, name!, "XCLAIM");
      const entry = this.#value(key!, "stream")!.claim(group, consumer!, id!, this.now());
      return entry ? [entryReply(entry)] : [];
    },
    XPENDING: (args) => this.#pending(args),
    XINFO: (args) => {
      const [subject, key, name] = args;
      if (subject === "CONSUMERS") {
        const { consumers, pending } = this.#groupOf(key!, name!, "XINFO");
        return [...consumers]
          .toSorted(([left], [right]) => (left < right ? -1 : 1))
          .map(([consumer, askedAt]) => [
            "name",
            consumer,
            "pending",
            pending.filter((entry) => entry.consumer === consumer).length,
            "idle",
            this.now() - askedAt,
          ]);
      }
      requireArguments("XINFO", subject === "GROUPS" && args.length === 2, args);
      const stream = this.stream(key!);
      if (!stream) throw new RedisReplyError("ERR no such key");
      // Real entries-read and lag follow. No script reads them.
      return [...stream.groups]
        .toSorted(([left], [right]) => (left < right ? -1 : 1))
        .map(([name, group]) => [
          "name",
          name,
          "consumers",
          group.consumers.size,
          "pending",
          group.pending.length,
          "last-delivered-id",
          streamIdText(group.lastDelivered),
        ]);
    },
    XGROUP: (args) => this.#group(args),
  };

  #stream(key: string): SimulatedStream {
    return this.#ensure(key, "stream", () => new SimulatedStream());
  }

  #set([key, text, ...options]: readonly string[]): RedisReply {
    const existing = this.#record(key!);
    let expiresAt: number | undefined;
    for (let index = 0; index < options.length; index += 1) {
      const option = options[index]!;
      if (option === "NX" || option === "XX") {
        if ((existing !== undefined) === (option === "NX")) return null;
        continue;
      }
      if (option !== "PX" && option !== "EX") throw new RedisUnsupported(`SET with ${option}`);
      index += 1;
      expiresAt = this.now() + integer(options[index]) * (option === "EX" ? 1_000 : 1);
    }
    this.#keys.set(key!, { value: { type: "string", text: text! }, expiresAt });
    return OK;
  }

  #ranked(key: string): readonly (readonly [string, number])[] {
    return [...(this.#value(key, "zset")?.scores ?? [])].toSorted(
      ([left, leftScore], [right, rightScore]) =>
        leftScore - rightScore || Buffer.compare(Buffer.from(left), Buffer.from(right)),
    );
  }

  #removeMembers(key: string, members: readonly string[]): number {
    const scores = this.#value(key, "zset")?.scores;
    const removed = members.filter((member) => scores?.delete(member)).length;
    if (scores?.size === 0) this.#keys.delete(key);
    return removed;
  }

  #pending(args: readonly string[]): RedisReply {
    const [key, name, start, end, count, consumer] = args;
    const group = this.#groupOf(key!, name!, "XPENDING");
    if (start === undefined) {
      const consumers = Map.groupBy(group.pending, (entry) => entry.consumer);
      const first = group.pending[0];
      if (!first) return [0, null, null, null];
      return [
        group.pending.length,
        first.id,
        group.pending.at(-1)!.id,
        [...consumers]
          .toSorted(([left], [right]) => (left < right ? -1 : 1))
          .map(([owner, entries]) => [owner, String(entries.length)]),
      ];
    }
    requireArguments("XPENDING", start !== "IDLE" && count !== undefined, args);
    return pendingRange(group, start, end!, integer(count), consumer).map((entry) => [
      entry.id,
      entry.consumer,
      this.now() - entry.deliveredAt,
      entry.deliveries,
    ]);
  }

  #group(args: readonly string[]): RedisReply {
    const [action, key, name, detail, option] = args;
    if (action === "CREATE") {
      requireArguments("XGROUP CREATE", option === "MKSTREAM" && args.length === 5, args);
      this.#stream(key!).createGroup(name!, detail!);
      return OK;
    }
    const stream = this.#value(key!, "stream");
    if (!stream) {
      throw new RedisReplyError(
        "ERR The XGROUP subcommand requires the key to exist. Note that for CREATE you may want to use the MKSTREAM option to create an empty stream automatically.",
      );
    }
    if (action === "DESTROY") return stream.groups.delete(name!) ? 1 : 0;
    requireArguments("XGROUP", action === "DELCONSUMER", args);
    const group = stream.groups.get(name!);
    if (!group) {
      throw new RedisReplyError(`NOGROUP No such consumer group '${name}' for key name '${key}'`);
    }
    group.consumers.delete(detail!);
    const left = group.pending.filter((entry) => entry.consumer !== detail);
    return group.pending.splice(0, group.pending.length, ...left).length - left.length;
  }
}
