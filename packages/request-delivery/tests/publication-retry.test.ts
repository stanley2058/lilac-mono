import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { createMemoryBlobStore } from "@stanley2058/lilac-blob-storage";
import { Result, type Result as ResultType } from "better-result";

import {
  createCoreRequestDelivery,
  startRequestPublicationRetry,
  type CorePreparedRequestEnvelope,
  type RequestDeliveryPublisher,
} from "../src";

const INTERVAL_MS = 5_000;

function value<T, E extends Error>(result: ResultType<T, E>): T {
  return result.match({
    ok: (resultValue) => resultValue,
    err: (error) => {
      throw error;
    },
  });
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
}

async function createDelivery() {
  const blobStore = value(await createMemoryBlobStore());
  const delivery = createCoreRequestDelivery({ dbPath: ":memory:", blobStore });
  const names = new Map<string, string>();
  const stream: string[] = [];
  const claims: string[] = [];
  const redis = { down: false, contended: new Set<string>() };
  const nameOf = (requestDeliveryId: string) => names.get(requestDeliveryId) ?? requestDeliveryId;
  const publisher: RequestDeliveryPublisher<CorePreparedRequestEnvelope> = {
    async acquire({ requestDeliveryId }) {
      claims.push(nameOf(requestDeliveryId));
      if (redis.down) return Result.err(new Error("Connection refused"));
      if (redis.contended.has(nameOf(requestDeliveryId))) {
        return Result.ok({ status: "contended" });
      }
      return Result.ok({ status: "acquired", claim: { requestDeliveryId, token: "token" } });
    },
    async publish({ requestDeliveryId }) {
      stream.push(nameOf(requestDeliveryId));
      return Result.ok({ streamId: `${stream.length}-0` });
    },
    classifyFailure: () => ({ certainty: "ambiguous", code: "transport" }),
    confirm: async () => Result.ok("confirmed"),
    abandon: async () => Result.ok("abandoned"),
  };
  return {
    ...delivery,
    publisher,
    redis,
    stream,
    claims,
    submit(requestId: string, sessionId = "session-1") {
      const requestDeliveryId = crypto.randomUUID();
      names.set(requestDeliveryId, requestId);
      return delivery.coordinator
        .prepareAndPublish(
          {
            requestDeliveryId,
            requestId,
            envelope: {
              headers: { request_id: requestId, session_id: sessionId, request_client: "discord" },
              data: { requestDeliveryId, queue: "prompt", messages: [] },
            },
            inputHandles: [],
          },
          publisher,
        )
        .then((outcome) => value(outcome).status);
    },
    start(warnings: string[] = []) {
      return startRequestPublicationRetry({
        coordinator: delivery.coordinator,
        publisher,
        logger: {
          info: () => undefined,
          warn: (message) => warnings.push(message),
          error: (message) => warnings.push(message),
        },
        reportFatalPanic: (panic) => {
          throw panic;
        },
      });
    },
  };
}

