import Redis from "ioredis";
import { installVirtualGlobals } from "../engine/globals";
import { SimulatedRedis } from "../models/redis";
import { play, type Played } from "./play";
import { RealRedis } from "./real-redis";

export type Compared = {
  readonly seed: number;
  readonly commands: number;
  readonly played: Played;
  /** The first line in which the two differ. */
  readonly difference: string | undefined;
};

/** Real Redis measures how long an entry is pending with its own clock. Production only logs that time. */
function comparable(line: string): string {
  return / = \[\[/u.test(line) && line.includes("xpending")
    ? line.replaceAll(/,\d+,(\d+)\]/gu, ",idle,$1]")
    : line;
}

function firstDifference(name: string, model: readonly string[], real: readonly string[]) {
  const at = model.findIndex((line, index) => comparable(line) !== comparable(real[index] ?? ""));
  if (at < 0 && model.length === real.length) return undefined;
  const index = at < 0 ? model.length : at;
  const before = model.slice(Math.max(0, index - 6), index).join("\n");
  return `${name} line ${index} differs.\n${before}\n  model: ${model[index]}\n  Redis: ${real[index]}`;
}

/** Runs one case on the model and on real Redis. */
async function compareSeed(seed: number, steps: number, redis: Redis): Promise<Compared> {
  const model = await play(seed, steps, (simulation) => {
    const server = new SimulatedRedis(simulation);
    return Object.assign(server, { expiry: (key: string) => server.keyspace.expiresAt(key) });
  });
  let server: RealRedis | undefined;
  const prefix = `test:redis-parity:${crypto.randomUUID()}`;
  try {
    const real = await play(seed, steps, (simulation) => {
      const connected = new RealRedis(simulation, redis, prefix);
      server = connected;
      return Object.assign(connected, { expiry: (key: string) => connected.virtualExpiry(key) });
    });
    return {
      seed,
      commands: real.trace.filter((line) => line.endsWith(" executed")).length,
      played: model,
      difference:
        firstDifference("trace", model.trace, real.trace) ??
        firstDifference("state", model.state, real.state),
    };
  } finally {
    await server?.close();
  }
}

/** Runs the seeds, several at a time because each spends most of its time waiting for Redis. */
export async function compareSeeds(input: {
  readonly url: string;
  readonly seeds: readonly number[];
  readonly steps: number;
  readonly parallel: number;
  readonly onCompared?: (compared: Compared) => void;
}): Promise<readonly Compared[]> {
  const compared: Compared[] = [];
  const seeds = [...input.seeds];
  using _ = installVirtualGlobals(() => {});
  await Promise.all(
    Array.from({ length: input.parallel }, async () => {
      const redis = new Redis(input.url, { lazyConnect: true, retryStrategy: () => null });
      try {
        await redis.connect();
        for (let seed = seeds.shift(); seed !== undefined; seed = seeds.shift()) {
          const result = await compareSeed(seed, input.steps, redis);
          compared.push(result);
          input.onCompared?.(result);
        }
      } finally {
        redis.disconnect();
      }
    }),
  );
  return compared.toSorted((left, right) => left.seed - right.seed);
}
