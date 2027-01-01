import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  BlobInvalidInput,
  BlobUploadFailed,
  createMemoryBlobStore,
  type BlobStore,
} from "@stanley2058/lilac-blob-storage";
import { Result } from "better-result";
import Redis from "ioredis";
import {
  createRedisStreamsBus,
  managedRedisGroupId,
  managedRedisPhysicalGroup,
  RedisEventDeadLetter,
  type SubscriptionOptions,
} from "../index";
import { MANAGED_REDIS_LEASE_MS } from "../redis-managed-delivery";
import { withinRedisDeadline } from "./helpers/isolated-redis";
import { removeBusKeys, TEST_REDIS_URL } from "./helpers/test-redis";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Large enough that the evidence of its entry goes to the blob store. */
const REFUSED = "x".repeat(2_000);

type StartUpload = BlobStore["startUpload"];
const uploadFailed: StartUpload = async () =>
  Result.ok({
    handle: { version: 1, objectId: `b1_${"0".repeat(32)}` },
    completion: Promise.resolve(
      Result.err(new BlobUploadFailed({ reason: "write", message: "blob store away" })),
    ),
  });
const uploadRefused: StartUpload = async () =>
  Result.err(new BlobInvalidInput({ message: "evidence refused" }));

/** Each upload of evidence fails with the next of `failures`, until none is left. */
async function fixture(...failures: StartUpload[]) {
  const redis = new Redis(TEST_REDIS_URL);
  const keyPrefix = `test:lilac-event-bus:dead-letter-not-ready:${crypto.randomUUID()}`;
  const blobs = (await createMemoryBlobStore()).unwrap();
  const failed = Promise.withResolvers<void>();
  let uploads = 0;
  const deadLetter = new RedisEventDeadLetter({
    redis,
    encryptionKey: Buffer.alloc(32, 7),
    keyPrefix: `${keyPrefix}:dead-letter`,
    evidenceBlobStore: {
      async startUpload(input) {
        uploads += 1;
        const fail = failures.shift();
        if (!fail) return blobs.startUpload(input);
        const outcome = await fail(input);
        failed.resolve();
        return outcome;
      },
    },
  });
  const raw = createRedisStreamsBus({ redis, keyPrefix });
  cleanups.push(async () => {
    await raw.close();
    await removeBusKeys(redis, keyPrefix);
    await redis.quit();
  });
  const handled: string[] = [];

  async function subscribe(options: SubscriptionOptions) {
    return (
      await raw.subscribe(
        "topic",
        { ...options, batch: { maxWaitMs: 10 } },
        async (message, context) => {
          if ("_tag" in message || typeof message.data !== "string")
            throw new Error("Invalid fixture event");
          handled.push(context.cursor);
          if (message.data !== REFUSED) return { disposition: "commit" };
          return {
            disposition: "dead-letter",
            reason: {
              kind: "handler-error",
              errorTag: "Fixture",
              errorMessage: "refused",
            },
          };
        },
        { deadLetter },
      )
    ).unwrap();
  }

  async function until(reached: () => boolean | Promise<boolean>, label: string): Promise<void> {
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      if (await reached()) return;
      // A condition without I/O would keep the subscription from running.
      await redis.ping();
    }
    throw new Error(`Timed out: ${label}`);
  }

  async function endLease(mode: "work" | "fanout", id: string): Promise<void> {
    const group = managedRedisGroupId(
      `${keyPrefix}:topic`,
      managedRedisPhysicalGroup(mode, "reader"),
    );
    const state = `lilac:event-bus:managed-delivery:v2:${group}`;
    await redis.hset(`${state}:message:${id}`, "lease_deadline", "0");
    await redis.zadd(`${state}:terminal`, 0, id);
  }

  return {
    redis,
    handled,
    subscribe,
    until,
    endLease,
    uploads: () => uploads,
    failed: () => withinRedisDeadline(failed.promise, "the upload to fail", 4_000),
    publish: async (data: string) =>
      (
        await raw.publish(
          { topic: "topic", type: "fixture.event", data },
          { topic: "topic", type: "fixture.event" },
        )
      ).id,
    stored: () => redis.zcard(`${keyPrefix}:dead-letter:v3:records`),
    pending: async (mode: "work" | "fanout") =>
      Number(
        (await redis.xpending(`${keyPrefix}:topic`, managedRedisPhysicalGroup(mode, "reader")))[0],
      ),
  };
}

