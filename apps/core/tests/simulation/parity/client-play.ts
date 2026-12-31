import { createHash } from "node:crypto";
import type Redis from "ioredis";
import type { Step } from "./client-script";

export type ClientPlayed = {
  /** The entries of the log, in the order in which Redis has stored them. */
  readonly stored: readonly string[];
  /** What the caller of each command got, in the order in which they got it. */
  readonly settled: readonly string[];
  /** The same for transactions. ioredis answers one some promises later than a command that came after it. */
  readonly transactions: readonly string[];
  /** Commands that nothing ever answers. */
  readonly unsettled: readonly string[];
  /** What a reader got that waits for entries on a connection of its own. */
  readonly read: readonly string[];
};

const APPEND = `local id = redis.call("XADD", KEYS[1], "*", "name", ARGV[1])
return id`;
const UNKNOWN = createHash("sha1").update("a script that nobody has sent").digest("hex");
const READ_BLOCK_MS = 600_000;

type Fields = readonly [id: string, fields: readonly string[]];

/** Sends the commands of a script over a client, and writes down what comes of them. */
export class PlayedClient {
  readonly reader: Redis;
  readonly #settled: { readonly name: string; readonly outcome: unknown }[] = [];
  readonly #open = new Set<string>();
  readonly #read: string[] = [];
  #scriptKnown = false;

  constructor(
    readonly writer: Redis,
    private readonly prefix: string,
  ) {
    this.reader = writer.duplicate();
    void this.#follow();
  }

  get log(): string {
    return `${this.prefix}:log`;
  }

  get members(): string {
    return `${this.prefix}:members`;
  }

  get waiting(): number {
    return this.#open.size;
  }

  entriesRead = 0;
  failedReads = 0;

  async #follow(): Promise<void> {
    for (let last = "0"; ;) {
      let reply: readonly [string, readonly Fields[]][] | null;
      try {
        const { reader, log } = this;
        reply = (await reader.xread(
          "COUNT",
          1,
          "BLOCK",
          READ_BLOCK_MS,
          "STREAMS",
          log,
          last,
        )) as typeof reply;
      } catch (error) {
        this.failedReads += 1;
        this.#read.push(errorText(error));
        if (this.#read.at(-1)!.includes("closed")) return;
        continue;
      }
      for (const [id, fields] of reply?.[0]?.[1] ?? []) {
        last = id;
        this.entriesRead += 1;
        this.#read.push(fields[1]!);
      }
    }
  }

  send({ command, name }: Extract<Step, { kind: "send" }>): void {
    this.#open.add(name);
    void this.#run(command, name).then(
      (outcome) => this.#settle(name, outcome),
      (error: unknown) => this.#settle(name, errorText(error)),
    );
  }

  #settle(name: string, outcome: unknown): void {
    this.#open.delete(name);
    this.#settled.push({ name, outcome });
  }

  async #run(command: string, name: string): Promise<unknown> {
    const { writer, log } = this;
    switch (command) {
      case "append":
        return writer.xadd(log, "*", "name", name);
      case "script": {
        // A script of this case, which Redis does not know from another one.
        const source = `${APPEND} -- ${this.prefix}`;
        const digest = createHash("sha1").update(source).digest("hex");
        if (this.#scriptKnown) return writer.evalsha(digest, 1, log, name);
        const id = await writer.eval(source, 1, log, name);
        this.#scriptKnown = true;
        return id;
      }
      case "unknown-script":
        return writer.evalsha(UNKNOWN, 1, log);
      case "transaction":
        return writer
          .multi()
          .set(`${this.prefix}:last`, name, "EX", 600)
          .zadd(this.members, 1, name)
          .exec();
      default: {
        const entries = (await writer.xrange(log, "-", "+")) as readonly Fields[];
        return entries.map(([, fields]) => fields[1]);
      }
    }
  }

  played(entries: readonly Fields[]): ClientPlayed {
    const places = new Map(entries.map(([id], index) => [id, `entry ${index + 1}`]));
    const text = (outcome: unknown): string =>
      (typeof outcome === "string" ? places.get(outcome) : undefined) ?? JSON.stringify(outcome);
    const settled = this.#settled.map(({ name, outcome }) => `${name} = ${text(outcome)}`);
    return {
      stored: entries.map(([, fields]) => fields[1]!),
      settled: settled.filter((line) => !line.startsWith("transaction")),
      transactions: settled.filter((line) => line.startsWith("transaction")),
      unsettled: [...this.#open],
      read: this.#read,
    };
  }
}

/** ioredis has a class for some of its errors, which production does not ask for. */
function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const kind = error.name === "ReplyError" ? "ReplyError" : "Error";
  return `${kind}: ${error.message.replace(/ Refer to .*$/u, "")}`;
}
