import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Result } from "better-result";
import Redis from "ioredis";
import {
  createRedisStreamsBus,
  managedRedisGroupId,
  managedRedisPhysicalGroup,
  RedisEventDeadLetter,
  type RawDeliveryAction,
} from "../index";
import {
  BEGIN_FRESH_SCRIPT,
  BEGIN_INVOCATION_SCRIPT,
  CLAIM_RECOVERABLE_SCRIPT,
  COMMIT_SCRIPT,
} from "../redis-managed-delivery/lua";
import { removeBusKeys, TEST_REDIS_URL } from "./helpers/test-redis";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function within<T>(operation: Promise<T>, label: string): Promise<T> {
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => expired.reject(new Error(`Timed out: ${label}`)), 4_000);
  try {
    return await Promise.race([operation, expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

type Handle = (value: number, attempt: number) => Promise<RawDeliveryAction>;
const COMMIT: RawDeliveryAction = { disposition: "commit" };
const RETRY: RawDeliveryAction = {
  disposition: "retry",
  failure: { kind: "handler-error", errorTag: "Fixture", errorMessage: "try again" },
};

function fixture(options: { mode?: "work" | "fanout"; ordered?: boolean } = {}) {
  const mode = options.mode ?? "fanout";
  const admin = new Redis(TEST_REDIS_URL);
  const keyPrefix = `test:lilac-event-bus:ordered:${crypto.randomUUID()}`;
  const stream = `${keyPrefix}:topic`;
  const group = managedRedisPhysicalGroup(mode, "reader");
  const state = `lilac:event-bus:managed-delivery:v2:${managedRedisGroupId(stream, group)}`;
  const publisher = createRedisStreamsBus({ redis: admin, keyPrefix });
  const deadLetter = new RedisEventDeadLetter({
    redis: admin,
    encryptionKey: Buffer.alloc(32, 7),
    keyPrefix: `${keyPrefix}:dead-letter`,
  });
  cleanups.push(async () => {
    await publisher.close();
    await removeBusKeys(admin, keyPrefix);
    await admin.quit();
  });

  async function publish(...values: number[]): Promise<string[]> {
    const ids: string[] = [];
    for (const data of values) {
      const receipt = await publisher.publish(
        { topic: "topic", type: "fixture.event", data },
        { topic: "topic", type: "fixture.event" },
      );
      ids.push(receipt.id);
    }
    return ids;
  }

  /** Each reader has its own connections, as if it ran in its own process. */
  async function read(handle: Handle, prepare?: (client: Redis) => void) {
    const redis = new Redis(TEST_REDIS_URL);
    const clients = [redis];
    const duplicate = redis.duplicate.bind(redis);
    redis.duplicate = (...args: Parameters<Redis["duplicate"]>) => {
      const client = duplicate(...args);
      clients.push(client);
      prepare?.(client);
      return client;
    };
    const bus = createRedisStreamsBus({ redis, keyPrefix });
    const subscription = (
      await bus.subscribe(
        "topic",
        {
          mode,
          subscriptionId: "reader",
          consumerId: crypto.randomUUID(),
          startFrom: "beginning",
          batch: { maxWaitMs: 10 },
          ordered: options.ordered ?? true,
        },
        async (message, context) => {
          if ("_tag" in message || typeof message.data !== "number" || context.mode === "tail")
            throw new Error("Invalid fixture event");
          return handle(message.data, context.attempt);
        },
        { deadLetter },
      )
    ).unwrap();
    let crashed = false;
    cleanups.push(async () => {
      if (crashed) return;
      (await subscription.stop()).unwrap();
      await bus.close();
      redis.disconnect();
    });
    return {
      stop: async () => (await within(subscription.stop(), "stop")).unwrap(),
      crash() {
        crashed = true;
        for (const client of clients) client.disconnect();
      },
    };
  }

  async function pending(): Promise<number> {
    const summary = await admin.xpending(stream, group);
    return Number(summary[0]);
  }

  async function until(settled: () => Promise<boolean>, label: string): Promise<void> {
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) if (await settled()) return;
    throw new Error(`Timed out: ${label}`);
  }

  return { admin, state, publish, read, pending, until, deadLetterKey: `${keyPrefix}:dead-letter` };
}

/** Records what is handled, and resolves once `last` is. */
function recorder(last: number, handle: Handle = async () => COMMIT) {
  const seen: string[] = [];
  const reached = Promise.withResolvers<void>();
  return {
    seen,
    reached: () => within(reached.promise, `entry ${last}, after ${seen.join(" ")}`),
    handle: async (value: number, attempt: number) => {
      seen.push(attempt === 1 ? `${value}` : `${value}, attempt ${attempt}`);
      const action = await handle(value, attempt);
      if (value === last) reached.resolve();
      return action;
    },
  };
}

function holdAt(held: number) {
  const holding = Promise.withResolvers<void>();
  const handle: Handle = async (value) => {
    if (value !== held) return COMMIT;
    holding.resolve();
    return new Promise<never>(() => {});
  };
  return { handle, holding: () => within(holding.promise, `the handler of entry ${held}`) };
}

describe("ordered delivery", () => {
  test("an empty pending list saves one recovery check, including with a commit observer", async () => {
    const { publish, read } = fixture();
    await publish(1, 2, 3);
    const digest = createHash("sha1").update(CLAIM_RECOVERABLE_SCRIPT).digest("hex");
    let checks = 0;
    const atHandler: number[] = [];
    const observed: number[] = [];
    const idleCheck = Promise.withResolvers<void>();
    await read(
      async (value) => {
        atHandler.push(checks);
        return {
          disposition: "commit",
          observePostCommit: async () => {
            observed.push(value);
            return Result.ok(undefined);
          },
        };
      },
      (client) => {
        const send = client.sendCommand.bind(client);
        client.sendCommand = (command, stream) => {
          if (command.args[0] === CLAIM_RECOVERABLE_SCRIPT || command.args[0] === digest) {
            checks++;
            if (observed.length === 3) idleCheck.resolve();
          }
          return send(command, stream);
        };
      },
    );
    await within(idleCheck.promise, "recovery after the first empty read");
    expect(observed).toEqual([1, 2, 3]);
    expect(atHandler).toEqual([1, 1, 1]);
  });

  test("a reader that drained the group still waits for work another reader just took", async () => {
    const { publish, read, pending, until } = fixture();
    const committed = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const first = recorder(3, async (value) => {
      if (value !== 1) return COMMIT;
      return {
        disposition: "commit",
        observePostCommit: async () => {
          committed.resolve();
          await resume.promise;
          return Result.ok(undefined);
        },
      };
    });
    await publish(1, 2, 3);
    await read(first.handle);
    await within(committed.promise, "the commit of entry 1");
    const held = holdAt(2);
    const second = await read(held.handle);
    await held.holding();
    resume.resolve();
    await until(async () => (await pending()) === 2, "the read of entry 3");
    await second.stop();
    await first.reached();
    expect(first.seen).toEqual(["1", "2, attempt 2", "3"]);
  });

  test("a crash while an entry is held: the next reader starts with it", async () => {
    const { publish, read } = fixture();
    await publish(1, 2, 3, 4);
    const held = holdAt(2);
    const old = await read(held.handle);
    await held.holding();
    old.crash();

    const next = recorder(4);
    await read(next.handle);
    await next.reached();
    expect(next.seen).toEqual(["2, attempt 2", "3", "4"]);
  });

  test("a stop releases an entry whose handler is not finished", async () => {
    const { admin, state, publish, read } = fixture();
    const [, id] = await publish(1, 2, 3);
    const held = holdAt(2);
    const old = await read(held.handle);
    await held.holding();
    await old.stop();
    const [seconds] = await admin.time();
    expect(Number(await admin.zscore(`${state}:lease`, id!))).toBeLessThan(
      (Number(seconds) + 1) * 1_000,
    );

    const next = recorder(3);
    await read(next.handle);
    await next.reached();
    expect(next.seen).toEqual(["2, attempt 2", "3"]);
  });

  test("a stop commits an entry whose handler has finished", async () => {
    const { publish, read, pending } = fixture();
    await publish(1, 2);
    const committing = Promise.withResolvers<void>();
    const old = await read(
      async () => COMMIT,
      (client) => {
        const evaluate = client.eval.bind(client);
        Reflect.set(client, "eval", (...args: Parameters<Redis["eval"]>) => {
          if (args[0] !== COMMIT_SCRIPT) return evaluate(...args);
          committing.resolve();
          return new Promise((_, reject) =>
            client.once("end", () => reject(new Error("Connection is closed."))),
          );
        });
      },
    );
    await within(committing.promise, "the commit of entry 1");
    expect(await pending()).toBe(1);
    await old.stop();
    expect(await pending()).toBe(0);

    const next = recorder(2);
    await read(next.handle);
    await next.reached();
    expect(next.seen).toEqual(["2"]);
  });

  test.each([0, 1])(
    "a read reply lost after %i commits still precedes the next entry",
    async (after) => {
      const { publish, read } = fixture();
      await publish(1, 2, 3);
      const seen = recorder(3);
      let lost = false;
      await read(seen.handle, (client) => {
        const readGroup = client.xreadgroup.bind(client);
        Reflect.set(client, "xreadgroup", async (...args: Parameters<Redis["xreadgroup"]>) => {
          const reply = await readGroup(...args);
          if (lost || reply === null || seen.seen.length < after) return reply;
          lost = true;
          // The connection sends the command again, which reads the next entry.
          return readGroup(...args);
        });
      });
      await seen.reached();
      expect(lost).toBe(true);
      expect(seen.seen).toEqual(["1", "2", "3"]);
    },
  );

  for (const [name, script, first] of [
    ["claim", BEGIN_FRESH_SCRIPT, "1"],
    ["start", BEGIN_INVOCATION_SCRIPT, "1, attempt 2"],
    ["recovery", CLAIM_RECOVERABLE_SCRIPT, "1, attempt 2"],
  ] as const) {
    test(`a lost reply to a ${name} does not wait for the lease it left`, async () => {
      const { publish, read } = fixture();
      await publish(1, 2);
      if (name === "recovery") {
        const held = holdAt(1);
        const old = await read(held.handle);
        await held.holding();
        old.crash();
      }
      const seen = recorder(2);
      let lost = false;
      await read(seen.handle, (client) => {
        const evaluate = client.eval.bind(client);
        Reflect.set(client, "eval", async (...args: Parameters<Redis["eval"]>) => {
          const reply = await evaluate(...args);
          const [status] = Array.isArray(reply) ? reply : [];
          if (lost || args[0] !== script || status === "none") return reply;
          lost = true;
          return evaluate(...args);
        });
      });
      await seen.reached();
      expect(lost).toBe(true);
      expect(seen.seen).toEqual([first, "2"]);
    });
  }

  test("an entry that waits for a retry holds back newer ones", async () => {
    const { publish, read } = fixture();
    await publish(1, 2, 3);
    const seen = recorder(3, async (value, attempt) =>
      value === 1 && attempt === 1 ? RETRY : COMMIT,
    );
    await read(seen.handle);
    await seen.reached();
    expect(seen.seen).toEqual(["1", "1, attempt 2", "2", "3"]);
  });

  test("a stop does not wait for a retry that is due later", async () => {
    const { admin, state, publish, read, until } = fixture();
    const [id] = await publish(1, 2);
    const seen = recorder(2, async () => RETRY);
    const old = await read(seen.handle);
    await until(async () => (await admin.zscore(`${state}:due`, id!)) !== null, "the retry");
    await old.stop();
    expect(seen.seen).toEqual(["1"]);
    expect(await admin.hget(`${state}:message:${id}`, "state")).toBe("retry-scheduled");
  });

  test("a parked entry does not hold back newer ones, also after a restart", async () => {
    const { publish, read, pending, until } = fixture();
    await publish(1, 2, 3);
    const first = recorder(3, async (value) =>
      value === 2 ? { disposition: "park-pending" } : COMMIT,
    );
    const old = await read(first.handle);
    await first.reached();
    await until(async () => (await pending()) === 1, "the commit of entry 3");
    await old.stop();
    await publish(4);

    const next = recorder(4);
    await read(next.handle);
    await next.reached();
    expect([first.seen, next.seen]).toEqual([["1", "2", "3"], ["4"]]);
  });

  test("an entry that uses up its attempts becomes a dead letter, then newer ones follow", async () => {
    const { admin, state, publish, read, pending, until, deadLetterKey } = fixture();
    const [id] = await publish(1, 2);
    const seen = recorder(2, async (value) => (value === 1 ? RETRY : COMMIT));
    await read(seen.handle);
    for (let attempt = 1; attempt < 5; attempt++) {
      await until(async () => {
        const [current, due] = await admin.hmget(`${state}:message:${id}`, "attempt", "due_at");
        return current === String(attempt) && due !== null;
      }, `retry ${attempt}`);
      expect(seen.seen.at(-1)).toStartWith("1");
      await admin
        .multi()
        .hset(`${state}:message:${id}`, "due_at", "0")
        .zadd(`${state}:due`, 0, id!)
        .exec();
    }
    await seen.reached();
    expect(seen.seen).toEqual([
      "1",
      "1, attempt 2",
      "1, attempt 3",
      "1, attempt 4",
      "1, attempt 5",
      "2",
    ]);
    await until(async () => (await pending()) === 0, "the commit of entry 2");
    expect(await admin.zcard(`${deadLetterKey}:v3:records`)).toBe(1);
  });

  test("two readers that overlap keep one order, and the one that stops frees its entry", async () => {
    const { publish, read } = fixture();
    await publish(1);
    const seen: number[] = [];
    const shared = Promise.withResolvers<void>();
    const end = Promise.withResolvers<void>();
    let active = 0;
    const count: Handle = async (value) => {
      active += 1;
      expect(active).toBe(1);
      seen.push(value);
      await Promise.resolve();
      active -= 1;
      if (value === 40) shared.resolve();
      if (value === 42) end.resolve();
      return COMMIT;
    };
    const finishOld = Promise.withResolvers<void>();
    const oldHolds = Promise.withResolvers<void>();
    const held: Partial<Record<"old" | "new", () => void>> = {};
    const holding = Promise.withResolvers<"old" | "new">();
    const reader =
      (name: "old" | "new"): Handle =>
      async (value, attempt) => {
        if (value === 1 && name === "old" && attempt === 1) {
          oldHolds.resolve();
          await finishOld.promise;
          return COMMIT;
        }
        if (value !== 41 || attempt > 1) return count(value, attempt);
        const released = Promise.withResolvers<void>();
        held[name] = released.resolve;
        holding.resolve(name);
        await released.promise;
        return COMMIT;
      };
    const old = await read(reader("old"));
    await within(oldHolds.promise, "the old reader");
    const next = await read(reader("new"));
    await publish(...Array.from({ length: 19 }, (_, index) => index + 2));
    finishOld.resolve();
    await publish(...Array.from({ length: 20 }, (_, index) => index + 21));
    await within(shared.promise, "entry 40");
    expect(seen).toEqual(Array.from({ length: 40 }, (_, index) => index + 1));

    await publish(41, 42);
    const holder = await within(holding.promise, "the reader of entry 41");
    await (holder === "old" ? old : next).stop();
    await within(end.promise, "entry 42");
    expect(seen.slice(40)).toEqual([41, 42]);
    held[holder]?.();
  });
});

test("without `ordered`, an entry that a dead reader holds does not delay the others", async () => {
  const { publish, read, pending, until } = fixture({ mode: "work", ordered: false });
  await publish(1, 2, 3);
  const held = holdAt(1);
  const old = await read(held.handle);
  await held.holding();
  old.crash();

  const next = recorder(3);
  await read(next.handle);
  await next.reached();
  expect(next.seen).toEqual(["2", "3"]);
  await until(async () => (await pending()) === 1, "only entry 1 is left");
});
