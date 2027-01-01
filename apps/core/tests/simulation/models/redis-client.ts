import type Redis from "ioredis";
import { ReplyError } from "ioredis";
import type { Domain } from "../engine/decisions";
import type { Outages } from "../engine/process";
import type { Exchange, Generation } from "../engine/simulation";
import {
  digestOf,
  type RedisAnswer,
  type RedisCommand,
  type RedisConnection,
  type RedisServer,
} from "./redis";
import { RedisStatus, type RedisReply } from "./redis-commands";
import { RedisReplyError } from "./redis-streams";
import { scriptName } from "./script-names";

/** `disconnectTimeout` in the defaults of ioredis. */
const DISCONNECT_TIMEOUT_MS = 2_000;
/**
 * With its defaults, ioredis connects again after 50 ms, 100 ms and so on, and fails what waits after 20 tries.
 * Later commands then wait for another 20, which take longer than any of these outages.
 */
export const RETRIES_MS = 10_500;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu;
const LONG_TEXT = 200;

const isNothing = (value: unknown): boolean => value === null;
const isNothingToClaim = (value: unknown): boolean => Array.isArray(value) && value[0] === "none";

/**
 * The network to Redis is gone for a time. After the shorter one of the two that outlast the retries, the watchdog
 * of Core has not yet failed for the third time.
 */
export function redisOutages(outlastRetries: boolean, isWatched = false): Outages {
  const durations: Domain = [0, 100, 2_000, 10_000];
  const longer = isWatched ? [40_000, 12_000] : [40_000];
  return {
    service: "redis",
    durations: outlastRetries ? [...durations, ...longer] : durations,
    patienceMs: RETRIES_MS,
  };
}

export type RedisClientOptions = {
  readonly generation: Generation;
  readonly server: RedisServer;
  /** Names a request in event identities, which must not depend on the build under test. */
  readonly label: (requestDeliveryId: string) => string;
  /**
   * Lets a lost connection come back in time, as it usually does in production: ioredis then sends every
   * command without an answer again. Without it, a lost answer always fails the command. With "always", no
   * outage outlasts the retries of ioredis.
   */
  readonly resend: boolean | "always";
  /** Puts names in the place of IDs that depend on the time of the case. */
  readonly named?: (text: string) => string;
};

function toClient(reply: RedisReply): unknown {
  if (reply instanceof RedisStatus) return reply.text;
  if (reply === null || typeof reply !== "object") return reply;
  return reply.map(toClient);
}

/** Production tells what Redis has refused from what the network has lost by the class of ioredis. */
function clientError(error: Error): Error {
  return error instanceof RedisReplyError ? new ReplyError(error.message) : error;
}

