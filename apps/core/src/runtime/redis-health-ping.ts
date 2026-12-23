import type Redis from "ioredis";

const REDIS_HEALTH_TIMEOUT_MS = 1_000;

export function createRedisHealthPing(redis: Redis, timeoutMs = REDIS_HEALTH_TIMEOUT_MS) {
  // Redis answers a connection in order, so a ping on the shared one waits for its bulk replies.
  const connection = redis.duplicate({ lazyConnect: true });

  /** Rejects when Redis does not answer in time. */
  async function ping(): Promise<void> {
    const timedOut = Promise.withResolvers<never>();
    let timer = setTimeout(() => {
      // After a blocked event loop, this timer runs before a reply that already waits in the socket.
      // One more turn reads that reply.
      timer = setTimeout(() => {
        timedOut.reject(new Error(`redis ping timed out after ${timeoutMs}ms`));
      }, 0);
      timer.unref?.();
    }, timeoutMs);
    timer.unref?.();
    await Promise.race([connection.ping(), timedOut.promise]).finally(() => clearTimeout(timer));
  }

  return { ping, close: () => connection.disconnect() };
}
