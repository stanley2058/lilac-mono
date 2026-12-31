import Redis from "ioredis";
import type { Simulation } from "../engine/simulation";
import {
  digestOf,
  readOptions,
  type RedisAnswer,
  type RedisAnswers,
  type RedisCommand,
  type RedisConnection,
  type RedisServer,
} from "../models/redis";
import type { RedisReply } from "../models/redis-commands";
import { RedisReplyError } from "../models/redis-streams";

const PREFIX = "lilac:event-bus";
const CLOCK_START_MS = 1_798_761_600_000;

type Waiting = {
  readonly connection: RedisConnection;
  readonly client: BlockingClient;
  readonly finish: (answer: RedisAnswer) => void;
};
type BlockingClient = {
  readonly redis: Redis;
  readonly id: string;
  /** Set once Redis has answered the read that this connection waits in. */
  answered?: RedisAnswer;
};

async function outcome(work: Promise<unknown>): Promise<RedisAnswer> {
  try {
    return { value: (await work) as RedisReply };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    // Redis adds where in a script a command failed.
    return { error: new RedisReplyError(error.message.replace(/ script: .*$/u, "")) };
  }
}

/** Redis returns the fields of a hash in an order of its own, the model in that of their names. */
const SORTED_HSCAN = `
local function sorted_hscan(...)
  local page = redis.call("HSCAN", ...)
  local names, values = {}, {}
  for index = 1, #page[2], 2 do
    names[#names + 1] = page[2][index]
    values[page[2][index]] = page[2][index + 1]
  end
  table.sort(names)
  local fields = {}
  for _, name in ipairs(names) do
    fields[#fields + 1] = name
    fields[#fields + 1] = values[name]
  end
  return {page[1], fields}
end
`;

/**
 * Real Redis under the simulated network and clock, so that it can take the place of the model in one case.
 * Its scripts read the virtual time, entries get virtual ids, and a key goes when its virtual time is over.
 * Everything else is what Redis does. The keys of each case have their own prefix.
 */
export class RealRedis implements RedisServer {
  readonly #clients = new Map<RedisConnection, BlockingClient>();
  readonly #waiting: Waiting[] = [];
  /** When keys go, in virtual time. */
  readonly #expiries = new Map<string, number>();
  /** Real keys get this expiry once their lifetime is known, so that the next one set always shows. */
  readonly #known = Date.now() + 60 * 60_000;
  /** Those that clients have sent, by digest. Whether Redis still has one is for Redis to say. */
  readonly #scripts = new Map<string, string>();
  #work: Promise<void> = Promise.resolve();

  constructor(
    private readonly simulation: Simulation,
    private readonly redis: Redis,
    private readonly prefix: string,
  ) {}

  /** Resolves once Redis has answered everything that it can answer at the present time. */
  async drained(): Promise<void> {
    await this.#work;
  }

  unsupported(what: string): never {
    return this.simulation.defect(what);
  }

