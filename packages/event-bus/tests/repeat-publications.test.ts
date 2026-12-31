import { describe, expect, it } from "bun:test";
import { Result } from "better-result";
import Redis, { ReplyError } from "ioredis";

import {
  applyEventDeliveryPolicy,
  createLilacBus,
  createRedisStreamsBus,
  lilacEventTypes,
  repeatPublications,
  type LilacBus,
  type PublishMessage,
} from "../index";
import { withinRedisDeadline } from "./helpers/isolated-redis";
import { removeBusKeys, TEST_REDIS_URL } from "./helpers/test-redis";

type Sent = { readonly topic: string; readonly name: string };

/** A Redis that refuses each try of an event that `refuse` finds an error for. */
function fixture(refuse: (sent: Sent, tries: number) => string | undefined) {
  const publications = new AbortController();
  const taken: string[] = [];
  const tries = new Map<string, number>();
  const raw = createLilacBus({
    publish: async <TData>({ topic, data }: PublishMessage<TData>) => {
      const { runId, text } = data as { runId?: string; text?: string };
      const name = runId ?? text ?? "request";
      const count = (tries.get(name) ?? 0) + 1;
      tries.set(name, count);
      const error = refuse({ topic, name }, count);
      if (error) throw new Error(error);
      taken.push(name);
      return { id: "1-0", cursor: "1-0" };
    },
    subscribe: async () =>
      Result.ok({
        done: Promise.resolve(Result.ok(undefined)),
        stop: async () => Result.ok(undefined),
      }),
    fetch: async () => ({ messages: [] }),
    close: async () => {},
  });
  const bus = repeatPublications(raw, publications.signal);
  return { bus, publications, taken, tries };
}

const AWAY = "Connection is closed.";
const run = (bus: LilacBus, runId: string) =>
  bus.publish(lilacEventTypes.EvtWorkflowRunChanged, {
    runId,
    revisionId: "revision",
    state: "running",
    ts: 1,
  });
const reset = (bus: LilacBus, text: string) =>
  bus.publish(
    lilacEventTypes.EvtAgentOutputTextReset,
    { text },
    { headers: { request_id: "request", session_id: "session", request_client: "unknown" } },
  );

describe("repeatPublications", () => {
  it("publishes an event again until Redis takes it", async () => {
    const { bus, taken, tries } = fixture((_sent, count) => (count < 3 ? AWAY : undefined));
    expect((await run(bus, "one")).isOk()).toBe(true);
    expect(taken).toEqual(["one"]);
    expect(tries.get("one")).toBe(3);
  });

  it("keeps the order of a topic, and does not hold up another one", async () => {
    let isBack = false;
    const refused = Promise.withResolvers<void>();
    const { bus, taken } = fixture(({ topic }) => {
      if (topic !== "evt.workflow" || isBack) return undefined;
      refused.resolve();
      return AWAY;
    });
    const first = run(bus, "first");
    const second = run(bus, "second");
    await refused.promise;
    await Promise.resolve();
    const later = first.then(() => run(bus, "after the first"));
    expect((await reset(bus, "other topic")).isOk()).toBe(true);
    isBack = true;
    const third = run(bus, "third");
    await Promise.all([first, second, third, later]);
    expect(taken.slice(0, 3)).toEqual(["other topic", "first", "second"]);
    expect(taken.slice(3).toSorted()).toEqual(["after the first", "third"]);
  });

  it("lets a reader see a message before its deletion when Redis refuses only the message", async () => {
    const redis = new Redis(TEST_REDIS_URL);
    const keyPrefix = `test:lilac-event-bus:repeat-publications:${crypto.randomUUID()}`;
    const xadd = redis.xadd.bind(redis) as (...args: unknown[]) => Promise<string>;
    let isFull = true;
    Reflect.set(redis, "xadd", (...args: unknown[]) => {
      if (!isFull) return xadd(...args);
      isFull = false;
      return Promise.reject(
        new ReplyError("OOM command not allowed when used memory > 'maxmemory'."),
      );
    });
    const raw = createRedisStreamsBus({ redis, keyPrefix });
    const publications = new AbortController();
    const bus = repeatPublications(createLilacBus(raw), publications.signal);
    try {
      const seen: string[] = [];
      const readBoth = Promise.withResolvers<void>();
      const reader = await bus.subscribeTopic(
        "evt.adapter",
        { mode: "tail", offset: { type: "begin" }, batch: { maxWaitMs: 10 } },
        async ({ type }) => {
          seen.push(type);
          if (seen.length === 2) readBoth.resolve();
          return Result.ok(undefined);
        },
        applyEventDeliveryPolicy,
      );
      const message = { platform: "discord", channelId: "channel", messageId: "message" } as const;
      const published = await Promise.all([
        bus.publish(lilacEventTypes.EvtAdapterMessageCreated, {
          ...message,
          userId: "user",
          text: "never mind",
          ts: 1,
        }),
        bus.publish(lilacEventTypes.EvtAdapterMessageDeleted, { ...message, ts: 2 }),
      ]);
      expect(published.map((result) => result.isOk())).toEqual([true, true]);
      await withinRedisDeadline(readBoth.promise, "both events", 4_000);
      expect(seen).toEqual([
        lilacEventTypes.EvtAdapterMessageCreated,
        lilacEventTypes.EvtAdapterMessageDeleted,
      ]);
      expect((await reader.unwrap().stop()).isOk()).toBe(true);
    } finally {
      publications.abort();
      await raw.close();
      await removeBusKeys(redis, keyPrefix);
      await redis.quit();
    }
  });

  it("gives up what waits when its owner ends that", async () => {
    const refused = Promise.withResolvers<void>();
    const { bus, publications, taken } = fixture(({ name }, count) => {
      if (name === "first" && count === 2) refused.resolve();
      return AWAY;
    });
    const waiting = [run(bus, "first"), run(bus, "second")];
    await refused.promise;
    publications.abort();
    for (const published of await Promise.all(waiting)) expect(published.isErr()).toBe(true);
    expect((await run(bus, "late")).isErr()).toBe(true);
    expect(taken).toEqual([]);
  });

  it("does not repeat what Redis refuses for good, nor a request", async () => {
    const permanent = fixture(() => "WRONGTYPE Operation against a key");
    expect((await run(permanent.bus, "one")).isErr()).toBe(true);
    expect(permanent.tries.get("one")).toBe(1);

    const away = fixture(() => AWAY);
    const requested = await away.bus.publish(
      lilacEventTypes.CmdRequestMessage,
      { requestDeliveryId: crypto.randomUUID(), queue: "prompt", messages: [] },
      { headers: { request_id: "request", session_id: "session", request_client: "unknown" } },
    );
    expect(requested.isErr()).toBe(true);
    expect(away.tries.get("request")).toBe(1);
  });
});
