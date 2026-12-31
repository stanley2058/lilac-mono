import { expect, setDefaultTimeout, test } from "bun:test";
import Redis from "ioredis";
import { TEST_REDIS_URL } from "@stanley2058/lilac-event-bus/tests/helpers/test-redis";
import { REDIS_WRITES } from "./models/redis-commands";
import { RETRIES_MS } from "./models/redis-client";
import { compareClients } from "./parity/compare-clients";
import { compareFullRedis } from "./parity/compare-full";

setDefaultTimeout(30_000);

/** Compares the seeds from 1 to this number, and what takes longer. */
const COUNT = Number(process.env.REDIS_PARITY_SEEDS ?? 0);
const SEEDS = Array.from({ length: COUNT > 0 ? COUNT : 24 }, (_, index) => index + 1);

test(
  "the simulated client does with a lost connection what ioredis does",
  async () => {
    const differences = await compareClients({ url: TEST_REDIS_URL, seeds: SEEDS, parallel: 12 });
    const texts = differences.map(({ seed, text }) => `Seed ${seed}:\n${text}`);
    expect(texts.slice(0, 2).join("\n\n")).toBe("");
  },
  20_000 + SEEDS.length * 1_000,
);

test("ioredis gives up when the simulated client does", () => {
  const redis = new Redis({ lazyConnect: true });
  const { maxRetriesPerRequest, retryStrategy } = redis.options;
  expect(maxRetriesPerRequest).toBe(20);
  const delays = Array.from({ length: maxRetriesPerRequest! }, (_, at) => retryStrategy!(at + 1));
  expect(delays.reduce<number>((total, delay) => total + Number(delay), 0)).toBe(RETRIES_MS);
});

test("Redis refuses the commands that the model refuses when its memory is full", async () => {
  const redis = new Redis(TEST_REDIS_URL);
  try {
    const names = [...REDIS_WRITES.keys()];
    const described = (await redis.call(
      "COMMAND",
      "INFO",
      ...names.map((name) => name.toLowerCase().replace(" ", "|")),
    )) as [string, number, string[]][];
    const real = described.map(([, , flags], index) => [
      names[index]!,
      flags.includes("denyoom") ? "refused when full" : "always runs",
    ]);
    expect(real).toEqual([...REDIS_WRITES]);
    expect(described.every(([, , flags]) => flags.includes("write"))).toBe(true);
  } finally {
    redis.disconnect();
  }
});

test.skipIf(COUNT === 0)(
  "a full Redis answers as the model does",
  async () => {
    const { model, real } = await compareFullRedis();
    expect(model).toEqual([...real]);
  },
  120_000,
);
