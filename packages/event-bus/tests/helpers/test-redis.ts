import type Redis from "ioredis";
import { env } from "@stanley2058/lilac-utils";

import { managedRedisGroupId } from "../../index";

// The production code and these tests walk the whole keyspace with SCAN and KEYS, so a shared
// database full of unrelated keys slows every test. Use one that other Lilac processes leave alone.
const TEST_REDIS_DATABASE = 13;

function testRedisUrl(): string {
  const url = new URL(env.redisUrl || "redis://127.0.0.1:6379");
  if (url.pathname.length <= 1 && !url.searchParams.get("db"))
    url.pathname = `/${TEST_REDIS_DATABASE}`;
  return url.toString();
}

export const TEST_REDIS_URL = testRedisUrl();

function groupNames(groups: unknown): string[] {
  if (!Array.isArray(groups)) throw new Error("Invalid Redis consumer group listing");
  return groups.map((group: unknown) => {
    const name: unknown = Array.isArray(group) ? group[group.indexOf("name") + 1] : undefined;
    if (typeof name !== "string") throw new Error("Invalid Redis consumer group");
    return name;
  });
}

/** Deletes every key under a test's prefix, plus the managed delivery state of its groups. */
export async function removeBusKeys(redis: Redis, keyPrefix: string): Promise<void> {
  const owned = await redis.keys(`${keyPrefix}:*`);
  const metadata = await Promise.all(
    owned.map(async (key) => {
      if ((await redis.type(key)) !== "stream") return [];
      const groups = groupNames(await redis.xinfo("GROUPS", key));
      return Promise.all(
        groups.map((group) =>
          redis.keys(`lilac:event-bus:managed-delivery:v2:${managedRedisGroupId(key, group)}:*`),
        ),
      );
    }),
  );
  const keys = [...owned, ...metadata.flat(2)];
  if (keys.length > 0) await redis.del(...keys);
}
