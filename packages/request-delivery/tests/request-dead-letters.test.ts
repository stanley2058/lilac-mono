import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createMemoryBlobStore, type BlobStore } from "@stanley2058/lilac-blob-storage";
import {
  createAttemptsExhaustedDeadLetterReason,
  createManagedEventDeadLetterRecord,
  managedRedisPhysicalGroup,
} from "@stanley2058/lilac-event-bus";
import { Result, type Result as ResultType } from "better-result";

import {
  createCoreRequestDelivery,
  createRequestDeadLetters,
  REQUEST_DELIVERY_RECEIPT_RETENTION_MS,
  RequestDeliveryCodecFailure,
  RequestDeliverySqliteFailure,
  type EndDeadLetteredRequest,
} from "../src";

function value<T, E extends Error>(result: ResultType<T, E>): T {
  return result.match({
    ok: (output) => output,
    err: (error) => {
      throw error;
    },
  });
}

const STREAM_ID = "7-0";

function exhausted(group = "agent-runner", topic: "cmd.request" | "evt.request" = "cmd.request") {
  return createManagedEventDeadLetterRecord({
    topic,
    cursor: STREAM_ID,
    mode: "work",
    physicalGroup: managedRedisPhysicalGroup("work", group),
    attempt: 5,
    recordedAt: 5,
    reason: createAttemptsExhaustedDeadLetterReason({ finalFailure: { kind: "lease-expired" } }),
    evidence: {
      source: { transport: "redis-streams", streamKey: topic, topic, messageId: STREAM_ID },
      wire: { kind: "bounded-complete", fields: [] },
    },
  });
}

