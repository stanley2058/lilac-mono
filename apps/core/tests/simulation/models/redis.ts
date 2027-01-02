import { createHash } from "node:crypto";
import { managedRedisGroupId } from "@stanley2058/lilac-event-bus";
import type { Simulation } from "../engine/simulation";
import { LuaError, LuaTable, LuaUnsupported, type LuaValue } from "./lua-values";
import { runLua } from "./lua";
import { CommandFailed, fromLua, toArgument, toLua } from "./lua-redis";
import { redisWrite, RedisKeyspace, RedisUnsupported, type RedisReply } from "./redis-commands";
import { RedisJournal } from "./redis-journal";
import type {
  RedisAnswer,
  RedisAnswers,
  RedisCommand,
  RedisConnection,
  RedisLink,
  RedisServer,
} from "./redis-server";
import { RedisReplyError, streamIdText, type StreamEntry } from "./redis-streams";
import { scriptName } from "./script-names";

/** The default of `keyPrefix` in RedisStreamsBus. */
const KEY_PREFIX = "lilac:event-bus";
/** RedisStreamsBus.requestPublicationClaimKey */
const CLAIM_KEY = /:v2:request-publication-claim:(?<id>.+)$/u;
/** STATE_KEY_PREFIX in redis-managed-delivery.ts */
export const MANAGED_PREFIX = "lilac:event-bus:managed-delivery:v2";
/** The default of `keyPrefix` in RedisEventDeadLetter, and its `indexKey`. */
export const DEAD_LETTER_INDEX = "lilac:event-bus:dead-letter:v3:records";
const FULL = "OOM command not allowed when used memory > 'maxmemory'.";

export type {
  RedisAnswer,
  RedisAnswers,
  RedisCommand,
  RedisConnection,
  RedisLink,
  RedisServer,
} from "./redis-server";
export type { StreamEntry };

export type ClaimRecord = {
  readonly requestDeliveryId: string;
  readonly token: string;
  readonly expiresAt: number;
};

/** A pending entry of a consumer group, with what the managed delivery scripts keep about it. */
export type PendingDelivery = {
  readonly id: string;
  readonly consumer: string;
  /** Absent between the read and the script that follows it. */
  readonly state: string | undefined;
  readonly attempt: number;
  readonly leaseDeadline: number | undefined;
  readonly dueAt: number | undefined;
};

/** An entry that has left the pending list of its group, and the script or command that did it. */
export type Acknowledgement = {
  readonly streamKey: string;
  readonly group: string;
  readonly id: string;
  readonly by: string;
};

export type RedisRestart = {
  /** How many writes it has cost. */
  readonly lost: number;
  readonly before: RedisKeyspace;
};

type BlockedRead = {
  readonly timeoutMs: number;
  /** Returns nothing while the read has to wait. */
  readonly attempt: () => RedisReply;
};

type Waiting = {
  readonly connection: RedisConnection;
  readonly read: BlockedRead;
  readonly finish: (answer: RedisAnswer) => void;
  /** Stops the clock of the read. */
  cancel: () => void;
};

/** Takes the options of XREAD and XREADGROUP, which come in any order before STREAMS. */
export function readOptions([command, ...args]: RedisCommand): {
  readonly key: string;
  readonly offset: string;
  readonly count: number;
  readonly blockMs: number | undefined;
  readonly group: { readonly name: string; readonly consumer: string } | undefined;
} {
  const at = args.indexOf("STREAMS");
  const options = args.slice(0, at);
  const group = command === "XREADGROUP" ? options.splice(0, 3) : undefined;
  const [key, offset, ...more] = args.slice(at + 1);
  const pairs = new Map<string, string>();
  for (let index = 0; index < options.length; index += 2) {
    pairs.set(options[index]!, options[index + 1]!);
  }
  const blockMs = pairs.get("BLOCK");
  const known = [...pairs.keys()].every((option) => option === "COUNT" || option === "BLOCK");
  const fresh = !group || (group[0] === "GROUP" && offset === ">");
  if (at < 0 || !known || !fresh || more.length > 0 || !pairs.has("COUNT") || blockMs === "0") {
    throw new RedisUnsupported(`${command} with ${args.join(" ")}`);
  }
  return {
    key: key!,
    offset: offset!,
    count: Number(pairs.get("COUNT")),
    blockMs: blockMs === undefined ? undefined : Number(blockMs),
    group: group && { name: group[1]!, consumer: group[2]! },
  };
}