describe("request publication retry", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: 0 });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  test("publishes a refused request while Core runs, and only once", async () => {
    const delivery = await createDelivery();
    const retry = delivery.start();
    delivery.redis.down = true;
    expect(await delivery.submit("request-1")).toBe("ambiguous");
    delivery.redis.down = false;

    jest.advanceTimersByTime(INTERVAL_MS);
    await settle();
    expect(delivery.stream).toEqual(["request-1"]);

    const claims = delivery.claims.length;
    jest.advanceTimersByTime(INTERVAL_MS);
    await settle();
    expect(delivery.stream).toEqual(["request-1"]);
    expect(delivery.claims).toHaveLength(claims);
    await retry.stop({ deadlineMs: 1_000 });
    delivery.store.close();
  });

  test("publishes a request again that Redis lost while Core runs", async () => {
    const delivery = await createDelivery();
    const retry = delivery.start();
    let entries = new Set(["1-0", "2-0"]);
    delivery.publisher.confirm = async ({ streamId }) =>
      Result.ok(entries.has(streamId) ? "confirmed" : "entry-missing");
    await delivery.submit("lost");
    await delivery.submit("waiting");
    entries = new Set(["2-0", "3-0"]);

    for (let pass = 0; pass < 6; pass += 1) {
      jest.advanceTimersByTime(INTERVAL_MS);
      await settle();
    }
    expect(delivery.stream).toEqual(["lost", "waiting"]);

    for (let pass = 0; pass < 3; pass += 1) {
      jest.advanceTimersByTime(INTERVAL_MS);
      await settle();
    }
    expect(delivery.stream).toEqual(["lost", "waiting", "lost"]);
    await retry.stop({ deadlineMs: 1_000 });
    delivery.store.close();
  });

  test("keeps the order of a session while an earlier request waits", async () => {
    const delivery = await createDelivery();
    const retry = delivery.start();
    delivery.redis.contended.add("first");
    expect(await delivery.submit("first")).toBe("ambiguous");
    expect(await delivery.submit("second")).toBe("ambiguous");
    expect(await delivery.submit("other", "session-2")).toBe("published");

    jest.advanceTimersByTime(INTERVAL_MS);
    await settle();
    expect(delivery.stream).toEqual(["other"]);

    delivery.redis.contended.clear();
    jest.advanceTimersByTime(INTERVAL_MS);
    await settle();
    expect(delivery.stream).toEqual(["other", "first", "second"]);
    await retry.stop({ deadlineMs: 1_000 });
    delivery.store.close();
  });

  test("publishes the requests of a session in the order in which they arrive", async () => {
    const delivery = await createDelivery();
    const acquire = delivery.publisher.acquire;
    const slow = Promise.withResolvers<void>();
    let calls = 0;
    delivery.publisher.acquire = async (input) => {
      calls += 1;
      if (calls === 1) await slow.promise;
      return acquire(input);
    };
    const outcomes = [delivery.submit("first"), delivery.submit("second")];
    await settle();
    slow.resolve();
    expect(await Promise.all(outcomes)).toEqual(["published", "published"]);
    expect(delivery.stream).toEqual(["first", "second"]);
    delivery.store.close();
  });

  test("starts no second pass while Redis does not answer, and reports an outage once", async () => {
    const delivery = await createDelivery();
    const warnings: string[] = [];
    const retry = delivery.start(warnings);
    delivery.redis.down = true;
    await delivery.submit("request-1");
    const acquire = delivery.publisher.acquire;
    const answer = Promise.withResolvers<void>();
    let calls = 0;
    delivery.publisher.acquire = async (input) => {
      calls += 1;
      await answer.promise;
      return acquire(input);
    };

    jest.advanceTimersByTime(INTERVAL_MS * 10);
    await settle();
    expect(calls).toBe(1);
    answer.resolve();
    await settle();
    jest.advanceTimersByTime(INTERVAL_MS);
    await settle();
    expect(calls).toBe(2);
    expect(warnings).toHaveLength(1);
    await retry.stop({ deadlineMs: 1_000 });
    delivery.store.close();
  });

  test("ends the current publication and starts no other one when it stops", async () => {
    const delivery = await createDelivery();
    const retry = delivery.start();
    delivery.redis.down = true;
    await delivery.submit("first");
    await delivery.submit("second", "session-2");
    delivery.redis.down = false;
    const publish = delivery.publisher.publish;
    const answer = Promise.withResolvers<void>();
    delivery.publisher.publish = async (input) => {
      await answer.promise;
      return publish(input);
    };

    jest.advanceTimersByTime(INTERVAL_MS);
    await settle();
    let stopped = false;
    const stop = retry.stop({ deadlineMs: 1_000 }).then(() => {
      stopped = true;
    });
    await settle();
    expect(stopped).toBe(false);
    answer.resolve();
    await stop;
    expect(delivery.stream).toEqual(["first"]);

    jest.advanceTimersByTime(INTERVAL_MS * 10);
    await settle();
    expect(delivery.stream).toEqual(["first"]);
    delivery.store.close();
  });

  test("does not hold up a shutdown when Redis never answers", async () => {
    const delivery = await createDelivery();
    const retry = delivery.start();
    delivery.redis.down = true;
    await delivery.submit("request-1");
    delivery.publisher.acquire = () => Promise.withResolvers<never>().promise;
    jest.advanceTimersByTime(INTERVAL_MS);
    await settle();

    const stop = retry.stop({ deadlineMs: 1_000 });
    jest.advanceTimersByTime(1_000);
    await stop;
    delivery.store.close();
  });
});
