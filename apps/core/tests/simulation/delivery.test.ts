import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  MANAGED_REDIS_INITIAL_RETRY_DELAY_MS,
  MANAGED_REDIS_LEASE_MS,
  MANAGED_REDIS_MAX_ATTEMPTS,
  RedisEventDeadLetter,
  type RawDeliveryAction,
} from "@stanley2058/lilac-event-bus";
import * as managedScripts from "@stanley2058/lilac-event-bus/redis-managed-delivery/lua";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { installVirtualGlobals } from "./engine/globals";
import { SimulatedProcess } from "./engine/process";
import { Simulation } from "./engine/simulation";
import { connectSimulatedBus } from "./models/raw-bus";
import { SimulatedRedis } from "./models/redis";
import { scriptName } from "./models/script-names";

const TOPIC = "work.items";
const GROUP = "__lilac_managed_v2__:work:a";
const COMMIT = { disposition: "commit" } as const;
const RETRY = {
  disposition: "retry",
  failure: { kind: "handler-error", errorTag: "Synthetic", errorMessage: "fails" },
} as const;
/** Production looks for entries to recover once a second. */
const RECOVERY_SLACK_MS = 2_000;

let globals: Disposable;
beforeEach(() => {
  globals = installVirtualGlobals(() => {});
});
afterEach(() => globals[Symbol.dispose]());

/** One Core that consumes a topic, and a publisher that never fails. */
function world(input: {
  readonly action: RawDeliveryAction;
  readonly handlerMs?: number;
  readonly decisions?: Decisions;
}) {
  const simulation = new Simulation(new RecordedChooser(input.decisions ?? {}), {
    events: 20_000,
    eventsPerInstant: 500,
    virtualMs: 60 * 60_000,
  });
  const redis = new SimulatedRedis(simulation);
  const handled: { at: number; by: string; attempt: number }[] = [];

  const core = new SimulatedProcess(simulation, "core", (generation) =>
    generation.task("subscribe", async () => {
      const { bus, redis: client } = connectSimulatedBus({ generation, redis });
      const deadLetter = new RedisEventDeadLetter({
        redis: client,
        encryptionKey: new Uint8Array(32),
      });
      const started = await bus.subscribe(
        TOPIC,
        { mode: "work", subscriptionId: "a", startFrom: "beginning" },
        async (_, context) => {
          const attempt = context.mode === "tail" ? 1 : context.attempt;
          handled.push({ at: simulation.now, by: generation.id, attempt });
          if (input.handlerMs) {
            await new Promise<void>((done) => generation.after("work", input.handlerMs!, done));
          }
          return input.action;
        },
        { deadLetter },
      );
      if (started.isErr()) throw started.error;
      generation.task("done", async () => {
        const ended = await started.value.done;
        generation.note(`done: ${ended.isErr() ? ended.error.message : "ok"}`);
      });
    }),
  );
  core.startAfter(0);

  const publisher = new SimulatedProcess(simulation, "publisher", (generation) =>
    generation.task("publish", async () => {
      const { bus } = connectSimulatedBus({ generation, redis });
      const message = { topic: TOPIC, type: "synthetic", data: {} };
      await bus.publish(message, message);
    }),
  );

  return {
    simulation,
    redis,
    core,
    handled,
    publishAt: (at: number) => publisher.startAfter(at - simulation.now),
    async runTo(at: number): Promise<void> {
      const end = simulation.uniqueId("the end");
      simulation.schedule({ id: end, at, owner: undefined, run() {} });
      for (;;) {
        const lives = [core, publisher].flatMap(({ generation }) => generation ?? []);
        const event = await simulation.step(lives);
        if (event === undefined || event === end) return;
        core.crashAround(event);
      }
    },
    [Symbol.dispose]() {
      core.reclaim();
      publisher.reclaim();
    },
  };
}

describe("a blocked read", () => {
  test("returns at once when an entry is published", async () => {
    using run = world({ action: COMMIT });
    run.publishAt(300);
    await run.runTo(301);
    expect(run.handled).toEqual([{ at: 300, by: "core#1", attempt: 1 }]);
    expect(run.redis.pending(TOPIC, GROUP)).toEqual([]);
  });

  test("takes nothing once its instance has ended", async () => {
    using run = world({ action: COMMIT });
    await run.runTo(200);
    run.core.reclaim();
    run.publishAt(300);
    await run.runTo(10_000);
    expect(run.redis.streams.get(TOPIC)).toHaveLength(1);
    expect(run.redis.frontier(TOPIC, GROUP)).toBe("0-0");
    expect(run.redis.pending(TOPIC, GROUP)).toEqual([]);
  });
});