const digests = new Map<string, string>();

/** Production has a few scripts and sends each of them often. */
export function digestOf(source: string): string {
  const known = digests.get(source);
  if (known !== undefined) return known;
  const digest = createHash("sha1").update(source).digest("hex");
  digests.set(source, digest);
  return digest;
}

/**
 * Redis as Lilac's bus uses it. It outlives Core, each command and each script is atomic, and its scripts are
 * those of production. Virtual times here are those of the simulation.
 */
export class SimulatedRedis implements RedisServer {
  readonly claims: ClaimRecord[] = [];
  /** The entries of a topic, without those that were trimmed. */
  readonly streams = {
    get: (topic: string): readonly StreamEntry[] | undefined =>
      this.keyspace.stream(this.streamKey(topic))?.entries,
  };
  /** In the order in which Redis ran them. What a restart loses stays here. */
  readonly acknowledgements: Acknowledgement[] = [];
  /** When somebody without a group has read on, by stream, although an entry in between was trimmed. */
  readonly gaps: Array<{ readonly key: string; readonly at: number }> = [];
  restarts = 0;
  /** How many writes it has refused because it was full. */
  refusals = 0;
  #keyspace: RedisKeyspace;
  #journal: RedisJournal | undefined;
  /** By digest. Redis keeps them in memory only. */
  readonly #scripts = new Map<string, string>();
  readonly #links = new Set<RedisLink>();
  readonly #restarted: Array<(restart: RedisRestart) => void> = [];
  #downUntil = 0;
  #fullUntil = 0;
  /** What runs now: a script, or a command of a client. */
  #running: { readonly name: string; hasWritten: boolean } = { name: "", hasWritten: false };
  /** In the order in which they began to wait, which is the order in which Redis serves them. */
  readonly #waiting: Waiting[] = [];
  readonly #silent = new Set<string>();