  receive(
    connection: RedisConnection,
    commands: readonly RedisCommand[],
    answer: RedisAnswers,
  ): void {
    this.#later(async () => {
      await this.#expire();
      const [command] = commands;
      const blocks = command![0].startsWith("XREAD") && readOptions(command!).blockMs !== undefined;
      if (blocks) await this.#read(connection, command!, (result) => answer([result]));
      else answer(await this.#run(commands));
      await this.#serveWaiting();
    });
  }

  closed(connection: RedisConnection): void {
    this.#later(async () => {
      const at = this.#waiting.findIndex((waiting) => waiting.connection === connection);
      if (at < 0) return;
      const [{ client }] = this.#waiting.splice(at, 1) as [Waiting];
      this.#clients.delete(connection);
      client.redis.disconnect();
      while ((await this.#flags([client])).size > 0);
    });
  }

  virtualExpiry(key: string): number | undefined {
    return this.#expiries.get(key);
  }

  async close(): Promise<void> {
    await this.#work;
    for (const { redis } of this.#clients.values()) redis.disconnect();
    const keys = (await this.#scan(`${this.prefix}:*`)).map((key) => this.#real(key));
    if (keys.length > 0) await this.redis.del(...keys);
  }

  /** The pages of a scan depend on what other tests keep in the database. */
  async #scan(pattern: string): Promise<string[]> {
    const keys: string[] = [];
    let cursor = "0";
    do {
      const [next, page] = await this.redis.scan(cursor, "MATCH", pattern, "COUNT", 1_000);
      keys.push(...page);
      cursor = next;
    } while (cursor !== "0");
    return keys.map((key) => key.replace(this.prefix, PREFIX)).toSorted();
  }

  #later(work: () => Promise<void>): void {
    this.#work = this.#work.then(work);
  }

  #now(): number {
    return CLOCK_START_MS + this.simulation.now;
  }

  #real(text: string): string {
    return text.replaceAll(PREFIX, this.prefix);
  }

  #simulatedAnswer(answer: RedisAnswer): RedisAnswer {
    if ("value" in answer) return { value: this.#simulated(answer.value) };
    return { error: new RedisReplyError(answer.error.message.replaceAll(this.prefix, PREFIX)) };
  }

  #simulated(reply: RedisReply): RedisReply {
    if (typeof reply === "string") return reply.replaceAll(this.prefix, PREFIX);
    return Array.isArray(reply) ? reply.map((item: RedisReply) => this.#simulated(item)) : reply;
  }

  #virtual([name, ...args]: RedisCommand): RedisCommand {
    const now = this.#now();
    if (name === "XADD")
      return [name, args[0]!, args[1] === "*" ? `${now}-*` : args[1]!, ...args.slice(2)];
    if (name !== "EVAL" && name !== "EVALSHA") return [name, ...args];
    const [script, count, ...values] = args as [string, string, ...string[]];
    const source = name === "EVAL" ? script : (this.#scripts.get(script) ?? script);
    this.#scripts.set(digestOf(source), source);
    const program = source
      .replaceAll('redis.call("TIME")', "virtual_time")
      .replaceAll("redis.call('HSCAN',", "sorted_hscan(");
    // The prefix makes it a script of this case, which Redis does not know from another one.
    const sent = this.#real(`-- ${PREFIX}
local virtual_time = {ARGV[#ARGV - 1], table.remove(ARGV)}
table.remove(ARGV)
${program.includes("sorted_hscan") ? SORTED_HSCAN : ""}${program}`);
    return [
      name,
      name === "EVAL" ? sent : digestOf(sent),
      count,
      ...values.map((value) => (value === "*" ? `${now}-*` : value)),
      String(Math.floor(now / 1_000)),
      String((now % 1_000) * 1_000),
    ];
  }

  async #run(commands: readonly RedisCommand[]): Promise<readonly RedisAnswer[]> {
    const [first] = commands;
    if (commands.length === 1 && first![0] === "TIME") {
      const now = this.#now();
      return [{ value: [String(Math.floor(now / 1_000)), String((now % 1_000) * 1_000)] }];
    }
    if (first![0] === "SCAN") return [{ value: ["0", await this.#scan(this.#real(first![3]!))] }];
    const answers: RedisAnswer[] = [];
    if (commands.length === 1) {
      const [name, ...args] = this.#virtual(first!).map((text) => this.#real(text));
      answers.push(await outcome(this.redis.call(name!, ...args)));
    } else {
      const transaction = this.redis.multi();
      for (const command of commands) {
        const [name, ...args] = command.map((text) => this.#real(text));
        transaction.call(name!, ...args);
      }
      for (const [error, value] of (await transaction.exec()) ?? []) {
        answers.push(error ? { error } : { value: value as RedisReply });
      }
    }
    await this.#watchExpiries(commands);
    return answers.map((answer) => this.#simulatedAnswer(answer));
  }

  /** Learns the lifetimes that a command has set. All of them are whole seconds. */
  async #watchExpiries(commands: readonly RedisCommand[]): Promise<void> {
    const keys = new Set(commands.flat().filter((text) => text.startsWith(`${PREFIX}:`)));
    // Only the script that finishes a dead letter sets lifetimes, with EX, on keys that it is not given.
    const script = commands[0]![1] ?? "";
    if ((this.#scripts.get(script) ?? script).includes('"EX", ttl')) {
      for (const key of await this.#scan(`${this.prefix}:dead-letter:*`)) keys.add(key);
    }
    for (const key of keys) {
      const real = Number(await this.redis.call("PEXPIRETIME", this.#real(key)));
      if (real < 0) this.#expiries.delete(key);
      if (real < 0 || real === this.#known) continue;
      const lifetime = Math.ceil((real - Date.now()) / 1_000) * 1_000;
      this.#expiries.set(key, this.#now() + lifetime);
      await this.redis.call("PEXPIREAT", this.#real(key), String(this.#known));
    }
  }

  async #expire(): Promise<void> {
    for (const [key, virtual] of this.#expiries) {
      if (this.#now() <= virtual) continue;
      this.#expiries.delete(key);
      await this.redis.del(this.#real(key));
    }
  }

  async #client(connection: RedisConnection): Promise<BlockingClient> {
    const existing = this.#clients.get(connection);
    if (existing) return existing;
    const redis = this.redis.duplicate();
    const client: BlockingClient = { redis, id: String(await redis.client("ID")) };
    this.#clients.set(connection, client);
    return client;
  }

  /** What Redis says about each connection that it still knows. */
  async #flags(clients: readonly BlockingClient[]): Promise<ReadonlyMap<string, string>> {
    const ids = clients.map(({ id }) => id);
    const lines = String(await this.redis.call("CLIENT", "LIST", "ID", ...ids)).split("\n");
    return new Map(
      lines.flatMap((line) => {
        const id = /\bid=(\d+)/u.exec(line)?.[1];
        return id ? [[id, /\bflags=(\w+)/u.exec(line)?.[1] ?? ""]] : [];
      }),
    );
  }

  async #read(
    connection: RedisConnection,
    command: RedisCommand,
    answer: (result: RedisAnswer) => void,
  ): Promise<void> {
    const client = await this.#client(connection);
    const block = command.indexOf("BLOCK") + 1;
    const [name, ...args] = command.with(block, "0").map((text) => this.#real(text));
    client.answered = undefined;
    void outcome(client.redis.call(name!, ...args)).then((result) => {
      client.answered = this.#simulatedAnswer(result);
    });
    while (!client.answered && !(await this.#flags([client])).get(client.id)?.includes("b"));
    if (client.answered) {
      answer(client.answered);
      return;
    }
    const timeoutMs = Number(command[block]);
    const waiting: Waiting = {
      connection,
      client,
      finish: (result) => {
        cancel();
        this.#waiting.splice(this.#waiting.indexOf(waiting), 1);
        answer(result);
      },
    };
    const cancel = this.simulation.schedule({
      id: this.simulation.uniqueId(`${connection.name} waited ${timeoutMs} ms`),
      at: this.simulation.now + timeoutMs,
      owner: undefined,
      run: () =>
        this.#later(async () => {
          if (!this.#waiting.includes(waiting)) return;
          await this.redis.client("UNBLOCK", client.id);
          waiting.finish(await this.#answerOf(client));
        }),
    });
    this.#waiting.push(waiting);
  }

  async #answerOf(client: BlockingClient): Promise<RedisAnswer> {
    while (!client.answered) await this.redis.ping();
    return client.answered;
  }

  async #serveWaiting(): Promise<void> {
    if (this.#waiting.length === 0) return;
    const flags = await this.#flags(this.#waiting.map(({ client }) => client));
    for (const waiting of this.#waiting.slice()) {
      if (flags.get(waiting.client.id)?.includes("b")) continue;
      waiting.finish(await this.#answerOf(waiting.client));
    }
  }
}