const WORK = { mode: "work", subscriptionId: "reader", startFrom: "beginning" } as const;
const ORDERED = {
  mode: "fanout",
  subscriptionId: "reader",
  startFrom: "beginning",
  ordered: true,
} as const;
const TAIL = { mode: "tail", offset: { type: "begin" } } as const;

describe("a dead letter that cannot be stored yet", () => {
  test("leaves its entry for the end of its lease and lets the others go on", async () => {
    const bus = await fixture(uploadFailed);
    const refused = await bus.publish(REFUSED);
    const next = await bus.publish("next");
    const subscription = await bus.subscribe(WORK);
    await bus.failed();
    await bus.until(() => bus.handled.includes(next), "the next entry");
    expect(await bus.stored()).toBe(0);
    await bus.until(async () => (await bus.pending("work")) === 1, "only the refused entry");

    await bus.endLease("work", refused);
    await bus.until(async () => (await bus.stored()) === 1, "the dead letter");
    await bus.until(async () => (await bus.pending("work")) === 0, "no entry left");
    expect(bus.handled).toEqual([refused, next]);
    expect((await subscription.stop()).status).toBe("ok");
    expect((await subscription.done).status).toBe("ok");
  });

  test("holds up an ordered reader, which does not ask again before the lease ends", async () => {
    const schedule = globalThis.setTimeout;
    const waiting = Promise.withResolvers<() => void>();
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      delayMs?: number,
    ) => {
      if (delayMs === MANAGED_REDIS_LEASE_MS) waiting.resolve(run);
      return schedule(run, delayMs);
    }) as typeof setTimeout);
    cleanups.push(async () => timers.mockRestore());
    const bus = await fixture(uploadFailed);
    const refused = await bus.publish(REFUSED);
    const next = await bus.publish("next");
    const subscription = await bus.subscribe(ORDERED);
    const endWait = await withinRedisDeadline(waiting.promise, "the wait for the lease", 4_000);
    expect(bus.handled).toEqual([refused]);
    expect(bus.uploads()).toBe(1);

    endWait();
    await bus.until(() => bus.handled.includes(next), "the next entry");
    expect(await bus.stored()).toBe(1);
    expect(bus.handled).toEqual([refused, next]);
    expect((await subscription.stop()).status).toBe("ok");
  });

  test("is stored by a tail before it reads on", async () => {
    const bus = await fixture(uploadFailed);
    const refused = await bus.publish(REFUSED);
    const next = await bus.publish("next");
    const subscription = await bus.subscribe(TAIL);
    await bus.until(() => bus.handled.includes(next), "the next entry");
    expect(await bus.stored()).toBe(1);
    expect(bus.handled).toEqual([refused, next]);
    expect((await subscription.stop()).status).toBe("ok");
    expect((await subscription.done).status).toBe("ok");
  });

  test("is stored by a tail after an outage of Redis", async () => {
    const bus = await fixture();
    const gaveUp = new Error("Reached the max retries per request limit (which is 20).");
    gaveUp.name = "MaxRetriesPerRequestError";
    await bus.publish(REFUSED);
    const next = await bus.publish("next");
    const time = spyOn(bus.redis, "time").mockRejectedValueOnce(gaveUp);
    await bus.subscribe(TAIL);
    await bus.until(() => bus.handled.includes(next), "the next entry");
    expect(time.mock.calls.length).toBeGreaterThan(1);
    expect(await bus.stored()).toBe(1);
  });

  test("still ends the subscription when the blob store refuses the evidence for good", async () => {
    const bus = await fixture(uploadRefused);
    await bus.publish(REFUSED);
    const subscription = await bus.subscribe(WORK);
    const done = await withinRedisDeadline(subscription.done, "the subscription to end", 4_000);
    expect(done.status).toBe("error");
    expect(await bus.pending("work")).toBe(1);
  });
});