  constructor(private readonly simulation: Simulation) {
    simulation.skewClock("redis");
    this.#keyspace = new RedisKeyspace(() => this.wallNow());
    let change: object | undefined;
    // A clock that is ahead for a moment must not cost the case a key, only because somebody asks for changes.
    simulation.watch(() => change !== (change = this.#keyspace.lastChange));
  }

  get keyspace(): RedisKeyspace {
    return this.#keyspace;
  }

  /** Costs time in every case, so only a scenario whose Redis can lose writes asks for it. */
  keepJournal(): void {
    this.#journal ??= new RedisJournal(this.#keyspace, this.wallNow());
  }

  /** Called before anything can reach the new process. */
  onRestart(listener: (restart: RedisRestart) => void): void {
    this.#restarted.push(listener);
  }

  attach(link: RedisLink): void {
    this.#links.add(link);
    const remaining = this.#downUntil - this.simulation.now;
    if (remaining > 0) link.cut(remaining);
  }

  /** Whether a client has no connection already. A second failure would have to end the first one. */
  get isCutOff(): boolean {
    if (this.#downUntil > this.simulation.now) return true;
    return [...this.#links].some((link) => link.isAlive() && link.isCutOff());
  }

  /**
   * Redis ends and starts again: with everything, without its last writes, or empty. Its memory is gone, and so
   * are the scripts that it knew and the reads that waited.
   */
  restart(lost: number | "all", downMs: number): void {
    const before = this.#keyspace;
    if (lost !== 0) {
      if (!this.#journal) return this.unsupported("a loss of writes without a journal");
      const restored = this.#journal.restore(this.wallNow(), lost);
      this.#keyspace = restored.saved.copy(() => this.wallNow());
      lost = restored.lost;
    }
    this.simulation.note(`redis restarts without its last ${lost} writes, after ${downMs} ms`);
    this.restarts += 1;
    this.#scripts.clear();
    this.#downUntil = this.simulation.now + downMs;
    this.#fullUntil = 0;
    for (const waiting of this.#waiting.splice(0)) waiting.cancel();
    for (const listener of this.#restarted) listener({ lost, before });
    for (const link of this.#links) {
      if (link.isAlive()) link.cut(downMs);
      else this.#links.delete(link);
    }
  }

  /** Redis has no memory left for a time. It still answers, and it still removes. */
  fillUp(ms: number): void {
    this.simulation.note(`redis has no memory left for ${ms} ms`);
    this.#fullUntil = this.simulation.now + ms;
    this.simulation.disturb(ms);
  }

  get isFull(): boolean {
    return this.#fullUntil > this.simulation.now;
  }

  wallNow(): number {
    return this.simulation.wallOf("redis");
  }

  /** When the clock of Redis will show a time, unless it jumps before. */
  #whenShowing(time: number): number {
    return time - this.wallNow() + this.simulation.now;
  }

  unsupported(what: string): never {
    return this.simulation.defect(what);
  }

  /** RedisStreamsBus.streamKey */
  streamKey(topic: string): string {
    const versioned = topic === "cmd.request" || topic.startsWith("out.req.");
    return `${KEY_PREFIX}${versioned ? ":v2" : ""}:${topic}`;
  }

  claim(requestDeliveryId: string): ClaimRecord | undefined {
    const claim = this.claims.findLast((entry) => entry.requestDeliveryId === requestDeliveryId);
    const key = `${KEY_PREFIX}:v2:request-publication-claim:${requestDeliveryId}`;
    return claim && this.keyspace.run("GET", [key]) === claim.token ? claim : undefined;
  }

  /** The names of the consumer groups of a topic, as managedRedisPhysicalGroup builds them. */
  groups(topic: string): string[] {
    return [...(this.keyspace.stream(this.streamKey(topic))?.groups.keys() ?? [])];
  }

  /** The last entry that a group has handed out. */
  frontier(topic: string, group: string): string | undefined {
    const found = this.keyspace.stream(this.streamKey(topic))?.groups.get(group);
    return found && streamIdText(found.lastDelivered);
  }

  pending(topic: string, group: string): PendingDelivery[] {
    const streamKey = this.streamKey(topic);
    const messages = `${MANAGED_PREFIX}:${managedRedisGroupId(streamKey, group)}:message`;
    const pending = this.keyspace.stream(streamKey)?.groups.get(group)?.pending ?? [];
    const virtual = (deadline: string | undefined) =>
      deadline === undefined ? undefined : this.#whenShowing(Number(deadline));
    return pending.map(({ id, consumer }) => {
      const state = this.keyspace.hash(`${messages}:${id}`);
      return {
        id,
        consumer,
        state: state?.get("state"),
        attempt: Number(state?.get("attempt") ?? 0),
        leaseDeadline: virtual(state?.get("lease_deadline")),
        dueAt: virtual(state?.get("due_at")),
      };
    });
  }

  /** What RedisEventDeadLetter puts in its index for each record: topic, mode, reason, attempt and more. */
  deadLetters(): Readonly<Record<string, string>>[] {
    const members = this.keyspace.run("ZRANGE", [DEAD_LETTER_INDEX, "0", "-1"]) as string[];
    return members.map((member) => {
      const fields = JSON.parse(member) as string[];
      return Object.fromEntries(
        Array.from({ length: fields.length / 2 }, (_, at) => [
          fields[at * 2]!,
          fields[at * 2 + 1]!,
        ]),
      );
    });
  }

  receive(
    connection: RedisConnection,
    commands: readonly RedisCommand[],
    answer: RedisAnswers,
  ): void {
    const [command] = commands;
    const read = commands.length === 1 && /^XREAD(GROUP)?$/u.test(command![0]);
    if (this.#waiting.some((waiting) => waiting.connection === connection)) {
      return this.unsupported(`${command![0]} on a connection that waits in a read`);
    }
    if (read) this.#read(connection, command!, (result) => answer([result]));
    else answer(this.#runTogether(commands));
    this.#journal?.seal(this.wallNow());
    this.#serveWaiting();
  }

  #runTogether(commands: readonly RedisCommand[]): readonly RedisAnswer[] {
    // Redis refuses such a command when it is queued, and then the whole transaction.
    if (commands.length > 1 && commands.some((command) => this.#isRefused(command))) return [];
    return commands.map((command) =>
      this.#answer(() => {
        this.#running = { name: command[0], hasWritten: false };
        if (this.#isRefused(command)) throw new RedisReplyError(FULL);
        return this.#run(command);
      }),
    );
  }

  #isRefused([name, ...args]: RedisCommand): boolean {
    const isRefused = this.isFull && redisWrite(name, args) === "refused when full";
    if (isRefused) this.refusals += 1;
    return isRefused;
  }

  /** Whoever reads this topic from now on hears nothing on that connection until it closes. */
  silence(topic: string): void {
    this.#silent.add(this.streamKey(topic));
  }

  closed(connection: RedisConnection): void {
    const at = this.#waiting.findIndex((waiting) => waiting.connection === connection);
    if (at >= 0) this.#waiting.splice(at, 1);
  }

  /** An error of Redis is an answer. Anything else means that the model cannot go on. */
  #answer(work: () => RedisReply): RedisAnswer {
    try {
      return { value: work() };
    } catch (error) {
      if (error instanceof RedisReplyError) return { error };
      if (error instanceof RedisUnsupported || error instanceof LuaUnsupported) {
        return this.unsupported(error.message);
      }
      throw error;
    }
  }

  #run([name, ...args]: RedisCommand): RedisReply {
    if (name === "EVAL") return this.#script(args);
    if (name === "EVALSHA") {
      const [digest, ...rest] = args;
      const source = this.#scripts.get(digest!);
      if (source !== undefined) return this.#script([source, ...rest]);
      throw new RedisReplyError("NOSCRIPT No matching script. Please use EVAL.");
    }
    if (redisWrite(name, args)) {
      this.#running.hasWritten = true;
      this.#record((keyspace) => keyspace.run(name, args));
    }
    const pending = name === "XACK" ? this.#pendingIds(args) : undefined;
    const reply = this.keyspace.run(name, args);
    if (pending) {
      const [streamKey, group, ...ids] = args as [string, string, ...string[]];
      for (const id of ids.filter((each) => pending.has(each)))
        this.acknowledgements.push({ streamKey, group, id, by: this.#running.name });
    }
    const claimed = name === "SET" && reply !== null ? CLAIM_KEY.exec(args[0]!)?.groups : undefined;
    if (claimed) {
      const expiresAt = this.#whenShowing(this.keyspace.expiresAt(args[0]!)!);
      this.claims.push({ requestDeliveryId: claimed.id!, token: args[1]!, expiresAt });
    }
    return reply;
  }

  #pendingIds([key, name]: readonly string[]): ReadonlySet<string> {
    const pending = this.keyspace.stream(key!)?.groups.get(name!)?.pending ?? [];
    return new Set(pending.map(({ id }) => id));
  }

  /** The journal writes it down also when it fails, as it then changes nothing in either. */
  #record(effect: (keyspace: RedisKeyspace) => void): void {
    this.#journal?.add((keyspace) => {
      try {
        effect(keyspace);
      } catch (error) {
        if (!(error instanceof RedisReplyError)) throw error;
      }
    });
  }

  #script([source, count, ...args]: readonly string[]): RedisReply {
    this.#scripts.set(digestOf(source!), source!);
    this.#running = { name: scriptName(source!), hasWritten: false };
    const keys = args.slice(0, Number(count));
    const call = (...values: readonly LuaValue[]): readonly LuaValue[] => {
      const [name, ...rest] = values.map(toArgument);
      const command: RedisCommand = [name!.toUpperCase(), ...rest];
      try {
        // Redis lets a script that has already written run to its end.
        if (!this.#running.hasWritten && this.#isRefused(command)) throw new RedisReplyError(FULL);
        return [toLua(this.#run(command))];
      } catch (error) {
        if (error instanceof RedisReplyError) throw new CommandFailed(error);
        throw error;
      }
    };
    try {
      const result = runLua(source!, {
        KEYS: LuaTable.list(keys),
        ARGV: LuaTable.list(args.slice(keys.length)),
        redis: LuaTable.record({ call }),
      });
      return fromLua(result);
    } catch (error) {
      if (error instanceof CommandFailed) throw error.reply;
      if (error instanceof LuaError) throw new RedisReplyError(`ERR ${error.message}`);
      throw error;
    }
  }

  #noteGap(command: RedisCommand): void {
    if (command[0] !== "XREAD") return;
    const { key, offset } = readOptions(command);
    // Who begins at the beginning has not missed what was there before.
    if (/^0(?:-0)?$/u.test(offset) || !this.keyspace.stream(key)?.hasTrimmedAfter(offset)) return;
    this.gaps.push({ key, at: this.simulation.now });
  }

  #read(
    connection: RedisConnection,
    command: RedisCommand,
    answer: (result: RedisAnswer) => void,
  ): void {
    let read: BlockedRead | undefined;
    this.#noteGap(command);
    const first = this.#answer(() => {
      read = this.#blockedRead(command);
      return read.attempt();
    });
    if (!read || read.timeoutMs === 0 || "error" in first || first.value !== null) {
      answer(first);
      return;
    }
    const waiting: Waiting = {
      connection,
      read,
      cancel() {},
      finish: (result) => {
        waiting.cancel();
        this.closed(connection);
        answer(result);
      },
    };
    this.#waiting.push(waiting);
    if (!Number.isFinite(read.timeoutMs)) return;
    waiting.cancel = this.simulation.schedule({
      id: this.simulation.uniqueId(`${connection.name} waited ${read.timeoutMs} ms`),
      at: this.simulation.now + read.timeoutMs,
      owner: undefined,
      isIdle: true,
      run: () => {
        if (this.#waiting.includes(waiting)) waiting.finish({ value: null });
      },
    });
  }

  #blockedRead(command: RedisCommand): BlockedRead {
    const { key, offset, count, blockMs, group } = readOptions(command);
    if (this.#silent.has(key)) return { timeoutMs: Number.POSITIVE_INFINITY, attempt: () => null };
    const reply = (entries: readonly StreamEntry[]): RedisReply =>
      entries.length === 0
        ? null
        : [[key, entries.map(({ id, fields }) => [id, Object.entries(fields).flat()])]];
    if (group) {
      const { name, consumer } = group;
      const askedAt = this.wallNow();
      const join = (keyspace: RedisKeyspace): void => keyspace.ask(key, name, consumer, askedAt);
      join(this.keyspace);
      this.#record(join);
      const attempt = () => {
        const at = this.wallNow();
        const entries = this.keyspace.deliver(key, name, consumer, count, at);
        if (entries.length > 0) {
          this.#record((keyspace) => void keyspace.deliver(key, name, consumer, count, at));
        }
        return reply(entries);
      };
      return { timeoutMs: blockMs ?? 0, attempt };
    }
    const last = this.keyspace.stream(key)?.lastId;
    const from = offset === "$" ? streamIdText(last ?? { ms: 0, sequence: 0 }) : offset;
    const attempt = () => reply(this.keyspace.stream(key)?.after(from, count) ?? []);
    return { timeoutMs: blockMs ?? 0, attempt };
  }

  /** Runs after each command, as Redis does, so an entry never waits for a timeout. */
  #serveWaiting(): void {
    for (const waiting of this.#waiting.slice()) {
      const result = this.#answer(waiting.read.attempt);
      this.#journal?.seal(this.wallNow());
      if ("error" in result || result.value !== null) waiting.finish(result);
    }
  }
}
