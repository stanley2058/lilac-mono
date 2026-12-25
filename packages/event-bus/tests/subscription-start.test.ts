import { afterEach, describe, expect, test } from "bun:test";
import Redis from "ioredis";
import {
  createRedisStreamsBus,
  managedRedisPhysicalGroup,
  type RawBus,
  type RawMessageDecodeOutcome,
} from "../index";
import { removeBusKeys, TEST_REDIS_URL } from "./helpers/test-redis";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture() {
  const redis = new Redis(TEST_REDIS_URL);
  const keyPrefix = `test:lilac-event-bus:subscription-start:${crypto.randomUUID()}`;
  const raw = createRedisStreamsBus({ redis, keyPrefix });
  cleanups.push(async () => {
    await raw.close();
    await removeBusKeys(redis, keyPrefix);
    await redis.quit();
  });
  const publish = (value: number) =>
    raw.publish(
      { topic: "topic", type: "fixture.event", data: value },
      { topic: "topic", type: "fixture.event" },
    );
  return { raw, redis, keyPrefix, publish };
}

function messageValue(message: RawMessageDecodeOutcome): number {
  if ("_tag" in message || typeof message.data !== "number")
    throw new Error("Invalid fixture event");
  return message.data;
}

async function subscribe(
  raw: RawBus,
  mode: "work" | "fanout",
  startFrom: "beginning" | "latest" | undefined,
  subscriptionId: string,
  onMessage: (value: number) => void,
) {
  const subscription = (
    await raw.subscribe(
      "topic",
      { mode, subscriptionId, startFrom, batch: { maxWaitMs: 10 } },
      async (message) => {
        onMessage(messageValue(message));
        return { disposition: "commit" };
      },
    )
  ).unwrap();
  return subscription;
}

async function waitCommitted(redis: Redis, stream: string, group: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const pending = await redis.xpending(stream, group);
    if (Array.isArray(pending) && pending[0] === 0) return;
  }
  throw new Error("Expected subscription commit before the deadline");
}

describe("tail from now", () => {
  for (const [stream, offset] of [
    ["a stream with entries", { type: "now" }],
    ["a stream with entries", undefined],
    ["an empty stream", { type: "now" }],
  ] as const) {
    test(`reads what is published before its first read and between two reads of ${stream}, offset ${offset?.type}`, async () => {
      const { raw, redis, publish } = fixture();
      if (stream === "a stream with entries") await publish(0);
      const duplicate = redis.duplicate.bind(redis);
      let reads = 0;
      redis.duplicate = () => {
        const client = duplicate();
        const read = client.xread.bind(client) as (...args: unknown[]) => Promise<unknown>;
        Reflect.set(client, "xread", async (...args: unknown[]) => {
          reads += 1;
          if (reads === 2) await publish(2);
          // The first read answers empty, as if its time had run out.
          return reads === 1 ? null : read(...args);
        });
        return client;
      };
      const seen: number[] = [];
      const delivered = Promise.withResolvers<void>();
      const active = (
        await raw.subscribe(
          "topic",
          { mode: "tail", offset, batch: { maxWaitMs: 10 } },
          async (message) => {
            seen.push(messageValue(message));
            if (seen.at(-1) === 3) delivered.resolve();
            return { disposition: "commit" };
          },
        )
      ).unwrap();
      cleanups.push(async () => {
        (await active.stop()).unwrap();
      });
      await publish(1);
      while (!seen.includes(2) && reads < 50) await redis.ping();
      await publish(3);
      await delivered.promise;
      expect(seen).toEqual([1, 2, 3]);
    });
  }
});

describe("managed subscription initial frontier", () => {
  for (const mode of ["work", "fanout"] as const) {
    for (const startFrom of [undefined, "latest", "beginning"] as const) {
      test(`${mode} ${startFrom ?? "default"} selects only the initial group frontier`, async () => {
        const { raw, publish } = fixture();
        await publish(1);
        await publish(2);
        const seen: number[] = [];
        const delivered = Promise.withResolvers<void>();
        const active = await subscribe(raw, mode, startFrom, "initial", (value) => {
          seen.push(value);
          if (value === 3) delivered.resolve();
        });
        cleanups.push(async () => {
          (await active.stop()).unwrap();
        });
        await publish(3);
        await delivered.promise;
        expect(seen).toEqual(startFrom === "beginning" ? [1, 2, 3] : [3]);
      });
    }

    for (const initial of ["beginning", "latest"] as const) {
      test(`${mode} preserves the existing frontier when restarting from ${initial}`, async () => {
        const { raw, redis, keyPrefix, publish } = fixture();
        await publish(1);
        const firstSeen: number[] = [];
        const firstDelivered = Promise.withResolvers<void>();
        const first = await subscribe(raw, mode, initial, "durable", (value) => {
          firstSeen.push(value);
          if (value === 2) firstDelivered.resolve();
        });
        await publish(2);
        await firstDelivered.promise;
        await waitCommitted(
          redis,
          `${keyPrefix}:topic`,
          managedRedisPhysicalGroup(mode, "durable"),
        );
        (await first.stop()).unwrap();
        expect(firstSeen).toEqual(initial === "beginning" ? [1, 2] : [2]);
        await publish(3);
        const resumed: number[] = [];
        const resumedDelivered = Promise.withResolvers<void>();
        const second = await subscribe(
          raw,
          mode,
          initial === "beginning" ? "latest" : "beginning",
          "durable",
          (value) => {
            resumed.push(value);
            if (value === 4) resumedDelivered.resolve();
          },
        );
        cleanups.push(async () => {
          (await second.stop()).unwrap();
        });
        await publish(4);
        await resumedDelivered.promise;
        expect(resumed).toEqual([3, 4]);
      });
    }
  }
});