describe("a lease", () => {
  test("keeps the entry of a crashed consumer until it ends", async () => {
    using run = world({ action: COMMIT, handlerMs: 5_000 });
    run.publishAt(300);
    await run.runTo(1_000);
    run.core.restart();
    const leaseEnd = 300 + MANAGED_REDIS_LEASE_MS;
    expect(run.redis.pending(TOPIC, GROUP)).toMatchObject([
      { attempt: 1, leaseDeadline: leaseEnd },
    ]);

    await run.runTo(leaseEnd - 1);
    expect(run.handled).toEqual([{ at: 300, by: "core#1", attempt: 1 }]);
    await run.runTo(leaseEnd + RECOVERY_SLACK_MS);
    expect(run.handled.slice(1)).toMatchObject([{ by: "core#2", attempt: 2 }]);
  });

  test("is renewed while the handler works", async () => {
    using run = world({ action: COMMIT, handlerMs: 3 * MANAGED_REDIS_LEASE_MS });
    run.publishAt(300);
    await run.runTo(5 * MANAGED_REDIS_LEASE_MS);
    expect(run.handled).toHaveLength(1);
    expect(run.redis.pending(TOPIC, GROUP)).toEqual([]);
  });
});

describe("a commit", () => {
  async function commitWith(fate: string) {
    using neutral = world({ action: COMMIT });
    neutral.publishAt(300);
    await neutral.runTo(301);
    const sent = neutral.simulation.points.find(({ key }) => /^net:core#1>.*\.commit\(/u.test(key));
    const run = world({ action: COMMIT, decisions: { [sent!.key]: fate } });
    run.publishAt(300);
    await run.runTo(3 * MANAGED_REDIS_LEASE_MS);
    expect(run.simulation.taken).toEqual({ [sent!.key]: fate });
    return run;
  }

  test("that took effect is not repeated when its reply is lost", async () => {
    using run = await commitWith("reply-lost");
    expect(run.handled).toEqual([{ at: 300, by: "core#1", attempt: 1 }]);
    expect(run.redis.pending(TOPIC, GROUP)).toEqual([]);
  });

  test("that never reached Redis is repeated by the next instance", async () => {
    using run = await commitWith("refused");
    // A commit without an answer ends the subscription, so this instance does not recover the entry.
    expect(run.handled).toEqual([{ at: 300, by: "core#1", attempt: 1 }]);
    expect(run.redis.pending(TOPIC, GROUP)).toMatchObject([{ state: "in-flight", attempt: 1 }]);
    run.core.restart();
    await run.runTo(run.simulation.now + RECOVERY_SLACK_MS);
    expect(run.handled.slice(1)).toMatchObject([{ by: "core#2", attempt: 2 }]);
    expect(run.redis.pending(TOPIC, GROUP)).toEqual([]);
  });
});

test("retries wait longer each time, and the last one ends in a dead letter", async () => {
  using run = world({ action: RETRY });
  run.publishAt(300);
  await run.runTo(5 * 60_000);
  expect(run.handled.map(({ attempt }) => attempt)).toEqual([1, 2, 3, 4, 5]);
  expect(run.handled).toHaveLength(MANAGED_REDIS_MAX_ATTEMPTS);
  for (const [index, { at }] of run.handled.slice(1).entries()) {
    const waited = at - run.handled[index]!.at;
    const backoff = MANAGED_REDIS_INITIAL_RETRY_DELAY_MS * 2 ** index;
    expect(waited).toBeGreaterThanOrEqual(backoff * 0.8);
    expect(waited).toBeLessThanOrEqual(backoff * 1.2 + RECOVERY_SLACK_MS);
  }
  expect(run.redis.deadLetters()).toMatchObject([{ topic: TOPIC, attempt: "5" }]);
  expect(run.redis.pending(TOPIC, GROUP)).toEqual([]);
});

test("each managed script keeps its own name in traces", () => {
  for (const [constant, source] of Object.entries(managedScripts)) {
    const name = constant.replace("_SCRIPT", "").toLowerCase().replaceAll("_", "-");
    expect(scriptName(source)).toBe(name);
  }
});
