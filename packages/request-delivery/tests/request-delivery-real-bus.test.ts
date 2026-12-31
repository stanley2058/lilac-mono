import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Result } from "better-result";
import { lilacEventTypes } from "@stanley2058/lilac-event-bus";
import {
  REQUEST_DELIVERY_RECEIPT_RETENTION_MS,
  RequestDeliveryCoordinator,
  SqliteRequestDeliveryStore,
  coreRequestDeliveryCodecs,
  createCoreRequestDeliveryAdmission,
  type CorePreparedRequestEnvelope,
  type RequestDeliveryPublisher,
} from "../src";
import { createRealCoreBusFixture, withBusDeadline } from "./helpers/real-core-bus";

type Fixture = Awaited<ReturnType<typeof createRealCoreBusFixture>>;

function preparedRequest() {
  const requestDeliveryId = crypto.randomUUID();
  const requestId = `durable-${crypto.randomUUID()}`;
  const envelope: CorePreparedRequestEnvelope = {
    headers: { request_id: requestId, session_id: requestId, request_client: "discord" },
    data: {
      requestDeliveryId,
      queue: "prompt",
      messages: [{ role: "user", content: "Preserve this request through recovery" }],
    },
  };
  return { requestDeliveryId, requestId, envelope, inputHandles: [] };
}

function reopen(fixture: Fixture) {
  const store = new SqliteRequestDeliveryStore({
    dbPath: join(fixture.directory, "request-delivery.sqlite"),
    codecs: coreRequestDeliveryCodecs,
  });
  const coordinator = new RequestDeliveryCoordinator({
    store,
    blobStore: fixture.blobs,
    admission: createCoreRequestDeliveryAdmission(fixture.blobs),
  });
  return { store, coordinator };
}

function afterRetention() {
  return Date.now() + REQUEST_DELIVERY_RECEIPT_RETENTION_MS + 1_000;
}

async function expireProducerClaim(fixture: Fixture, requestDeliveryId: string) {
  const key = `${fixture.keyPrefix}:v2:request-publication-claim:${requestDeliveryId}`;
  expect(await fixture.redis.exists(key)).toBe(1);
  expect(await fixture.redis.pexpire(key, 0)).toBe(1);
  expect(await fixture.redis.exists(key)).toBe(0);
}

