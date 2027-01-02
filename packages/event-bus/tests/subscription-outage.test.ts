import { afterEach, describe, expect, spyOn, test } from "bun:test";
import Redis, { ReplyError } from "ioredis";
import {
  createRedisStreamsBus,
  managedRedisPhysicalGroup,
  type RawMessageDecodeOutcome,
  type SubscriptionOptions,
} from "../index";
import {
  BEGIN_FRESH_SCRIPT,
  BEGIN_INVOCATION_SCRIPT,
  CLAIM_RECOVERABLE_SCRIPT,
  COMMIT_SCRIPT,
} from "../redis-managed-delivery/lua";
import { withinRedisDeadline } from "./helpers/isolated-redis";
import { removeBusKeys, TEST_REDIS_URL } from "./helpers/test-redis";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** As ioredis fails a command that has waited for 20 attempts to connect. */
function gaveUp(): Error {
  const error = new Error("Reached the max retries per request limit (which is 20).");
  error.name = "MaxRetriesPerRequestError";
  return error;
}

type Command = (...args: unknown[]) => Promise<unknown>;

/** `onCommand` sees each command of a subscription first, and may answer it with a failure. */
function fixture(
  onCommand: (
    name: string,
    args: readonly unknown[],
    client: Redis,
  ) => Error | Promise<Error> | undefined,
) {
  const redis = new Redis(TEST_REDIS_URL);
  const keyPrefix = `test:lilac-event-bus:subscription-outage:${crypto.randomUUID()}`;
  const duplicate = redis.duplicate.bind(redis);
  redis.duplicate = () => {
    const client = duplicate();
    // Every script goes through EVAL then, so that a test can tell them apart.
    Reflect.set(client, "evalsha", () =>
      Promise.reject(new ReplyError("ERR unknown command 'evalsha'")),
    );
    for (const name of ["xread", "xreadgroup", "eval"]) {
      const run = (Reflect.get(client, name) as Command).bind(client);
      Reflect.set(client, name, async (...args: unknown[]) => {
        const failure = await onCommand(name, args, client);
        if (failure) throw failure;
        return run(...args);
      });
    }
    return client;
  };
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
  return { raw, redis, publish, stream: `${keyPrefix}:topic` };
}

function valueOf(message: RawMessageDecodeOutcome): number {
  if ("_tag" in message || typeof message.data !== "number")
    throw new Error("Invalid fixture event");
  return message.data;
}

const TAIL: SubscriptionOptions = {
  mode: "tail",
  offset: { type: "begin" },
  batch: { maxWaitMs: 10 },
};
const WORK: SubscriptionOptions = {
  mode: "work",
  subscriptionId: "outage",
  startFrom: "beginning",
  batch: { maxWaitMs: 10 },
};

async function settled(redis: Redis, stream: string): Promise<void> {
  const group = managedRedisPhysicalGroup("work", "outage");
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const pending = await redis.xpending(stream, group);
    if (pending[0] === 0) return;
  }
  throw new Error("Expected every entry to be settled before the deadline");
}

function reader() {
  const seen: number[] = [];
  const waiting = new Map<number, () => void>();
  return {
    seen,
    read(value: number): Promise<void> {
      if (seen.includes(value)) return Promise.resolve();
      const read = Promise.withResolvers<void>();
      waiting.set(value, read.resolve);
      return withinRedisDeadline(read.promise, `entry ${value}`, 4_000);
    },
    async handle(message: RawMessageDecodeOutcome) {
      const value = valueOf(message);
      seen.push(value);
      waiting.get(value)?.();
      return { disposition: "commit" } as const;
    },
  };
}

