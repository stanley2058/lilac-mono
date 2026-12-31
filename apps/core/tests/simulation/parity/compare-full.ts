import Redis from "ioredis";
import { createIsolatedRedis } from "@stanley2058/lilac-event-bus/tests/helpers/isolated-redis";
import { connectSimulatedClient } from "./compare-clients";

const READ = `return redis.call("GET", KEYS[1])`;
const APPEND = `return redis.call("XADD", KEYS[1], "2-0", "name", "b")`;
const REMOVE_AND_APPEND = `redis.call("DEL", KEYS[2])
return redis.call("XADD", KEYS[1], "3-0", "name", "c")`;

/** Around everything that Lilac does with Redis: reads, writes that need memory, and writes that free some. */
const COMMANDS: readonly ((redis: Redis) => Promise<unknown>)[] = [
  (redis) => redis.multi().set("text", "a").zadd("scores", 1, "a").exec(),
  (redis) => redis.xadd("stream", "2-1", "name", "b"),
  (redis) => redis.xgroup("CREATE", "stream", "late", "0", "MKSTREAM"),
  (redis) => redis.eval(READ, 1, "text"),
  (redis) => redis.eval(APPEND, 1, "stream"),
  (redis) => redis.xreadgroup("GROUP", "group", "one", "COUNT", 1, "STREAMS", "stream", ">"),
  (redis) => redis.xrange("stream", "-", "+"),
  (redis) => redis.eval(REMOVE_AND_APPEND, 2, "stream", "absent"),
  (redis) => redis.xgroup("DELCONSUMER", "stream", "group", "one"),
  (redis) => redis.del("text"),
];

async function prepare(redis: Redis): Promise<void> {
  await redis.multi().set("text", "before").exec();
  await redis.xadd("stream", "1-0", "name", "a");
  await redis.xgroup("CREATE", "stream", "group", "0", "MKSTREAM");
}

async function outcome(work: Promise<unknown>): Promise<string> {
  try {
    return JSON.stringify(await work);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return `${error.name}: ${error.message.replace(/ script: .*$/u, "")}`;
  }
}

async function simulated(): Promise<string[]> {
  using connected = await connectSimulatedClient();
  const { redis, server, pass } = connected;
  const run = async <T>(work: Promise<T>): Promise<T> => {
    let ended = false;
    void work.finally(() => (ended = true)).catch(() => {});
    while (!ended) await pass(1);
    return work;
  };
  await run(prepare(redis));
  server.fillUp(60_000);
  const outcomes: string[] = [];
  for (const command of COMMANDS) outcomes.push(await run(outcome(command(redis))));
  return outcomes;
}

/** What the commands give when Redis has no memory left, from the model and from a Redis of its own. */
export async function compareFullRedis(): Promise<{
  readonly model: readonly string[];
  readonly real: readonly string[];
}> {
  const isolated = await createIsolatedRedis();
  const redis = new Redis(isolated.url);
  try {
    await prepare(redis);
    await redis.config("SET", "maxmemory", "1");
    const real: string[] = [];
    for (const command of COMMANDS) real.push(await outcome(command(redis)));
    return { model: await simulated(), real };
  } finally {
    redis.disconnect();
    await isolated.close();
  }
}