describe("durable request delivery through Redis and SQLite", () => {
  test("recovers a lost publication reply after reopening SQLite without adding another stream entry", async () => {
    const fixture = await createRealCoreBusFixture();
    try {
      const request = preparedRequest();
      let streamId = "";
      const publisher: RequestDeliveryPublisher<CorePreparedRequestEnvelope> = {
        ...fixture.publisher,
        async publish(input) {
          const receipt = (await fixture.publisher.publish(input)).unwrap();
          streamId = receipt.streamId;
          return Result.err(new Error("Lost reply after Redis committed XADD"));
        },
      };
      const first = (await fixture.coordinator.prepareAndPublish(request, publisher)).unwrap();
      expect(first.status).toBe("ambiguous");
      expect(fixture.store.load(request.requestDeliveryId).unwrap().publication).toBeUndefined();
      const stream = `${fixture.keyPrefix}:v2:cmd.request`;
      expect(await fixture.redis.xlen(stream)).toBe(1);
      const restarted = reopen(fixture);
      try {
        const contended = (
          await restarted.coordinator.recoverPreparedPublications(fixture.publisher)
        ).unwrap();
        expect(contended.ambiguous).toBe(1);
        await expireProducerClaim(fixture, request.requestDeliveryId);
        const recovered = (
          await restarted.coordinator.recoverPreparedPublications(fixture.publisher)
        ).unwrap();
        expect(recovered).toMatchObject({ published: 1, ambiguous: 0, failures: [] });
        expect(restarted.store.load(request.requestDeliveryId).unwrap().publication?.streamId).toBe(
          streamId,
        );
        expect(await fixture.redis.xlen(stream)).toBe(1);
        const replay = (
          await restarted.coordinator.prepareAndPublish(request, fixture.publisher)
        ).unwrap();
        expect(replay.status).toBe("already-published");
        expect(await fixture.redis.xlen(stream)).toBe(1);
      } finally {
        restarted.store.close();
      }
    } finally {
      await fixture.close();
    }
  });

  test("takes a request once that was published again after its receipt in Redis had expired", async () => {
    const fixture = await createRealCoreBusFixture();
    try {
      const request = preparedRequest();
      const streamIds: string[] = [];
      const publisher: RequestDeliveryPublisher<CorePreparedRequestEnvelope> = {
        ...fixture.publisher,
        async publish(input) {
          streamIds.push((await fixture.publisher.publish(input)).unwrap().streamId);
          return Result.err(new Error("Lost reply after Redis committed XADD"));
        },
      };
      (await fixture.coordinator.prepareAndPublish(request, publisher)).unwrap();
      const marker = `${fixture.keyPrefix}:v2:request-publication:${request.requestDeliveryId}`;
      expect(await fixture.redis.pexpire(marker, 0)).toBe(1);
      await expireProducerClaim(fixture, request.requestDeliveryId);
      (await fixture.coordinator.recoverPreparedPublications(publisher)).unwrap();
      expect(new Set(streamIds).size).toBe(2);

      const outcomes = [];
      for (const streamId of streamIds) {
        const outcome = await fixture.coordinator.handleDelivery(
          request.requestDeliveryId,
          streamId,
        );
        outcomes.push(outcome);
      }
      expect(outcomes[1]).toMatchObject({ disposition: "commit", reason: "already-accepted" });
      expect(outcomes[0]).not.toMatchObject({ reason: "already-accepted" });
      expect(fixture.store.load(request.requestDeliveryId).unwrap().state).toBe("accepted");
    } finally {
      await fixture.close();
    }
  });

  for (const replyLostAfterConfirmation of [false, true]) {
    test(`recovers confirmation failure ${replyLostAfterConfirmation ? "after" : "before"} Redis confirmation`, async () => {
      const fixture = await createRealCoreBusFixture();
      try {
        const request = preparedRequest();
        const publisher: RequestDeliveryPublisher<CorePreparedRequestEnvelope> = {
          ...fixture.publisher,
          async confirm(input) {
            if (replyLostAfterConfirmation) (await fixture.publisher.confirm(input)).unwrap();
            return Result.err(new Error("Connection lost during publication confirmation"));
          },
        };
        const first = (await fixture.coordinator.prepareAndPublish(request, publisher)).unwrap();
        expect(first.status).toBe("ambiguous");
        const receipt = fixture.store.load(request.requestDeliveryId).unwrap().publication;
        expect(receipt?.streamId).toBeDefined();
        if (!replyLostAfterConfirmation)
          await expireProducerClaim(fixture, request.requestDeliveryId);
        const restarted = reopen(fixture);
        try {
          const recovered = (
            await restarted.coordinator.recoverPreparedPublications(fixture.publisher)
          ).unwrap();
          expect(recovered).toMatchObject({ alreadyPublished: 1, ambiguous: 0, failures: [] });
          expect(restarted.store.load(request.requestDeliveryId).unwrap().publication).toEqual(
            receipt,
          );
          expect(await fixture.redis.xlen(`${fixture.keyPrefix}:v2:cmd.request`)).toBe(1);
          expect(
            await fixture.redis.exists(
              `${fixture.keyPrefix}:v2:request-publication:${request.requestDeliveryId}`,
            ),
          ).toBe(0);
        } finally {
          restarted.store.close();
        }
      } finally {
        await fixture.close();
      }
    });
  }

  test("publishes a request again after Redis lost its entry, and keeps one that still waits", async () => {
    const fixture = await createRealCoreBusFixture();
    try {
      const stream = `${fixture.keyPrefix}:v2:cmd.request`;
      const waiting = preparedRequest();
      const lost = preparedRequest();
      for (const request of [waiting, lost])
        (await fixture.coordinator.prepareAndPublish(request, fixture.publisher)).unwrap();
      const waitingId = fixture.store.load(waiting.requestDeliveryId).unwrap()
        .publication!.streamId;
      const lostId = fixture.store.load(lost.requestDeliveryId).unwrap().publication!.streamId;
      expect(await fixture.redis.xdel(stream, lostId)).toBe(1);

      const restarted = reopen(fixture);
      try {
        const recovered = (
          await restarted.coordinator.recoverPreparedPublications(fixture.publisher)
        ).unwrap();
        expect(recovered).toMatchObject({ published: 1, alreadyPublished: 1, failures: [] });
        const again = restarted.store.load(lost.requestDeliveryId).unwrap().publication!.streamId;
        expect(again).not.toBe(lostId);
        const entries = await fixture.redis.xrange(stream, "-", "+");
        expect(entries.map(([id]) => id)).toEqual([waitingId, again]);
        expect(
          (await restarted.coordinator.handleDelivery(lost.requestDeliveryId, again)).disposition,
        ).toBe("accepted");
      } finally {
        restarted.store.close();
      }
    } finally {
      await fixture.close();
    }
  });

  test("retains a terminal tombstone until the real consumer commits before the producer receives its reply", async () => {
    const fixture = await createRealCoreBusFixture();
    try {
      const request = preparedRequest();
      const handled = Promise.withResolvers<void>();
      const subscription = (
        await fixture.bus.subscribeTopic(
          "cmd.request",
          { mode: "work", subscriptionId: "terminal-before-receipt", startFrom: "beginning" },
          async (message) => {
            expect(message.type).toBe(lilacEventTypes.CmdRequestMessage);
            expect(message.data.requestDeliveryId).toBe(request.requestDeliveryId);
            const accepted = await fixture.coordinator.handleDelivery(request.requestDeliveryId);
            expect(accepted.disposition).toBe("accepted");
            (
              await fixture.coordinator.terminalize({
                requestDeliveryId: request.requestDeliveryId,
                outcome: { kind: "completed" },
                transportCommitRequired: true,
              })
            ).unwrap();
            expect(
              (await fixture.coordinator.maintain({ now: afterRetention() })).unwrap()
                .tombstonesDeleted,
            ).toBe(0);
            handled.resolve();
            return Result.ok(undefined);
          },
          () => "dead-letter",
        )
      ).unwrap();
      try {
        const publisher: RequestDeliveryPublisher<CorePreparedRequestEnvelope> = {
          ...fixture.publisher,
          async publish(input) {
            const receipt = (await fixture.publisher.publish(input)).unwrap();
            await withBusDeadline(handled.promise, "terminal consumer");
            await fixture.waitForCommit(receipt.streamId);
            return Result.ok(receipt);
          },
        };
        const published = (
          await fixture.coordinator.prepareAndPublish(request, publisher)
        ).unwrap();
        expect(published).toMatchObject({ status: "published", record: { state: "terminal" } });
        expect(published.record.transportCommittedAt).toBeDefined();
        expect(published.record.publication?.streamId).toBeDefined();
        expect(
          (await fixture.coordinator.maintain({ now: afterRetention() })).unwrap()
            .tombstonesDeleted,
        ).toBe(1);
        expect(fixture.store.load(request.requestDeliveryId).isErr()).toBe(true);
      } finally {
        (await subscription.stop()).unwrap();
      }
    } finally {
      await fixture.close();
    }
  });

  test("recovers accepted work from reopened SQLite after Redis acknowledgement", async () => {
    const fixture = await createRealCoreBusFixture();
    try {
      const request = preparedRequest();
      const subscription = (
        await fixture.bus.subscribeTopic(
          "cmd.request",
          { mode: "work", subscriptionId: "accepted-recovery", startFrom: "beginning" },
          async (message) => {
            const accepted = await fixture.coordinator.handleDelivery(
              message.data.requestDeliveryId,
            );
            expect(accepted.disposition).toBe("accepted");
            return Result.ok(undefined);
          },
          () => "dead-letter",
        )
      ).unwrap();
      const publication = (
        await fixture.coordinator.prepareAndPublish(request, fixture.publisher)
      ).unwrap();
      const streamId = publication.record.publication?.streamId;
      if (!streamId) throw new Error("Publication receipt missing");
      await fixture.waitForCommit(streamId);
      (await subscription.stop()).unwrap();
      const restarted = reopen(fixture);
      try {
        const resumed: string[] = [];
        const recovery = (
          await restarted.coordinator.recoverAccepted(async (record) => {
            expect(record.work.data.messages).toEqual([
              { role: "user", content: "Preserve this request through recovery" },
            ]);
            expect(record.transportCommittedAt).toBeDefined();
            resumed.push(record.requestDeliveryId);
            return Result.ok(undefined);
          })
        ).unwrap();
        expect(recovery).toMatchObject({ resumed: 1, failures: [] });
        expect(resumed).toEqual([request.requestDeliveryId]);
        expect(await restarted.coordinator.handleDelivery(request.requestDeliveryId)).toEqual({
          disposition: "commit",
          reason: "already-accepted",
        });
        expect(await fixture.redis.xlen(`${fixture.keyPrefix}:v2:cmd.request`)).toBe(1);
      } finally {
        restarted.store.close();
      }
    } finally {
      await fixture.close();
    }
  });
});