describe("dead-lettered requests", () => {
  let blobs: BlobStore;
  let delivery: ReturnType<typeof createCoreRequestDelivery>;
  const requestDeliveryId = "0b0e5a0e-6f0f-4d8e-9d0c-3f6f0a3c1b11";

  beforeEach(async () => {
    blobs = value(await createMemoryBlobStore());
    delivery = createCoreRequestDelivery({ dbPath: ":memory:", blobStore: blobs });
    value(
      delivery.store.prepare({
        requestDeliveryId,
        requestId: "request-1",
        envelope: {
          headers: { request_id: "request-1", session_id: "session-1", request_client: "discord" },
          data: {
            requestDeliveryId,
            queue: "prompt",
            messages: [{ role: "user", content: "hello" }],
          },
        },
        inputHandles: [],
        createdAt: 1,
      }),
    );
    value(
      delivery.store.recordPublication({ requestDeliveryId, streamId: STREAM_ID, recordedAt: 2 }),
    );
  });

  afterEach(async () => {
    delivery.store.close();
    value(await blobs.close({ deadlineAtMs: Date.now() + 1_000 }));
  });

  function deadLetters(end?: EndDeadLetteredRequest) {
    const ended: string[] = [];
    const errors: string[] = [];
    const settlement = createRequestDeadLetters({
      ...delivery,
      runnerSubscriptionId: "agent-runner",
      logger: { error: (message) => errors.push(message) },
    });
    settlement.attach(async (record, streamId) => {
      ended.push(`${record.requestId} ${streamId}`);
      if (end) return end(record, streamId);
      return (
        await delivery.coordinator.terminalize({
          requestDeliveryId: record.requestDeliveryId,
          outcome: { kind: "failed", code: "intake-failed" },
        })
      ).map(() => undefined);
    });
    return { settlement, ended, errors };
  }

  test("ends a request whose deliveries all expired, and lets its record go", async () => {
    const { settlement, ended, errors } = deadLetters();
    value(await settlement.settle(exhausted()));

    expect(ended).toEqual(["request-1 7-0"]);
    expect(value(delivery.store.state(requestDeliveryId))).toEqual({
      state: "terminal",
      outcome: { kind: "failed", code: "intake-failed" },
    });
    const afterRetention = Date.now() + REQUEST_DELIVERY_RECEIPT_RETENTION_MS + 1_000;
    expect(
      value(await delivery.coordinator.maintain({ now: afterRetention })).tombstonesDeleted,
    ).toBe(1);
    expect(errors).toEqual([]);
  });

  function unconfirmedRequest() {
    expect(
      value(delivery.store.forgetLostPublication({ requestDeliveryId, streamId: STREAM_ID })),
    ).toBe(true);
    return {
      topic: "cmd.request",
      type: "cmd.request.message",
      id: STREAM_ID,
      ts: 3,
      key: "request-1",
      headers: { request_id: "request-1", session_id: "session-1", request_client: "discord" },
      data: { requestDeliveryId, queue: "prompt", messages: [{ role: "user", content: "hello" }] },
    };
  }

  test("retains an unconfirmed publication through a failed intake end and a restart", async () => {
    const message = unconfirmedRequest();
    const stopped = deadLetters(async () => Result.err(new Error("storage unavailable")));
    expect((await stopped.settlement.settle(exhausted(), message)).isErr()).toBe(true);
    expect(value(delivery.store.findByPublication(STREAM_ID))?.state).toBe("prepared");
    const restarted = deadLetters();
    value(await restarted.settlement.settle(exhausted()));
    expect(restarted.ended).toEqual(["request-1 7-0"]);
    expect(value(delivery.store.state(requestDeliveryId))).toEqual({
      state: "terminal",
      outcome: { kind: "failed", code: "intake-failed" },
    });
  });

  test("holds a dead letter until its publication can be stored", async () => {
    const message = unconfirmedRequest();
    const refused = spyOn(delivery.store, "recordPublication").mockReturnValueOnce(
      Result.err(
        new RequestDeliverySqliteFailure({ code: "SQLITE_FULL", message: "out of space" }),
      ),
    );
    try {
      const { settlement, ended } = deadLetters();
      expect((await settlement.settle(exhausted(), message)).isErr()).toBe(true);
      expect(ended).toEqual([]);
      value(await settlement.settle(exhausted(), message));
      expect(ended).toEqual(["request-1 7-0"]);
    } finally {
      refused.mockRestore();
    }
  });

  test("does not end an unconfirmed request for another session or a different publication", async () => {
    const message = unconfirmedRequest();
    const { settlement, ended } = deadLetters();
    value(
      await settlement.settle(exhausted(), {
        ...message,
        headers: { ...message.headers, session_id: "session-2" },
      }),
    );
    value(await settlement.settle(exhausted(), { ...message, id: "8-0" }));
    value(
      await settlement.settle(exhausted(), {
        ...message,
        data: { ...message.data, requestDeliveryId: crypto.randomUUID() },
      }),
    );
    expect(value(delivery.store.findByPublication(STREAM_ID))).toBeNull();
    value(delivery.store.recordPublication({ requestDeliveryId, streamId: "8-0", recordedAt: 3 }));
    value(await settlement.settle(exhausted(), message));
    expect(ended).toEqual([]);
    expect(value(delivery.store.state(requestDeliveryId)).state).toBe("prepared");
  });

  test("reports once when Core ends between the report and the stored dead letter", async () => {
    const { settlement, ended } = deadLetters();
    value(await settlement.settle(exhausted()));
    const restarted = deadLetters();
    value(await restarted.settlement.settle(exhausted()));

    expect([...ended, ...restarted.ended]).toEqual(["request-1 7-0"]);
  });

  test("reports after a restart when Core ended before the report", async () => {
    const stopped = deadLetters(async () => Result.err(new Error("stopped")));
    expect((await stopped.settlement.settle(exhausted())).isErr()).toBe(true);
    expect(value(delivery.store.state(requestDeliveryId)).state).toBe("prepared");

    const restarted = deadLetters();
    value(await restarted.settlement.settle(exhausted()));
    expect(restarted.ended).toEqual(["request-1 7-0"]);
  });

  test("reports once when the entry returns during its report", async () => {
    const reported = Promise.withResolvers<void>();
    const { settlement, ended } = deadLetters(async () => {
      await reported.promise;
      return Result.ok(undefined);
    });
    const settled = [settlement.settle(exhausted()), settlement.settle(exhausted())];
    reported.resolve();
    (await Promise.all(settled)).forEach(value);
    expect(ended).toEqual(["request-1 7-0"]);
  });

  test("keeps the entry when the database cannot be read, but not when the record is damaged", async () => {
    const settleWith = (error: RequestDeliverySqliteFailure | RequestDeliveryCodecFailure) =>
      createRequestDeadLetters({
        ...delivery,
        store: {
          findByPublication: () => Result.err(error),
          load: (id) => delivery.store.load(id),
          recordPublication: (input) => delivery.store.recordPublication(input),
        },
        runnerSubscriptionId: "agent-runner",
        logger: { error: () => undefined },
      }).settle(exhausted());

    const busy = new RequestDeliverySqliteFailure({
      code: "SQLITE_BUSY",
      message: "database is locked",
    });
    expect((await settleWith(busy)).isErr()).toBe(true);
    const damaged = new RequestDeliveryCodecFailure({ message: "invalid" });
    expect((await settleWith(damaged)).isOk()).toBe(true);
  });

  test("leaves an accepted request to its run", async () => {
    await delivery.coordinator.handleDelivery(requestDeliveryId);
    const { settlement, ended } = deadLetters();
    value(await settlement.settle(exhausted()));

    expect(ended).toEqual([]);
    expect(value(delivery.store.state(requestDeliveryId)).state).toBe("accepted");
  });

  test("ignores dead letters of other consumers and topics", async () => {
    const { settlement, ended } = deadLetters();
    value(await settlement.settle(exhausted("request-cache")));
    value(await settlement.settle(exhausted("agent-runner", "evt.request")));

    expect(ended).toEqual([]);
    expect(value(delivery.store.state(requestDeliveryId)).state).toBe("prepared");
  });
});