const DIRECTORY = /[^\s"'\\]*\/lilac-simulation-\w+/gu;

/**
 * Production draws lease tokens, nonces and the IDs of blobs from node:crypto, so they differ between two runs of
 * a case. So does the directory of the case.
 */
function masked(_: string, value: unknown): unknown {
  if (typeof value !== "string") return value;
  if (value.length > LONG_TEXT) return `${value.length} characters`;
  return (
    value
      .replaceAll(UUID, "uuid")
      .replaceAll(/[0-9a-f]{64}/gu, "digest")
      .replaceAll(/\bb1_[0-9a-f]{32}/gu, "blob")
      // The digest of the workspace, which is in the directory of the case, is part of it.
      .replaceAll(/\bwfrev:subagent:[0-9a-f]{48}/gu, "revision")
      .replaceAll(DIRECTORY, "case")
  );
}

/** The first stream id among the arguments of a script is the entry that it is about. */
function entryOf(name: string, args: readonly string[]): string {
  const id = args.find((arg) => /^\d+-\d+$/u.test(arg));
  return id === undefined || name === "claim-recoverable" ? "" : ` ${id}`;
}

/** The part of ioredis that Lilac's bus uses. Each connection keeps its own order of commands. */
class SimulatedRedisClient {
  readonly #connection: RedisConnection;
  readonly #link: string;
  readonly #unanswered = new Set<Exchange<readonly RedisAnswer[]>>();
  /** By digest. */
  readonly #scripts = new Map<string, string>();
  #blocked = 0;
  #ended = false;
  #forgets = false;

  constructor(
    private readonly options: RedisClientOptions,
    private readonly number: () => number,
  ) {
    const number_ = number();
    this.#link = number_ === 1 ? "redis" : `redis/${number_}`;
    this.#connection = { name: `${options.generation.id}>${this.#link}` };
    options.generation.onEnd(() => this.#hangUp());
  }

  get status(): string {
    return this.#ended ? "end" : "ready";
  }

  duplicate(): Redis {
    return facade(new SimulatedRedisClient(this.options, this.number), this.options.server);
  }

  disconnect(): void {
    if (this.#ended) return;
    this.#ended = true;
    if (this.options.generation.isCutOff("redis")) {
      // ioredis stops trying to connect, and settles neither what waits nor what comes later.
      this.#forgets = true;
      for (const exchange of this.#unanswered) exchange.forget();
      return;
    }
    if (this.#unanswered.size === 0) return;
    const abandon = (): void => {
      timer.cancel();
      for (const exchange of this.#unanswered) exchange.abandon(new Error("Connection is closed."));
    };
    const timer = this.options.generation.after("disconnect", DISCONNECT_TIMEOUT_MS, abandon);
    this.#hangUp(abandon);
  }

  /** Redis keeps nothing of a connection but the read that it waits in. */
  #hangUp(closed?: () => void): void {
    if (!closed && this.#blocked === 0) return;
    const { generation, server } = this.options;
    generation.hangUp(this.#link, () => server.closed(this.#connection), closed);
  }

  async quit(): Promise<string> {
    await this.#send("quit", "PING");
    this.#ended = true;
    return "OK";
  }

  async #exchange(
    operation: string,
    commands: readonly RedisCommand[],
    describe: (value: unknown) => string = (value) => JSON.stringify(value, masked),
    isEmpty?: (value: unknown) => boolean,
  ): Promise<readonly RedisAnswer[]> {
    if (this.#forgets) return new Promise(() => {});
    if (this.#ended) throw new Error("Connection is closed.");
    const { generation, server, resend } = this.options;
    const restarts = server.restarts;
    const exchange = generation.exchange<readonly RedisAnswer[]>(
      this.#link,
      operation,
      (answer) => {
        if (!generation.alive && server.restarts !== restarts) return;
        server.receive(this.#connection, commands, (answers) => answer({ value: answers }));
      },
      {
        resend,
        lost: () => server.closed(this.#connection),
        describe: (answers) => {
          const texts = (answers as readonly RedisAnswer[]).map((answer) =>
            "error" in answer ? `error ${answer.error.message}` : describe(toClient(answer.value)),
          );
          return texts.join(", ");
        },
        isEmpty:
          isEmpty &&
          ((answers) =>
            (answers as readonly RedisAnswer[]).every(
              (answer) => "value" in answer && isEmpty(toClient(answer.value)),
            )),
      },
    );
    this.#unanswered.add(exchange);
    try {
      return await exchange.answer;
    } finally {
      this.#unanswered.delete(exchange);
    }
  }

  async #send(
    operation: string,
    name: string,
    args: readonly (string | number)[] = [],
    describe?: (value: unknown) => string,
    isEmpty?: (value: unknown) => boolean,
  ): Promise<unknown> {
    const command = [name, ...args.map(String)] as const;
    const [answer] = await this.#exchange(operation, [command], describe, isEmpty);
    if ("error" in answer!) throw clientError(answer.error);
    return toClient(answer!.value);
  }

  async #blocking(operation: string, name: string, args: readonly string[]): Promise<unknown> {
    this.#blocked += 1;
    try {
      return await this.#send(operation, name, args, undefined, isNothing);
    } finally {
      this.#blocked -= 1;
    }
  }

  eval(source: string, count: number, ...args: readonly string[]): Promise<unknown> {
    this.#scripts.set(digestOf(source), source);
    return this.#runScript(source, "EVAL", [source, String(count), ...args], args);
  }

  /** Under the name of its script, so that a recorded case does not depend on what the client has cached. */
  evalsha(digest: string, count: number, ...args: readonly string[]): Promise<unknown> {
    const source = this.#scripts.get(digest) ?? "";
    return this.#runScript(source, "EVALSHA", [digest, String(count), ...args], args);
  }

  #runScript(
    source: string,
    command: string,
    sent: readonly string[],
    args: readonly string[],
  ): Promise<unknown> {
    const name = scriptName(source);
    const requestDeliveryId = args
      .map((arg) => /:request-publication(?:-claim)?:(.+)$/u.exec(arg)?.[1])
      .find((id) => id !== undefined);
    const operation = requestDeliveryId
      ? `${name}(${this.options.label(requestDeliveryId)})`
      : `${name}(${this.#topic(args[0]!)}${entryOf(name, args)})`;
    const describe = name === "claim" ? (value: unknown) => String(value === 1) : undefined;
    const isEmpty = name === "claim-recoverable" ? isNothingToClaim : undefined;
    return this.#send(operation, command, sent, describe, isEmpty);
  }

  #topic(key: string): string {
    const { named = (text) => text } = this.options;
    return named(key)
      .replace(/^.*?event-bus:(?:v2:)?/u, "")
      .replaceAll(UUID, "uuid")
      .replace(/managed-delivery:.*/u, "");
  }

  xadd(key: string, ...args: readonly string[]): Promise<unknown> {
    return this.#send(`xadd(${this.#topic(key)})`, "XADD", [key, ...args]);
  }

  xread(...args: readonly string[]): Promise<unknown> {
    const operation = `xread(${this.#topic(args.at(-2)!)})`;
    if (args.includes("BLOCK")) return this.#blocking(operation, "XREAD", args);
    return this.#send(operation, "XREAD", args, undefined, isNothing);
  }

  xreadgroup(...args: readonly string[]): Promise<unknown> {
    return this.#blocking(`xreadgroup(${this.#topic(args.at(-2)!)})`, "XREADGROUP", args);
  }

  xrange(key: string, ...args: readonly (string | number)[]): Promise<unknown> {
    return this.#send(`xrange(${this.#topic(key)} ${args[0]})`, "XRANGE", [key, ...args]);
  }

  xrevrange(key: string, ...args: readonly (string | number)[]): Promise<unknown> {
    return this.#send(`xrevrange(${this.#topic(key)})`, "XREVRANGE", [key, ...args]);
  }

  xpending(key: string, ...args: readonly (string | number)[]): Promise<unknown> {
    return this.#send(`xpending(${this.#topic(key)})`, "XPENDING", [key, ...args]);
  }

  xgroup(action: string, key: string, ...args: readonly string[]): Promise<unknown> {
    const operation = `xgroup-${action.toLowerCase()}(${this.#topic(key)})`;
    return this.#send(operation, "XGROUP", [action, key, ...args]);
  }

  hdel(key: string, ...fields: readonly string[]): Promise<unknown> {
    return this.#send(`hdel(${this.#topic(key)})`, "HDEL", [key, ...fields]);
  }

  del(...keys: readonly string[]): Promise<unknown> {
    return this.#send(`del(${keys.length})`, "DEL", keys);
  }

  scan(...args: readonly string[]): Promise<unknown> {
    return this.#send("scan", "SCAN", args);
  }

  time(): Promise<unknown> {
    return this.#send("time", "TIME");
  }

  ping(): Promise<unknown> {
    return this.#send("ping", "PING");
  }

  multi() {
    const commands: RedisCommand[] = [];
    const add = (name: string, args: readonly (string | number)[]) => {
      commands.push([name, ...args.map(String)]);
      return transaction;
    };
    const transaction = {
      set: (...args: readonly (string | number)[]) => add("SET", args),
      zadd: (...args: readonly (string | number)[]) => add("ZADD", args),
      zremrangebyrank: (...args: readonly (string | number)[]) => add("ZREMRANGEBYRANK", args),
      exec: async (): Promise<unknown> => {
        const operation = `exec(${commands.map(([name]) => name.toLowerCase()).join(" ")})`;
        const answers = await this.#exchange(operation, commands);
        if (answers.length === 0) {
          throw new ReplyError("EXECABORT Transaction discarded because of previous errors.");
        }
        return answers.map((answer) =>
          "error" in answer ? [clientError(answer.error), null] : [null, toClient(answer.value)],
        );
      },
    };
    return transaction;
  }
}

/** Lets production use the client as ioredis, and ends the case at the first member that is not modelled. */
function facade(client: SimulatedRedisClient, server: RedisServer): Redis {
  const guarded = new Proxy(client, {
    get(target, key) {
      const member: unknown = Reflect.get(target, key, target);
      if (typeof member === "function") return member.bind(target);
      // An await looks for `then`, and other code for symbols, on every value.
      if (member !== undefined || typeof key === "symbol" || key === "then") return member;
      return server.unsupported(`The simulated Redis client does not implement ${key}`);
    },
    set: (_, key) =>
      server.unsupported(`The simulated Redis client does not let ${String(key)} be replaced`),
  });
  return guarded as unknown as Redis;
}

export function createSimulatedRedisClient(options: RedisClientOptions): Redis {
  let connections = 0;
  const { generation, server } = options;
  server.attach?.({
    isAlive: () => generation.alive,
    isCutOff: () => generation.isCutOff("redis"),
    cut: (ms) => generation.cutOff("redis", ms, RETRIES_MS),
  });
  return facade(new SimulatedRedisClient(options, () => (connections += 1)), options.server);
}
