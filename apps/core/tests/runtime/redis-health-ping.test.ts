import { afterEach, expect, it } from "bun:test";
import { createServer } from "node:net";
import Redis from "ioredis";
import { TEST_REDIS_URL } from "@stanley2058/lilac-event-bus/tests/helpers/test-redis";
import { createRedisHealthPing } from "../../src/runtime/redis-health-ping";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function healthPing(url: string, timeoutMs?: number) {
  const redis = new Redis(url, { lazyConnect: true });
  const health = createRedisHealthPing(redis, timeoutMs);
  cleanups.push(() => {
    health.close();
    redis.disconnect();
  });
  return { redis, ping: health.ping };
}

it("does not wait for the replies of the shared connection", async () => {
  const { redis, ping } = healthPing(TEST_REDIS_URL);
  await redis.ping();
  const blocked = redis.blpop(`test:redis-health:${crypto.randomUUID()}`, 0).catch(() => null);

  await ping();

  redis.disconnect();
  await blocked;
});

it("accepts a reply that arrived while the event loop was blocked", async () => {
  const { ping } = healthPing(TEST_REDIS_URL, 100);
  await ping();
  for (let round = 0; round < 6; round++) {
    const answered = ping();
    // test-wait-justification: the case needs an event loop that is blocked past the timeout
    Bun.sleepSync(150);
    await answered;
  }
});

it("reports a Redis that does not answer once the timeout is over", async () => {
  const server = createServer(() => {});
  cleanups.push(() => server.close());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The server has no port");
  const { ping } = healthPing(`redis://127.0.0.1:${address.port}`, 50);
  const startedAt = performance.now();

  await expect(ping()).rejects.toThrow("redis ping timed out after 50ms");

  expect(performance.now() - startedAt).toBeLessThan(1_000);
});