describe("a subscription in an outage of Redis", () => {
  for (const { command, options, matches, failure } of [
    { command: "tail read", options: TAIL, matches: ["xread"], failure: gaveUp },
    { command: "group read", options: WORK, matches: ["xreadgroup"], failure: gaveUp },
    {
      command: "recovery",
      options: WORK,
      matches: ["eval", CLAIM_RECOVERABLE_SCRIPT],
      failure: gaveUp,
    },
    { command: "claim", options: WORK, matches: ["eval", BEGIN_FRESH_SCRIPT], failure: gaveUp },
    {
      command: "begin",
      options: WORK,
      matches: ["eval", BEGIN_INVOCATION_SCRIPT],
      failure: () => new ReplyError("OOM command not allowed when used memory > 'maxmemory'."),
    },
    { command: "commit", options: WORK, matches: ["eval", COMMIT_SCRIPT], failure: gaveUp },
  ]) {
    test(`repeats its ${command} and handles each entry once`, async () => {
      let failures = 0;
      let isAway = false;
      const { raw, redis, publish, stream } = fixture((name, args) => {
        if (!isAway || !matches.every((match) => match === name || match === args[0])) return;
        failures += 1;
        if (failures === 2) isAway = false;
        return failure();
      });
      const entries = reader();
      const interruptions: boolean[] = [];
      const subscription = (
        await raw.subscribe(
          "topic",
          { ...options, onInterruption: (interrupted) => interruptions.push(interrupted) },
          (message) => entries.handle(message),
        )
      ).unwrap();
      await publish(1);
      await entries.read(1);
      isAway = true;
      await publish(2);
      await entries.read(2);
      await publish(3);
      await entries.read(3);
      expect(entries.seen).toEqual([1, 2, 3]);
      expect(failures).toBe(2);
      expect(interruptions).toEqual([true, false]);
      if (options.mode !== "tail") await settled(redis, stream);
      expect((await subscription.stop()).status).toBe("ok");
      expect((await subscription.done).status).toBe("ok");
    });
  }

  test("starts its group again at the beginning when Redis has lost it", async () => {
    const { raw, redis, publish, stream } = fixture(() => undefined);
    const entries = reader();
    const subscription = (
      await raw.subscribe("topic", { ...WORK, startFrom: "latest" }, (message) =>
        entries.handle(message),
      )
    ).unwrap();
    await publish(1);
    await entries.read(1);
    await settled(redis, stream);
    await redis.del(stream);
    await publish(2);
    await entries.read(2);
    expect(entries.seen).toEqual([1, 2]);
    expect((await subscription.stop()).status).toBe("ok");
  });

  test("stops while it waits to repeat a command", async () => {
    const away = Promise.withResolvers<void>();
    const { raw } = fixture((name) => {
      if (name !== "xreadgroup") return;
      away.resolve();
      return gaveUp();
    });
    const subscription = (await raw.subscribe("topic", WORK, reader().handle)).unwrap();
    await away.promise;
    expect((await subscription.stop()).status).toBe("ok");
    expect((await subscription.done).status).toBe("ok");
  });

  for (const command of ["group read", "recovery"]) {
    test(`stops without a failure when its ${command} lost the group`, async () => {
      const interrupted = Promise.withResolvers<void>();
      const { raw } = fixture((name, args) => {
        const matches =
          command === "group read"
            ? name === "xreadgroup"
            : name === "eval" && args[0] === CLAIM_RECOVERABLE_SCRIPT;
        if (matches) return new ReplyError("NOGROUP No such key or consumer group");
      });
      const subscription = (
        await raw.subscribe(
          "topic",
          { ...WORK, onInterruption: () => interrupted.resolve() },
          reader().handle,
        )
      ).unwrap();
      await withinRedisDeadline(interrupted.promise, "group restoration", 2_000);
      expect((await subscription.stop()).status).toBe("ok");
      expect((await subscription.done).status).toBe("ok");
    });
  }

  test("stops without a failure when Redis refuses a command that the stop has overtaken", async () => {
    const asked = Promise.withResolvers<void>();
    const { raw } = fixture((name, args, client) => {
      if (name !== "eval" || args[0] !== CLAIM_RECOVERABLE_SCRIPT) return;
      const ended = Promise.withResolvers<Error>();
      client.once("end", () =>
        ended.resolve(new ReplyError("OOM command not allowed when used memory > 'maxmemory'.")),
      );
      asked.resolve();
      return ended.promise;
    });
    const subscription = (await raw.subscribe("topic", WORK, reader().handle)).unwrap();
    await asked.promise;
    expect((await subscription.stop()).status).toBe("ok");
    expect((await subscription.done).status).toBe("ok");
  });

  test("ends for a failure that does not pass, and leaves its connection alone from then on", async () => {
    const { raw } = fixture((name) =>
      name === "xreadgroup" ? new ReplyError("WRONGTYPE Operation against a key") : undefined,
    );
    const cleared = spyOn(globalThis, "clearInterval");
    const started = spyOn(globalThis, "setInterval");
    cleanups.push(async () => {
      cleared.mockRestore();
      started.mockRestore();
    });
    const subscription = (await raw.subscribe("topic", WORK, reader().handle)).unwrap();
    const maintenance = started.mock.results.at(
      started.mock.calls.findIndex(([, delay]) => delay === 10_000),
    )?.value;
    expect((await subscription.done).status).toBe("error");
    expect(cleared.mock.calls.some(([timer]) => timer === maintenance)).toBe(true);
  });

  test("lets the bus close while it is still starting", async () => {
    const { raw, redis } = fixture(() => undefined);
    const asked = Promise.withResolvers<void>();
    const evaluate = spyOn(redis, "eval").mockImplementation(() => {
      asked.resolve();
      return new Promise(() => {});
    });
    const starting = raw.subscribe("topic", WORK, reader().handle);
    await asked.promise;
    await withinRedisDeadline(raw.close(), "the bus to close", 4_000);
    evaluate.mockRestore();
    expect((await starting).status).toBe("error");
  });
});
