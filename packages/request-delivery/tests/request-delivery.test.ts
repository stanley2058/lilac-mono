import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  BlobIntegrityFailure,
  BlobResolveTimeout,
  BlobUploadFailed,
  createMemoryBlobStore,
  materializeBlobRead,
  type BlobHandleV1,
  type BlobStore,
} from "@stanley2058/lilac-blob-storage";
import { createLilacBus, lilacEventTypes, type RawBus } from "@stanley2058/lilac-event-bus";
import { Result, type Result as ResultType } from "better-result";

import { TemporaryTranscriptStore } from "../../transcript/tests/helpers/migrated-transcript-db";
import {
  REQUEST_DELIVERY_RECEIPT_RETENTION_MS,
  REQUEST_DELIVERY_RESOLVE_TIMEOUT_MS,
  RequestDeliveryCoordinator,
  RequestDeliveryAdmissionRejected,
  RequestDeliverySqliteFailure,
  SqliteRequestDeliveryStore,
  collectCoreRequestInputHandles,
  coreRequestDeliveryCodecs,
  createCoreRequestDeliveryAdmission,
  createDurableCoreRequestBus,
  createLilacBusRequestDeliveryPublisher,
  createRequestDeliveryPostCommitObserver,
  readDamagedCoreRequest,
  type CorePreparedRequestEnvelope,
  type CoreRequestOutputMetadata,
  type CoreAcceptedRequestWork,
  type RequestDeliveryPublisher,
} from "../src";

async function resultValue<T, E extends Error>(result: Promise<ResultType<T, E>>): Promise<T> {
  return (await result).unwrap();
}

async function memoryBlobStore(): Promise<BlobStore> {
  return resultValue(createMemoryBlobStore());
}

function createStore(dbPath = ":memory:") {
  return new SqliteRequestDeliveryStore<
    CorePreparedRequestEnvelope,
    CoreAcceptedRequestWork,
    CoreRequestOutputMetadata
  >({
    dbPath,
    codecs: coreRequestDeliveryCodecs,
  });
}

function envelope(input: {
  requestDeliveryId: string;
  requestId: string;
  handle?: BlobHandleV1;
}): CorePreparedRequestEnvelope {
  return {
    headers: {
      request_id: input.requestId,
      session_id: "session-1",
      request_client: "discord",
    },
    data: {
      requestDeliveryId: input.requestDeliveryId,
      queue: "prompt",
      messages: [
        {
          role: "user",
          content: input.handle
            ? [
                { type: "text", text: "inspect" },
                {
                  type: "blob",
                  blob: input.handle,
                  mediaType: "text/plain",
                  filename: "input.txt",
                },
              ]
            : "hello",
        },
      ],
    },
  };
}

function coordinator(input: {
  store: ReturnType<typeof createStore>;
  blobStore: Pick<BlobStore, "resolve" | "open" | "delete">;
  now?: () => number;
  inputBlobRetained?: (objectId: string) => ResultType<boolean, Error>;
  activity?: { requestStarted(id: string): void; requestSettled(id: string): void };
  logger?: {
    debug(message: string, context: Readonly<Record<string, string | number | boolean>>): void;
    error(message: string, context: Readonly<Record<string, string | number | boolean>>): void;
  };
}) {
  return new RequestDeliveryCoordinator({
    store: input.store,
    blobStore: input.blobStore,
    admission: createCoreRequestDeliveryAdmission(input.blobStore),
    activity: input.activity,
    inputBlobRetained: input.inputBlobRetained,
    ...(input.now ? { now: input.now } : {}),
    ...(input.logger ? { logger: input.logger } : {}),
  });
}

function publicationClaimMethods() {
  return {
    async acquire(input: { readonly requestDeliveryId: string }) {
      return Result.ok({
        status: "acquired" as const,
        claim: {
          requestDeliveryId: input.requestDeliveryId,
          token: crypto.randomUUID(),
        },
      });
    },
    async confirm() {
      return Result.ok("confirmed" as const);
    },
    async abandon() {
      return Result.ok("abandoned" as const);
    },
  };
}

function prepareRequest(
  store: ReturnType<typeof createStore>,
  input: Parameters<typeof envelope>[0] & { readonly inputHandles?: readonly BlobHandleV1[] },
): CorePreparedRequestEnvelope {
  const preparedEnvelope = envelope(input);
  store
    .prepare({
      requestDeliveryId: input.requestDeliveryId,
      requestId: input.requestId,
      envelope: preparedEnvelope,
      inputHandles: input.inputHandles ?? [],
      createdAt: 1,
    })
    .unwrap();
  return preparedEnvelope;
}

function claimRawBus(onPublish: () => string): RawBus {
  return {
    publish: async () => ({ id: "ordinary-1", cursor: "ordinary-1" }),
    acquireRequestPublicationClaim: async (requestDeliveryId) => ({
      status: "acquired",
      claim: { requestDeliveryId, token: crypto.randomUUID() },
    }),
    publishClaimedRequest: async () => {
      const id = onPublish();
      return { status: "published", receipt: { id, cursor: id } };
    },
    confirmRequestPublication: async () => "confirmed",
    abandonRequestPublicationClaim: async () => "abandoned",
    subscribe: async () =>
      Result.ok({
        done: Promise.resolve(Result.ok(undefined)),
        stop: async () => Result.ok(undefined),
      }),
    fetch: async () => ({ messages: [] }),
    close: async () => {},
  };
}

async function close(store: ReturnType<typeof createStore>, blobs: BlobStore): Promise<void> {
  store.close();
  await blobs.close({ deadlineAtMs: Date.now() + 1_000 });
}

describe("durable request delivery", () => {
  test("publication checks read only earlier unpublished requests, even at identical timestamps", () => {
    const store = createStore();
    const ids = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
    ] as const;
    const [firstId, secondId, thirdId, lastId] = ids;
    for (const id of ids) {
      prepareRequest(store, { requestDeliveryId: id, requestId: id });
    }
    const publish = (id: string) =>
      store
        .recordPublication({
          requestDeliveryId: id,
          streamId: id,
          recordedAt: 2,
        })
        .unwrap();
    const pending = (beforeUnpublishedId: string) =>
      store
        .listPreparedForPublication({ unpublishedOnly: true, beforeUnpublishedId })
        .unwrap()
        .map((row) => row.requestDeliveryId);
    expect(pending(firstId)).toEqual([]);
    expect(pending(thirdId)).toEqual([firstId, secondId]);
    publish(secondId);
    expect(pending(thirdId)).toEqual([firstId]);
    publish(thirdId);
    expect(pending(thirdId)).toEqual([firstId, lastId]);
    expect(pending("missing")).toEqual([firstId, lastId]);
    const first = store.listPreparedForPublication({ limit: 2 }).unwrap();
    expect(first.map((row) => row.requestDeliveryId)).toEqual([firstId, secondId]);
    const rest = store.listPreparedForPublication({ afterSequence: first[1]!.sequence }).unwrap();
    expect(rest.map((row) => row.requestDeliveryId)).toEqual([thirdId, lastId]);
    store.close();
  });

  test("hands retained input blobs to transcript ownership when the request ends", async () => {
    const store = createStore();
    const transcripts = new TemporaryTranscriptStore();
    const blobs = await memoryBlobStore();
    try {
      const upload = (
        await blobs.startUpload({
          source: new TextEncoder().encode("retained image"),
          retention: { kind: "durable" },
        })
      ).unwrap();
      const ref = (await blobs.resolve(upload.handle, { timeoutMs: 1_000 })).unwrap();
      const id = crypto.randomUUID();
      prepareRequest(store, {
        requestDeliveryId: id,
        requestId: "retained",
        handle: upload.handle,
        inputHandles: [upload.handle],
      });
      let ownershipAvailable = false;
      const delivery = coordinator({
        store,
        blobStore: blobs,
        inputBlobRetained: (id) =>
          ownershipAvailable
            ? transcripts.readCoreOwnedBlob(id).map((blob) => blob !== null)
            : Result.err(new Error("Ownership lookup unavailable")),
      });
      const accepted = await delivery.handleDelivery(id);
      if (accepted.disposition !== "accepted") throw new Error("Expected admission");
      transcripts
        .saveRequestTranscript({
          requestId: "retained",
          sessionId: "session-1",
          requestClient: "discord",
          messages: accepted.record.work.data.messages,
        })
        .unwrap();
      (
        await delivery.terminalize({ requestDeliveryId: id, outcome: { kind: "completed" } })
      ).unwrap();
      expect(store.load(id).unwrap().state).toBe("terminal");
      expect((await blobs.resolve(upload.handle, { timeoutMs: 1_000 })).unwrap()).toEqual(ref);
      expect((await delivery.maintain()).unwrap().failures).toHaveLength(1);
      ownershipAvailable = true;
      expect((await delivery.maintain()).unwrap().failures).toEqual([]);
      expect(
        (
          await transcripts.maintainCoreOwnedBlobs({
            blobStore: blobs,
            limit: 10,
            now: Date.now() + 600_000,
          })
        ).unwrap().deleted,
      ).toBe(0);
      const read = (await blobs.open(ref)).unwrap();
      expect(new TextDecoder().decode((await materializeBlobRead(read)).unwrap())).toBe(
        "retained image",
      );
    } finally {
      transcripts.close();
      await close(store, blobs);
    }
  });

  test("tracks delivery activity before admission, across recovery, and through terminal outcomes", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const events: string[] = [];
    const activity = {
      requestStarted: (id: string) => {
        events.push(`start:${id}`);
      },
      requestSettled: (id: string) => {
        events.push(`settle:${id}`);
      },
    };
    const ids = new Map<string, string>();
    const delivery = coordinator({ store, blobStore: blobs, activity });
    for (const kind of ["completed", "cancelled", "abandoned"] as const) {
      const id = crypto.randomUUID();
      ids.set(kind, id);
      prepareRequest(store, { requestDeliveryId: id, requestId: kind });
      const pending = delivery.handleDelivery(id);
      expect(events.at(-1)).toBe(`start:${id}`);
      expect((await pending).disposition).toBe("accepted");
      await delivery.handleDelivery(id);
    }
    events.length = 0;
    const recovered = coordinator({ store, blobStore: blobs, activity });
    (
      await recovered.recoverAccepted(async (record) => {
        expect(events.at(-1)).toBe(`start:${record.requestDeliveryId}`);
        return Result.ok(undefined);
      })
    ).unwrap();
    expect(events).toHaveLength(3);
    for (const kind of ["completed", "cancelled", "abandoned"] as const) {
      const id = ids.get(kind)!;
      (await recovered.terminalize({ requestDeliveryId: id, outcome: { kind } })).unwrap();
      expect(events.at(-1)).toBe(`settle:${id}`);
      const count = events.length;
      await recovered.handleDelivery(id);
      expect(events).toHaveLength(count);
    }
    await close(store, blobs);
  });

  test("releases presence inhibition when admission parks or recovery fails", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const id = crypto.randomUUID();
    const active = new Set<string>();
    const activity = {
      requestStarted: (id: string) => {
        active.add(id);
      },
      requestSettled: (id: string) => {
        active.delete(id);
      },
    };
    prepareRequest(store, { requestDeliveryId: id, requestId: "parked" });
    const parked = new RequestDeliveryCoordinator({
      store,
      blobStore: blobs,
      activity,
      admission: {
        async validateAndBuildWork() {
          expect(active.has(id)).toBe(true);
          return Result.err(
            new RequestDeliveryAdmissionRejected({
              disposition: "park",
              code: "test-park",
              message: "Admission unavailable",
            }),
          );
        },
      },
    });
    expect((await parked.handleDelivery(id)).disposition).toBe("park");
    expect(active.size).toBe(0);
    const delivery = coordinator({ store, blobStore: blobs, activity });
    expect((await delivery.handleDelivery(id)).disposition).toBe("accepted");
    expect(active.has(id)).toBe(true);
    active.clear();
    await delivery.handleDelivery(id);
    expect(active.size).toBe(0);
    const recoveryError = new Error("Recovery unavailable");
    const summary = (
      await delivery.recoverAccepted(async () => {
        expect(active.has(id)).toBe(true);
        return Result.err(recoveryError);
      })
    ).unwrap();
    expect(summary.failures).toEqual([{ requestDeliveryId: id, error: recoveryError }]);
    expect(active.size).toBe(0);
    (await delivery.recoverAccepted(async () => Result.ok(undefined))).unwrap();
    expect(active.has(id)).toBe(true);
    (
      await delivery.terminalize({ requestDeliveryId: id, outcome: { kind: "completed" } })
    ).unwrap();
    expect(active.size).toBe(0);
    active.add(id);
    const load = spyOn(store, "load").mockReturnValue(
      Result.err(
        new RequestDeliverySqliteFailure({
          code: "SQLITE_BUSY",
          message: "Database busy",
        }),
      ),
    );
    expect((await delivery.handleDelivery(id)).disposition).toBe("park");
    expect(active.has(id)).toBe(true);
    load.mockRestore();
    await close(store, blobs);
  });

  test("routes every cmd.request on the Core bus through a prepared record", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const delivery = coordinator({ store, blobStore: blobs, now: () => 100 });
    const requestDeliveryId = crypto.randomUUID();
    let observedPrepared = false;
    let publishedCount = 0;
    const raw = claimRawBus(() => {
      publishedCount += 1;
      observedPrepared = store.load(requestDeliveryId).unwrap().state === "prepared";
      return "100-0";
    });
    const transportBus = createLilacBus(raw);
    const durableBus = createDurableCoreRequestBus({
      transportBus,
      coordinator: delivery,
      publisher: createLilacBusRequestDeliveryPublisher(transportBus),
    });

    const published = (
      await durableBus.publish(
        lilacEventTypes.CmdRequestMessage,
        envelope({ requestDeliveryId, requestId: "request-proxy" }).data,
        {
          headers: {
            request_id: "request-proxy",
            session_id: "session-1",
            request_client: "discord",
          },
        },
      )
    ).unwrap();

    expect(observedPrepared).toBe(true);
    expect(published).toMatchObject({ id: "100-0", topic: "cmd.request" });
    expect(store.load(requestDeliveryId).unwrap().publication?.streamId).toBe("100-0");
    await durableBus.publish(
      lilacEventTypes.CmdRequestMessage,
      envelope({ requestDeliveryId, requestId: "request-proxy" }).data,
      {
        headers: {
          request_id: "request-proxy",
          session_id: "session-1",
          request_client: "discord",
        },
      },
    );
    expect(publishedCount).toBe(1);
    await close(store, blobs);
  });

  test("tells a producer that a request is still pending, and publishes it once", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const delivery = coordinator({ store, blobStore: blobs, now: () => 100 });
    let claims = 0;
    let publishedCount = 0;
    const raw = {
      async acquireRequestPublicationClaim(requestDeliveryId: string) {
        claims += 1;
        if (claims === 1) return { status: "contended" };
        return {
          status: "acquired",
          claim: { requestDeliveryId, token: crypto.randomUUID() },
        };
      },
      async publishClaimedRequest() {
        publishedCount += 1;
        return { status: "published", receipt: { id: "100-0", cursor: "100-0" } };
      },
      async confirmRequestPublication() {
        return "confirmed";
      },
    } as Partial<RawBus> as RawBus;
    const transportBus = createLilacBus(raw);
    const durableBus = createDurableCoreRequestBus({
      transportBus,
      coordinator: delivery,
      publisher: createLilacBusRequestDeliveryPublisher(transportBus),
    });
    const { data } = envelope({
      requestDeliveryId: crypto.randomUUID(),
      requestId: "request-pending",
    });
    const publish = () =>
      durableBus.publish(lilacEventTypes.CmdRequestMessage, data, {
        headers: {
          request_id: "request-pending",
          session_id: "session-1",
          request_client: "discord",
        },
      });

    const first = await publish();
    expect(first.match({ ok: () => null, err: (error) => error })).toMatchObject({
      _tag: "EventPublishTransportFailed",
      pending: true,
    });
    expect((await publish()).unwrap()).toMatchObject({ id: "100-0" });
    expect(publishedCount).toBe(1);
    store.close();
    await blobs.close({ deadlineAtMs: Date.now() + 1_000 });
  });

  test.each(["accepted", "terminal"] as const)(
    "a producer that lost the reply and sends an %s request again gets its publication",
    async (state) => {
      const store = createStore();
      const blobs = await memoryBlobStore();
      const delivery = coordinator({ store, blobStore: blobs, now: () => 100 });
      let publications = 0;
      const requestDeliveryId = crypto.randomUUID();
      const durableBus = createDurableCoreRequestBus({
        transportBus: createLilacBus(claimRawBus(() => "unused")),
        coordinator: delivery,
        publisher: {
          ...publicationClaimMethods(),
          publish: async () => {
            publications += 1;
            return Result.err(new Error("The reply was lost"));
          },
          classifyFailure: () => ({ certainty: "ambiguous", code: "transport" }),
        },
      });
      const { data, headers } = envelope({ requestDeliveryId, requestId: "request-reply-lost" });
      const publish = () =>
        durableBus.publish(lilacEventTypes.CmdRequestMessage, data, { headers });

      expect((await publish()).match({ ok: () => null, err: (error) => error })).toMatchObject({
        pending: true,
      });
      await delivery.handleDelivery(requestDeliveryId, "100-0");
      if (state === "terminal")
        (
          await delivery.terminalize({ requestDeliveryId, outcome: { kind: "completed" } })
        ).unwrap();
      expect(store.load(requestDeliveryId).unwrap().state).toBe(state);
      expect((await publish()).unwrap()).toMatchObject({ id: "100-0", duplicate: true });
      expect(publications).toBe(1);
      await close(store, blobs);
    },
  );

  test("fails a request that is sent again after its publication failed for good", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const delivery = coordinator({ store, blobStore: blobs });
    const requestDeliveryId = crypto.randomUUID();
    const requestId = "request-publication-refused";
    const publish = () =>
      delivery.prepareAndPublish(
        {
          requestDeliveryId,
          requestId,
          envelope: envelope({ requestDeliveryId, requestId }),
          inputHandles: [],
        },
        {
          ...publicationClaimMethods(),
          publish: async () => Result.err(new Error("Redis refused the entry")),
          classifyFailure: () => ({ certainty: "known", code: "refused" }),
        },
      );

    expect((await publish()).unwrap().status).toBe("terminalized");
    expect((await publish()).match({ ok: () => null, err: (error) => error.name })).toBe(
      "RequestDeliveryConflict",
    );
    await close(store, blobs);
  });

  test("publishes active cancel, steer, interrupt, and workflow controls with one request ID", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const delivery = coordinator({ store, blobStore: blobs, now: () => 100 });
    let publishedCount = 0;
    const raw = claimRawBus(() => {
      publishedCount += 1;
      return `${publishedCount}-0`;
    });
    const transportBus = createLilacBus(raw);
    const durableBus = createDurableCoreRequestBus({
      transportBus,
      coordinator: delivery,
      publisher: createLilacBusRequestDeliveryPublisher(transportBus),
    });
    const requestId = "discord:active-control-session:request";
    const deliveries = [
      {
        requestDeliveryId: crypto.randomUUID(),
        queue: "prompt" as const,
        messages: [{ role: "user" as const, content: "start" }],
        requestClient: "discord" as const,
      },
      {
        requestDeliveryId: crypto.randomUUID(),
        queue: "interrupt" as const,
        messages: [],
        raw: { cancel: true, requiresActive: true },
        requestClient: "discord" as const,
      },
      {
        requestDeliveryId: crypto.randomUUID(),
        queue: "steer" as const,
        messages: [{ role: "user" as const, content: "change direction" }],
        requestClient: "discord" as const,
      },
      {
        requestDeliveryId: crypto.randomUUID(),
        queue: "interrupt" as const,
        messages: [{ role: "user" as const, content: "replace active work" }],
        requestClient: "discord" as const,
      },
      {
        requestDeliveryId: crypto.randomUUID(),
        queue: "interrupt" as const,
        messages: [],
        raw: { cancel: true, cancelQueued: true, requiresActive: false },
        requestClient: "unknown" as const,
      },
    ];

    for (const command of deliveries) {
      const published = await durableBus.publish(
        lilacEventTypes.CmdRequestMessage,
        {
          requestDeliveryId: command.requestDeliveryId,
          queue: command.queue,
          messages: command.messages,
          ...("raw" in command ? { raw: command.raw } : {}),
        },
        {
          headers: {
            request_id: requestId,
            session_id: "active-control-session",
            request_client: command.requestClient,
          },
        },
      );
      expect(published.status).toBe("ok");
    }

    expect(publishedCount).toBe(deliveries.length);
    for (const command of deliveries) {
      expect(store.load(command.requestDeliveryId).unwrap()).toMatchObject({
        state: "prepared",
        requestDeliveryId: command.requestDeliveryId,
        requestId,
      });
    }
    for (const command of deliveries) {
      expect((await delivery.handleDelivery(command.requestDeliveryId)).disposition).toBe(
        "accepted",
      );
    }
    const output = await resultValue(
      blobs.startUpload({
        source: new TextEncoder().encode("active request output"),
        retention: { kind: "durable" },
      }),
    );
    expect(
      delivery
        .registerOutputHandle({
          requestDeliveryId: deliveries[0]!.requestDeliveryId,
          handle: output.handle,
          metadata: { mimeType: "text/plain" },
        })
        .unwrap().requestDeliveryId,
    ).toBe(deliveries[0]!.requestDeliveryId);
    await resultValue(output.completion);
    await close(store, blobs);
  });

  test("prepares before publication and recovers an ambiguous publication idempotently", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const delivery = coordinator({ store, blobStore: blobs, now: () => 100 });
    const requestDeliveryId = crypto.randomUUID();
    const preparedEnvelope = envelope({
      requestDeliveryId,
      requestId: "request-1",
    });
    let attempts = 0;
    const publisher: RequestDeliveryPublisher<CorePreparedRequestEnvelope> = {
      ...publicationClaimMethods(),
      async publish() {
        attempts += 1;
        return attempts === 1
          ? Result.err(new Error("connection outcome unknown"))
          : Result.ok({ streamId: "100-0" });
      },
      classifyFailure: () => ({ certainty: "ambiguous", code: "transport" }),
    };

    const first = (
      await delivery.prepareAndPublish(
        {
          requestDeliveryId,
          requestId: "request-1",
          envelope: preparedEnvelope,
          inputHandles: [],
        },
        publisher,
      )
    ).unwrap();
    expect(first.status).toBe("ambiguous");
    expect(store.load(requestDeliveryId).unwrap().state).toBe("prepared");

    const recovered = (await delivery.recoverPreparedPublications(publisher)).unwrap();
    expect(recovered.published).toBe(1);
    const durable = store.load(requestDeliveryId).unwrap();
    expect(durable.state).toBe("prepared");
    expect(durable.publication?.streamId).toBe("100-0");
    await close(store, blobs);
  });

  test("waits for publication claims that a killed process left behind", async () => {
    const recoverWithClaims = async (claimsExpireAtMs: number, acquireMs = 0) => {
      const store = createStore();
      const blobs = await memoryBlobStore();
      await using _handles = {
        async [Symbol.asyncDispose]() {
          await close(store, blobs);
        },
      };
      const delivery = coordinator({ store, blobStore: blobs, now: () => 100 });
      for (const requestId of ["request-1", "request-2"]) {
        const requestDeliveryId = crypto.randomUUID();
        prepareRequest(store, { requestDeliveryId, requestId });
      }
      const claims = publicationClaimMethods();
      const waits: number[] = [];
      let polls = 0;
      let elapsedMs = 0;
      const summary = (
        await delivery.recoverPreparedPublications(
          {
            ...claims,
            acquire: async (input) => {
              elapsedMs += acquireMs;
              return elapsedMs < claimsExpireAtMs
                ? Result.ok({ status: "contended" as const })
                : claims.acquire(input);
            },
            publish: async () => Result.ok({ streamId: "100-0" }),
            classifyFailure: () => ({ certainty: "ambiguous", code: "transport" }),
          },
          {
            claimWait: {
              timeoutMs: 2_000,
              now: () => elapsedMs,
              sleep: async (ms) => {
                elapsedMs += ms;
                polls += 1;
              },
              onWait: (count) => waits.push(count),
            },
          },
        )
      ).unwrap();
      return { summary, waits, polls, elapsedMs };
    };

    expect(await recoverWithClaims(0)).toMatchObject({
      summary: { published: 2, ambiguous: 0, failures: [] },
      waits: [],
      polls: 0,
    });
    expect(await recoverWithClaims(1_400)).toMatchObject({
      summary: { published: 2, ambiguous: 0, failures: [] },
      waits: [2],
      polls: 3,
    });
    const stuck = await recoverWithClaims(Number.POSITIVE_INFINITY);
    expect(stuck).toMatchObject({
      summary: { published: 0, ambiguous: 2 },
      polls: 4,
      elapsedMs: 2_000,
    });
    expect(stuck.summary.failures).toHaveLength(2);
    const slowAndStuck = await recoverWithClaims(Number.POSITIVE_INFINITY, 350);
    expect(slowAndStuck).toMatchObject({ summary: { published: 0, ambiguous: 2 }, polls: 2 });
    const expiredDuringFirstPass = await recoverWithClaims(1_900, 1_200);
    expect(expiredDuringFirstPass).toMatchObject({
      summary: { published: 2, ambiguous: 0, failures: [] },
      waits: [1],
    });
  });

  test("reconciles a publication receipt after delivery wins the accept or terminal race", async () => {
    for (const terminalBeforeReceipt of [false, true]) {
      const store = createStore();
      const blobs = await memoryBlobStore();
      const requestDeliveryId = crypto.randomUUID();
      const requestId = `request-publication-race-${terminalBeforeReceipt}`;
      const preparedEnvelope = envelope({ requestDeliveryId, requestId });
      const delivery = coordinator({ store, blobStore: blobs, now: () => 2 });
      let publications = 0;
      const confirmations: Array<{
        requestDeliveryId: string;
        streamId: string;
      }> = [];
      const streamId = `race:${terminalBeforeReceipt}`;
      const outcome = (
        await delivery.prepareAndPublish(
          {
            requestDeliveryId,
            requestId,
            envelope: preparedEnvelope,
            inputHandles: [],
          },
          {
            ...publicationClaimMethods(),
            publish: async () => {
              publications += 1;
              expect((await delivery.handleDelivery(requestDeliveryId)).disposition).toBe(
                "accepted",
              );
              delivery.observeTransportCommit(requestDeliveryId, streamId).unwrap();
              if (terminalBeforeReceipt) {
                (
                  await delivery.terminalize({
                    requestDeliveryId,
                    outcome: {
                      kind: "completed",
                      code: "finished-before-publish-receipt",
                    },
                  })
                ).unwrap();
              }
              return Result.ok({ streamId });
            },
            classifyFailure: () => ({
              certainty: "ambiguous",
              code: "unexpected",
            }),
            confirm: async ({ claim, streamId }) => {
              confirmations.push({
                requestDeliveryId: claim.requestDeliveryId,
                streamId,
              });
              return Result.ok("confirmed");
            },
          },
        )
      ).unwrap();

      expect(outcome).toMatchObject({
        status: "published",
        record: {
          state: terminalBeforeReceipt ? "terminal" : "accepted",
          requestDeliveryId,
          publication: { streamId },
        },
      });
      expect(publications).toBe(1);
      expect(confirmations).toEqual([{ requestDeliveryId, streamId }]);
      expect(await delivery.handleDelivery(requestDeliveryId)).toMatchObject({
        disposition: "commit",
        reason: terminalBeforeReceipt ? "already-terminal" : "already-accepted",
      });
      // Redis lost the recorded entry, and has the request under another one.
      const replaced = store
        .recordPublication({ requestDeliveryId, streamId: "2-0", recordedAt: 3 })
        .unwrap();
      expect(replaced.publication?.streamId).toBe("2-0");
      delivery.observeTransportCommit(requestDeliveryId, "3-0").unwrap();
      expect(store.load(requestDeliveryId).unwrap().publication?.streamId).toBe("3-0");
      await close(store, blobs);
    }
  });

  test("fails closed on confirmation mismatch and reconciles an absent marker under a fresh claim", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const requestDeliveryId = crypto.randomUUID();
    const requestId = "request-confirmation-mismatch";
    const delivery = coordinator({ store, blobStore: blobs, now: () => 2 });
    const confirmations = ["mismatch", "absent"] as const;
    let confirmationIndex = 0;
    let publications = 0;
    const publisher: RequestDeliveryPublisher<CorePreparedRequestEnvelope> = {
      ...publicationClaimMethods(),
      publish: async () => {
        publications += 1;
        return Result.ok({ streamId: "confirmation:1" });
      },
      classifyFailure: () => ({ certainty: "ambiguous", code: "unexpected" }),
      confirm: async () => Result.ok(confirmations[confirmationIndex++] ?? "fenced"),
    };

    const first = (
      await delivery.prepareAndPublish(
        {
          requestDeliveryId,
          requestId,
          envelope: envelope({ requestDeliveryId, requestId }),
          inputHandles: [],
        },
        publisher,
      )
    ).unwrap();
    expect(first).toMatchObject({
      status: "ambiguous",
      publicationError: { name: "RequestDeliveryPublicationFenceRejected" },
    });
    expect(publications).toBe(1);
    expect(store.load(requestDeliveryId).unwrap().publication?.streamId).toBe("confirmation:1");

    const reconciled = (
      await delivery.prepareAndPublish(
        {
          requestDeliveryId,
          requestId,
          envelope: envelope({ requestDeliveryId, requestId }),
          inputHandles: [],
        },
        publisher,
      )
    ).unwrap();
    expect(reconciled.status).toBe("already-published");
    expect(publications).toBe(1);
    await close(store, blobs);
  });

  test("retains live input ownership when the same delivery retries after acceptance", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const upload = await resultValue(
      blobs.startUpload({
        source: new TextEncoder().encode("accepted retry input"),
        retention: { kind: "durable" },
      }),
    );
    const reference = await resultValue(upload.completion);
    const requestDeliveryId = crypto.randomUUID();
    const requestId = "request-accepted-producer-retry";
    const preparedEnvelope = prepareRequest(store, {
      requestDeliveryId,
      requestId,
      handle: upload.handle,
      inputHandles: [upload.handle],
    });
    const delivery = coordinator({ store, blobStore: blobs, now: () => 2 });
    expect((await delivery.handleDelivery(requestDeliveryId)).disposition).toBe("accepted");
    let publications = 0;
    const retried = await delivery.prepareAndPublish(
      {
        requestDeliveryId,
        requestId,
        envelope: preparedEnvelope,
        inputHandles: [upload.handle],
      },
      {
        ...publicationClaimMethods(),
        publish: async () => {
          publications += 1;
          return Result.ok({ streamId: "must-not-publish" });
        },
        classifyFailure: () => ({ certainty: "ambiguous", code: "unexpected" }),
      },
    );
    expect(retried.status).toBe("error");
    expect(publications).toBe(0);
    const read = (await blobs.open(reference)).unwrap();
    expect(new TextDecoder().decode((await materializeBlobRead(read)).unwrap())).toBe(
      "accepted retry input",
    );
    expect(store.load(requestDeliveryId).unwrap()).toMatchObject({
      state: "accepted",
      inputReferences: [reference],
    });
    await close(store, blobs);
  });

  test("deletes durable input handles when the prepared-record write fails", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const upload = await resultValue(
      blobs.startUpload({
        source: new TextEncoder().encode("unowned after prepare failure"),
        retention: { kind: "durable" },
      }),
    );
    await resultValue(upload.completion);
    const delivery = coordinator({ store, blobStore: blobs, now: () => -1 });
    const requestDeliveryId = crypto.randomUUID();
    let publishCalls = 0;
    const publisher: RequestDeliveryPublisher<CorePreparedRequestEnvelope> = {
      ...publicationClaimMethods(),
      async publish() {
        publishCalls += 1;
        return Result.ok({ streamId: "unexpected" });
      },
      classifyFailure: () => ({ certainty: "ambiguous", code: "unused" }),
    };

    const prepared = await delivery.prepareAndPublish(
      {
        requestDeliveryId,
        requestId: "request-prepare-write-failure",
        envelope: envelope({
          requestDeliveryId,
          requestId: "request-prepare-write-failure",
          handle: upload.handle,
        }),
        inputHandles: [upload.handle],
      },
      publisher,
    );

    expect(prepared.status).toBe("error");
    expect(publishCalls).toBe(0);
    expect((await blobs.resolve(upload.handle, { timeoutMs: 1_000 })).status).toBe("error");
    await close(store, blobs);
  });

  test("resolves handles before validation and commits accepted redelivery before blob access", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const upload = await resultValue(
      blobs.startUpload({
        source: new TextEncoder().encode("durable input"),
        retention: { kind: "durable" },
      }),
    );
    const reference = await resultValue(upload.completion);
    const requestDeliveryId = crypto.randomUUID();
    const preparedEnvelope = envelope({
      requestDeliveryId,
      requestId: "request-2",
      handle: upload.handle,
    });
    store
      .prepare({
        requestDeliveryId,
        requestId: "request-2",
        envelope: preparedEnvelope,
        inputHandles: collectCoreRequestInputHandles(preparedEnvelope),
        createdAt: 1,
      })
      .unwrap();

    let resolveCalls = 0;
    let openCalls = 0;
    const countingBlobs: Pick<BlobStore, "resolve" | "open" | "delete"> = {
      resolve: async (handle, options) => {
        resolveCalls += 1;
        expect(options.timeoutMs).toBe(REQUEST_DELIVERY_RESOLVE_TIMEOUT_MS);
        return blobs.resolve(handle, options);
      },
      open: async (blob) => {
        openCalls += 1;
        return blobs.open(blob);
      },
      delete: (target) => blobs.delete(target),
    };
    const delivery = coordinator({
      store,
      blobStore: countingBlobs,
      now: () => 2,
    });
    const accepted = await delivery.handleDelivery(requestDeliveryId);
    expect(accepted.disposition).toBe("accepted");
    if (accepted.disposition === "accepted") {
      expect(accepted.record.inputReferences).toEqual([reference]);
      const file = accepted.record.work.data.messages[0]?.content;
      expect(file).toEqual([
        { type: "text", text: "inspect" },
        {
          type: "blob",
          blob: reference,
          mediaType: "text/plain",
          filename: "input.txt",
        },
      ]);
    }

    const redelivery = await delivery.handleDelivery(requestDeliveryId);
    expect(redelivery).toMatchObject({
      disposition: "commit",
      reason: "already-accepted",
    });
    expect(resolveCalls).toBe(1);
    expect(openCalls).toBe(1);
    await close(store, blobs);
  });

  test("accepts a request once when deliveries overlap", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const requestDeliveryId = crypto.randomUUID();
    store
      .prepare({
        requestDeliveryId,
        requestId: "request-overlap",
        envelope: envelope({ requestDeliveryId, requestId: "request-overlap" }),
        inputHandles: [],
        createdAt: 1,
      })
      .unwrap();
    const delivery = coordinator({ store, blobStore: blobs });

    const outcomes = await Promise.all([
      delivery.handleDelivery(requestDeliveryId),
      delivery.handleDelivery(requestDeliveryId),
    ]);

    expect(outcomes.map((outcome) => outcome.disposition).sort()).toEqual(["accepted", "commit"]);
    store.close();
    await blobs.close({ deadlineAtMs: Date.now() + 1_000 });
  });

  test("keeps an accepted request when an overlapping delivery cannot read its input", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const upload = await resultValue(
      blobs.startUpload({
        source: new TextEncoder().encode("durable input"),
        retention: { kind: "durable" },
      }),
    );
    await resultValue(upload.completion);
    const requestDeliveryId = crypto.randomUUID();
    const preparedEnvelope = envelope({
      requestDeliveryId,
      requestId: "request-overlap",
      handle: upload.handle,
    });
    store
      .prepare({
        requestDeliveryId,
        requestId: "request-overlap",
        envelope: preparedEnvelope,
        inputHandles: collectCoreRequestInputHandles(preparedEnvelope),
        createdAt: 1,
      })
      .unwrap();
    const failFirst = Promise.withResolvers<void>();
    let resolveCalls = 0;
    const delivery = coordinator({
      store,
      blobStore: {
        async resolve(handle, options) {
          resolveCalls += 1;
          if (resolveCalls > 1) return blobs.resolve(handle, options);
          await failFirst.promise;
          return Result.err(
            new BlobResolveTimeout({
              message: "controlled timeout",
            }),
          );
        },
        open: (blob) => blobs.open(blob),
        delete: (target) => blobs.delete(target),
      },
    });

    const first = delivery.handleDelivery(requestDeliveryId);
    expect((await delivery.handleDelivery(requestDeliveryId)).disposition).toBe("accepted");
    failFirst.resolve();

    expect(await first).toEqual({ disposition: "commit", reason: "already-accepted" });
    expect(store.state(requestDeliveryId).unwrap()).toEqual({ state: "accepted" });
    store.close();
    await blobs.close({ deadlineAtMs: Date.now() + 1_000 });
  });

  test("terminalizes instead of accepting when a resolved blob fails its verified read", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const upload = await resultValue(
      blobs.startUpload({
        source: new TextEncoder().encode("corrupt input"),
        retention: { kind: "durable" },
      }),
    );
    await resultValue(upload.completion);
    const requestDeliveryId = crypto.randomUUID();
    prepareRequest(store, {
      requestDeliveryId,
      requestId: "request-corrupt-input",
      handle: upload.handle,
      inputHandles: [upload.handle],
    });

    let openCalls = 0;
    const corruptBlobs: Pick<BlobStore, "resolve" | "open" | "delete"> = {
      resolve: (handle, options) => blobs.resolve(handle, options),
      async open(reference) {
        openCalls += 1;
        return Result.ok({
          ref: reference,
          stream: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("tampered input"));
              controller.close();
            },
          }),
          completion: Promise.resolve(
            Result.err(
              new BlobIntegrityFailure({
                message: "Controlled corrupt request blob",
              }),
            ),
          ),
        });
      },
      delete: (target) => blobs.delete(target),
    };
    const delivery = coordinator({
      store,
      blobStore: corruptBlobs,
      now: () => 2,
    });

    expect(await delivery.handleDelivery(requestDeliveryId)).toEqual({
      disposition: "commit",
      reason: "terminalized",
    });
    expect(openCalls).toBe(1);
    const terminal = store.load(requestDeliveryId).unwrap();
    expect(terminal.state).toBe("terminal");
    if (terminal.state === "terminal") {
      expect(terminal.outcome).toEqual({
        kind: "failed",
        code: "resolved-reference-unreadable",
      });
    }

    await close(store, blobs);
  });

  test("uses one 60 second resolve budget and terminalizes a timed-out delivery", async () => {
    const store = createStore();
    const requestDeliveryId = crypto.randomUUID();
    const handle = {
      version: 1,
      objectId: "b1_11111111111111111111111111111111",
    } as const;
    prepareRequest(store, {
      requestDeliveryId,
      requestId: "request-3",
      handle,
      inputHandles: [handle],
    });
    let observedTimeout = 0;
    const blobPort: Pick<BlobStore, "resolve" | "open" | "delete"> = {
      async resolve(_target, options) {
        observedTimeout = options.timeoutMs;
        return Result.err(
          new BlobResolveTimeout({
            message: "controlled timeout",
          }),
        );
      },
      async delete() {
        return Result.ok("deleted");
      },
      open: (reference) => {
        throw new Error(`Unexpected open for ${reference.objectId}`);
      },
    };
    const errors: Array<{ message: string; context: Record<string, unknown> }> = [];
    const delivery = coordinator({
      store,
      blobStore: blobPort,
      now: () => 2,
      logger: {
        debug: () => undefined,
        error: (message, context) => errors.push({ message, context }),
      },
    });
    const outcome = await delivery.handleDelivery(requestDeliveryId);
    expect(outcome).toEqual({ disposition: "commit", reason: "terminalized" });
    expect(observedTimeout).toBe(60_000);
    const terminal = store.load(requestDeliveryId).unwrap();
    expect(terminal.state).toBe("terminal");
    if (terminal.state === "terminal") {
      expect(terminal.outcome.kind).toBe("upload-timeout");
      expect(terminal.inputCleanupPending).toHaveLength(1);
    }
    expect((await delivery.maintain()).unwrap()).toMatchObject({ inputObjectsDeleted: 1 });
    expect(store.load(requestDeliveryId).unwrap()).toMatchObject({ inputCleanupPending: [] });
    expect(errors).toEqual([
      {
        message: "request canceled after input blob upload failed",
        context: {
          requestDeliveryId,
          requestId: "request-3",
          objectId: handle.objectId,
          outcome: "upload-timeout",
          errorClass: "BlobResolveTimeout",
          errorMessage: "controlled timeout",
        },
      },
    ]);
    store.close();
  });

  test("ends a request although its storage does not answer", async () => {
    const store = createStore();
    const requestDeliveryId = crypto.randomUUID();
    const handle = { version: 1, objectId: "b1_33333333333333333333333333333333" } as const;
    prepareRequest(store, {
      requestDeliveryId,
      requestId: "request-silent-storage",
      handle,
      inputHandles: [handle],
    });
    const delivery = coordinator({
      store,
      blobStore: {
        resolve: async () => Result.err(new BlobResolveTimeout({ message: "controlled timeout" })),
        delete: () => new Promise(() => {}),
        open: () => new Promise(() => {}),
      },
      now: () => 2,
    });
    expect(await delivery.handleDelivery(requestDeliveryId)).toMatchObject({
      reason: "terminalized",
    });
    store.close();
  });

  test("logs an error when upload failure cancels a request", async () => {
    const store = createStore();
    const requestDeliveryId = crypto.randomUUID();
    const handle = {
      version: 1,
      objectId: "b1_22222222222222222222222222222222",
    } as const;
    prepareRequest(store, {
      requestDeliveryId,
      requestId: "request-upload-failed",
      handle,
      inputHandles: [handle],
    });
    const errors: Array<{ message: string; context: Record<string, unknown> }> = [];
    const delivery = coordinator({
      store,
      blobStore: {
        resolve: async () =>
          Result.err(
            new BlobUploadFailed({
              reason: "expected_byte_length",
              message: "controlled upload failure",
            }),
          ),
        delete: async () => Result.ok("deleted"),
        open: (reference) => {
          throw new Error(`Unexpected open for ${reference.objectId}`);
        },
      },
      now: () => 2,
      logger: {
        debug: () => undefined,
        error: (message, context) => errors.push({ message, context }),
      },
    });

    expect(await delivery.handleDelivery(requestDeliveryId)).toEqual({
      disposition: "commit",
      reason: "terminalized",
    });
    const terminal = store.load(requestDeliveryId).unwrap();
    expect(terminal).toMatchObject({
      state: "terminal",
      outcome: { kind: "upload-failed", code: "BlobUploadFailed" },
    });
    expect(errors).toEqual([
      {
        message: "request canceled after input blob upload failed",
        context: {
          requestDeliveryId,
          requestId: "request-upload-failed",
          objectId: handle.objectId,
          outcome: "upload-failed",
          errorClass: "BlobUploadFailed",
          errorMessage: "controlled upload failure",
        },
      },
    ]);
    store.close();
  });

  test("keeps terminal tombstones until transport commit is observed", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const requestDeliveryId = crypto.randomUUID();
    prepareRequest(store, { requestDeliveryId, requestId: "request-4" });
    const delivery = coordinator({ store, blobStore: blobs, now: () => 2 });
    await delivery.handleDelivery(requestDeliveryId);
    (
      await delivery.terminalize({
        requestDeliveryId,
        outcome: { kind: "completed" },
        transportCommitRequired: true,
      })
    ).unwrap();

    const beforeCommit = (await delivery.maintain({ now: 10 })).unwrap();
    expect(beforeCommit.tombstonesDeleted).toBe(0);
    expect(store.load(requestDeliveryId).unwrap().state).toBe("terminal");

    delivery.observeTransportCommit(requestDeliveryId, "transport:request-4").unwrap();
    const afterCommit = (
      await delivery.maintain({ now: 10 + REQUEST_DELIVERY_RECEIPT_RETENTION_MS })
    ).unwrap();
    expect(afterCommit.tombstonesDeleted).toBe(1);
    expect(store.load(requestDeliveryId).match({ ok: () => false, err: () => true })).toBe(true);
    await close(store, blobs);
  });

  test("keeps an ended record and its receipt for the retention time after the store reopens", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "request-delivery-receipts-"));
    const dbPath = path.join(directory, "deliveries.db");
    const blobs = await memoryBlobStore();
    const store = createStore(dbPath);
    const requestDeliveryId = crypto.randomUUID();
    const requestId = "request-receipt";
    prepareRequest(store, { requestDeliveryId, requestId });
    expect(store.hasReceipt(requestDeliveryId).unwrap()).toBe(false);
    store.recordPublication({ requestDeliveryId, streamId: "1-0", recordedAt: 2 }).unwrap();
    expect(store.hasReceipt(requestDeliveryId).unwrap()).toBe(true);

    const delivery = coordinator({ store, blobStore: blobs, now: () => 3 });
    await delivery.handleDelivery(requestDeliveryId);
    (
      await delivery.terminalize({
        requestDeliveryId,
        outcome: { kind: "completed" },
        transportCommitRequired: false,
      })
    ).unwrap();
    const completed = (await delivery.maintain({ now: 10 })).unwrap();
    expect(completed).toMatchObject({ tombstonesDeleted: 0, receiptsDeleted: 0 });
    store.close();

    const reopened = createStore(dbPath);
    const restarted = coordinator({ store: reopened, blobStore: blobs });
    expect(reopened.hasReceipt(requestDeliveryId).unwrap()).toBe(true);
    const retained = (
      await restarted.maintain({ now: 2 + REQUEST_DELIVERY_RECEIPT_RETENTION_MS })
    ).unwrap();
    expect(retained).toMatchObject({ tombstonesDeleted: 0, receiptsDeleted: 0 });
    expect(reopened.hasReceipt(requestDeliveryId).unwrap()).toBe(true);
    expect(reopened.state(requestDeliveryId).unwrap().state).toBe("terminal");
    const kept = await restarted.maintain({
      now: 4 + REQUEST_DELIVERY_RECEIPT_RETENTION_MS,
      keepExpired: true,
    });
    expect(kept.unwrap()).toMatchObject({ tombstonesDeleted: 0, receiptsDeleted: 0 });
    expect(reopened.hasReceipt(requestDeliveryId).unwrap()).toBe(true);
    const expired = (
      await restarted.maintain({ now: 4 + REQUEST_DELIVERY_RECEIPT_RETENTION_MS })
    ).unwrap();
    expect(expired).toMatchObject({ tombstonesDeleted: 1, receiptsDeleted: 1 });
    expect(reopened.load(requestDeliveryId).isErr()).toBe(true);
    expect(reopened.hasReceipt(requestDeliveryId).unwrap()).toBe(false);
    await close(reopened, blobs);
    rmSync(directory, { recursive: true, force: true });
  });

  test("knows which request a message came too late for", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const prepare = (
      requestId: string,
      takesOver?: Parameters<typeof store.prepare>[0]["takesOver"],
    ): string => {
      const requestDeliveryId = crypto.randomUUID();
      store
        .prepare({
          requestDeliveryId,
          requestId,
          envelope: envelope({ requestDeliveryId, requestId }),
          inputHandles: [],
          inputMessageKeys: ["m1"],
          takesOver,
          createdAt: 1,
        })
        .unwrap();
      return requestDeliveryId;
    };
    const missed = prepare("ended");
    await coordinator({ store, blobStore: blobs }).handleDelivery(missed);
    expect(store.findInputMessage("m1").unwrap()).not.toHaveProperty("missedRequestId");

    prepare("asked-again", {
      requestDeliveryId: missed,
      outcome: { kind: "abandoned", code: "target-ended" },
    });
    expect(store.findInputMessage("m1").unwrap()).toMatchObject({
      requestId: "asked-again",
      missedRequestId: "ended",
    });
    await close(store, blobs);
  });

  test("knows which request answers a message for as long as it keeps the request", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const requestDeliveryId = crypto.randomUUID();
    const requestId = "batch";
    store
      .prepare({
        requestDeliveryId,
        requestId,
        envelope: envelope({ requestDeliveryId, requestId }),
        inputHandles: [],
        inputMessageKeys: ["m1", "m2"],
        createdAt: 1,
      })
      .unwrap();
    store.withdrawInputMessage({ messageKey: "m3", withdrawnAt: 1 }).unwrap();

    expect(store.findInputMessage("m2").unwrap()).toEqual({
      kind: "request",
      requestDeliveryId,
      requestId,
      hasEnded: false,
      isUnread: true,
    });
    expect(store.findInputMessage("m3").unwrap()).toEqual({ kind: "withdrawn" });
    expect(store.findInputMessage("m4").unwrap()).toBeNull();

    const delivery = coordinator({ store, blobStore: blobs, now: () => 3 });
    store.recordPublication({ requestDeliveryId, streamId: "1-0", recordedAt: 2 }).unwrap();
    await delivery.terminalize({
      requestDeliveryId,
      outcome: { kind: "completed" },
      transportCommitRequired: false,
    });
    expect(store.findInputMessage("m1").unwrap()).toMatchObject({ requestId, hasEnded: true });

    (await delivery.maintain({ now: 4 + REQUEST_DELIVERY_RECEIPT_RETENTION_MS })).unwrap();
    expect(store.findInputMessage("m1").unwrap()).toBeNull();
    expect(store.findInputMessage("m3").unwrap()).toBeNull();
    await close(store, blobs);
  });

  test.each([
    ["was answered", { kind: "completed", code: "active-input-applied" }, false],
    ["was in a run that failed", { kind: "failed" }, false],
    ["joined a run that failed", { kind: "failed", code: "coalesced-into-active-run" }, false],
    ["had a damaged record", { kind: "failed", code: "record-damaged" }, true],
    ["was cancelled before its run", { kind: "cancelled", code: "cancelled-while-queued" }, true],
    ["came too late for its run", { kind: "abandoned", code: "target-ended" }, true],
  ] as const)("knows whether a run has a message that %s", async (_, outcome, isUnread) => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const requestDeliveryId = crypto.randomUUID();
    store
      .prepare({
        requestDeliveryId,
        requestId: "request",
        envelope: envelope({ requestDeliveryId, requestId: "request" }),
        inputHandles: [],
        inputMessageKeys: ["m1"],
        createdAt: 1,
      })
      .unwrap();
    store.recordPublication({ requestDeliveryId, streamId: "1-0", recordedAt: 2 }).unwrap();
    const delivery = coordinator({ store, blobStore: blobs });
    await delivery.handleDelivery(requestDeliveryId, "1-0");
    expect(delivery.loadAccepted(requestDeliveryId).unwrap()).not.toBeNull();
    expect(store.findInputMessage("m1").unwrap()).toMatchObject({ isUnread: true });
    await delivery.terminalize({
      requestDeliveryId,
      outcome,
      transportCommitRequired: false,
    });

    expect(store.findInputMessage("m1").unwrap()).toMatchObject({ hasEnded: true, isUnread });
    await close(store, blobs);
  });

  test("prepares no request for messages that were all withdrawn", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const prepare = (requestId: string, inputMessageKeys: readonly string[]) => {
      const requestDeliveryId = crypto.randomUUID();
      return store.prepare({
        requestDeliveryId,
        requestId,
        envelope: envelope({ requestDeliveryId, requestId }),
        inputHandles: [],
        inputMessageKeys,
        createdAt: 2,
      });
    };
    store.withdrawInputMessage({ messageKey: "m1", withdrawnAt: 1 }).unwrap();

    expect(prepare("single", ["m1"]).isErr()).toBe(true);
    expect(store.hasUnfinishedRequest("single").unwrap()).toBe(false);
    prepare("batch", ["m1", "m2"]).unwrap();
    expect(store.hasUnfinishedRequest("batch").unwrap()).toBe(true);
    expect(store.findInputMessage("m1").unwrap()).toEqual({ kind: "withdrawn" });
    await close(store, blobs);
  });

  test("gives a message no second request while its first one is open", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const prepare = (requestId: string, inputMessageKeys: readonly string[]) => {
      const requestDeliveryId = crypto.randomUUID();
      return store
        .prepare({
          requestDeliveryId,
          requestId,
          envelope: envelope({ requestDeliveryId, requestId }),
          inputHandles: [],
          inputMessageKeys,
          createdAt: 2,
        })
        .map(() => requestDeliveryId);
    };
    const requestOf = (messageKey: string) => store.findInputMessage(messageKey).unwrap();
    const first = prepare("single", ["m1"]).unwrap();

    prepare("mention", ["m2", "m1"]).unwrap();
    expect(requestOf("m1")).toMatchObject({ requestId: "single" });
    expect(requestOf("m2")).toMatchObject({ requestId: "mention" });
    const refused = prepare("batch", ["m1", "m2"]);
    expect(refused.match({ ok: () => null, err: ({ _tag }) => _tag })).toBe(
      "RequestDeliveryConflict",
    );

    await coordinator({ store, blobStore: blobs }).terminalize({
      requestDeliveryId: first,
      outcome: { kind: "cancelled" },
      transportCommitRequired: false,
    });
    prepare("again", ["m1"]).unwrap();
    expect(requestOf("m1")).toMatchObject({ requestId: "again" });
    await close(store, blobs);
  });

  test("publishes nothing when an ended request is sent again after maintenance", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const delivery = coordinator({ store, blobStore: blobs });
    const requestDeliveryId = crypto.randomUUID();
    const requestId = "request-repeated";
    const first = envelope({ requestDeliveryId, requestId });
    let publications = 0;
    const publisher: RequestDeliveryPublisher<CorePreparedRequestEnvelope> = {
      ...publicationClaimMethods(),
      publish: async () => {
        publications += 1;
        return Result.ok({ streamId: `${publications}-0` });
      },
      classifyFailure: () => ({ certainty: "ambiguous", code: "transport" }),
    };
    const send = (sent: CorePreparedRequestEnvelope) =>
      delivery.prepareAndPublish(
        { requestDeliveryId, requestId, envelope: sent, inputHandles: [] },
        publisher,
      );
    (await send(first)).unwrap();
    await delivery.handleDelivery(requestDeliveryId, "1-0");
    (await delivery.terminalize({ requestDeliveryId, outcome: { kind: "completed" } })).unwrap();
    delivery.observeTransportCommit(requestDeliveryId, "1-0").unwrap();
    (await delivery.maintain()).unwrap();

    const recomposed = {
      ...first,
      data: { ...first.data, messages: [{ role: "user" as const, content: "composed again" }] },
    };
    for (const sent of [first, recomposed]) {
      expect((await send(sent)).unwrap()).toMatchObject({
        status: "already-published",
        record: {
          state: "terminal",
          outcome: { kind: "completed" },
          publication: { streamId: "1-0" },
        },
      });
    }
    expect(publications).toBe(1);
    await close(store, blobs);
  });

  test("deletes the blobs that only a repeated request has", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const delivery = coordinator({ store, blobStore: blobs });
    const requestDeliveryId = crypto.randomUUID();
    const requestId = "request-repeated-with-blobs";
    const publisher: RequestDeliveryPublisher<CorePreparedRequestEnvelope> = {
      ...publicationClaimMethods(),
      publish: async () => Result.ok({ streamId: "1-0" }),
      classifyFailure: () => ({ certainty: "ambiguous", code: "transport" }),
    };
    const send = async () => {
      const upload = await resultValue(
        blobs.startUpload({
          source: new TextEncoder().encode("attachment"),
          retention: { kind: "durable" },
        }),
      );
      const outcome = await delivery.prepareAndPublish(
        {
          requestDeliveryId,
          requestId,
          envelope: envelope({ requestDeliveryId, requestId, handle: upload.handle }),
          inputHandles: [upload.handle],
        },
        publisher,
      );
      const resolved = await blobs.resolve(upload.handle, { timeoutMs: 1_000 });
      return { status: outcome.unwrap().status, kept: resolved.isOk() };
    };
    expect(await send()).toEqual({ status: "published", kept: true });
    expect(await send()).toEqual({ status: "already-published", kept: false });
    expect((await delivery.handleDelivery(requestDeliveryId, "1-0")).disposition).toBe("accepted");
    expect(await send()).toEqual({ status: "already-published", kept: false });
    await close(store, blobs);
  });

  test("lets a request that was never published be sent again after maintenance", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const delivery = coordinator({ store, blobStore: blobs });
    const requestDeliveryId = crypto.randomUUID();
    prepareRequest(store, { requestDeliveryId, requestId: "request-not-published" });
    (
      await delivery.terminalize({
        requestDeliveryId,
        outcome: { kind: "publication-failed", code: "contract" },
        transportCommitRequired: false,
      })
    ).unwrap();
    expect((await delivery.maintain()).unwrap().tombstonesDeleted).toBe(1);
    await close(store, blobs);
  });

  test("leaves a request alone that the runner is taking in when Redis loses its entry", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const admitting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let intakes = 0;
    const delivery = coordinator({
      store,
      blobStore: {
        resolve: async (...args) => {
          intakes += 1;
          if (intakes === 2) throw new Error("injected intake failure");
          admitting.resolve();
          await release.promise;
          return blobs.resolve(...args);
        },
        open: (...args) => blobs.open(...args),
        delete: (...args) => blobs.delete(...args),
      },
    });
    const requestDeliveryId = crypto.randomUUID();
    const requestId = "request-in-intake";
    const { handle, completion } = await resultValue(
      blobs.startUpload({
        source: new TextEncoder().encode("attachment"),
        retention: { kind: "durable" },
      }),
    );
    await resultValue(completion);
    const published: string[] = [];
    let lost = false;
    const publisher: RequestDeliveryPublisher<CorePreparedRequestEnvelope> = {
      ...publicationClaimMethods(),
      publish: async () => {
        published.push(requestDeliveryId);
        return Result.ok({ streamId: `${published.length}-0` });
      },
      confirm: async ({ streamId }) =>
        Result.ok(lost && streamId === "1-0" ? "entry-missing" : "confirmed"),
      classifyFailure: () => ({ certainty: "ambiguous", code: "transport" }),
    };
    (
      await delivery.prepareAndPublish(
        {
          requestDeliveryId,
          requestId,
          envelope: envelope({ requestDeliveryId, requestId, handle }),
          inputHandles: [handle],
        },
        publisher,
      )
    ).unwrap();
    const handled = delivery.handleDelivery(requestDeliveryId, "1-0");
    await admitting.promise;
    await delivery.handleDelivery(requestDeliveryId, "1-0").catch(() => undefined);
    lost = true;

    (await delivery.recoverPreparedPublications(publisher)).unwrap();
    release.resolve();

    expect((await handled).disposition).toBe("accepted");
    expect(published).toHaveLength(1);
    expect(store.load(requestDeliveryId).unwrap()).toMatchObject({
      state: "accepted",
      publication: { streamId: "1-0" },
    });
    await close(store, blobs);
  });

  test("publishes a request again when Redis lost its entry before the runner took it", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const delivery = coordinator({ store, blobStore: blobs });
    const lost = crypto.randomUUID();
    const taken = crypto.randomUUID();
    const stream = new Set<string>();
    const published: string[] = [];
    const publisher: RequestDeliveryPublisher<CorePreparedRequestEnvelope> = {
      ...publicationClaimMethods(),
      publish: async ({ requestDeliveryId }) => {
        published.push(requestDeliveryId);
        const streamId = `${published.length}-0`;
        stream.add(streamId);
        return Result.ok({ streamId });
      },
      confirm: async ({ streamId }) =>
        Result.ok(stream.has(streamId) ? ("confirmed" as const) : ("entry-missing" as const)),
      classifyFailure: () => ({ certainty: "ambiguous", code: "transport" }),
    };
    for (const requestDeliveryId of [lost, taken]) {
      const requestId = `request-${requestDeliveryId}`;
      const sent = envelope({ requestDeliveryId, requestId });
      (
        await delivery.prepareAndPublish(
          { requestDeliveryId, requestId, envelope: sent, inputHandles: [] },
          publisher,
        )
      ).unwrap();
    }
    stream.clear();
    const confirm = publisher.confirm;
    const summary = (
      await delivery.recoverPreparedPublications({
        ...publisher,
        async confirm(input) {
          // The runner takes this entry after recovery read the record as prepared.
          if (input.streamId === "2-0") await delivery.handleDelivery(taken, "2-0");
          return confirm(input);
        },
      })
    ).unwrap();

    expect(summary).toMatchObject({ published: 1, alreadyPublished: 1, failures: [] });
    expect(published).toEqual([lost, taken, lost]);
    expect(store.load(lost).unwrap()).toMatchObject({
      state: "prepared",
      publication: { streamId: "3-0" },
    });
    expect((await delivery.handleDelivery(lost, "3-0")).disposition).toBe("accepted");
    expect(store.load(taken).unwrap()).toMatchObject({
      state: "accepted",
      publication: { streamId: "2-0" },
    });
    await close(store, blobs);
  });

  test("ends a request that is sent again after an older Core deleted its record", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const delivery = coordinator({ store, blobStore: blobs });
    const requestDeliveryId = crypto.randomUUID();
    const requestId = "request-sent-again";
    const request = {
      requestDeliveryId,
      requestId,
      envelope: envelope({ requestDeliveryId, requestId }),
      inputHandles: [],
    };
    const publisher: RequestDeliveryPublisher<CorePreparedRequestEnvelope> = {
      ...publicationClaimMethods(),
      publish: async () => Result.ok({ streamId: "1-0" }),
      classifyFailure: () => ({ certainty: "ambiguous", code: "transport" }),
    };
    (await delivery.prepareAndPublish(request, publisher)).unwrap();
    await delivery.handleDelivery(requestDeliveryId);
    (
      await delivery.terminalize({
        requestDeliveryId,
        outcome: { kind: "completed" },
        transportCommitRequired: false,
      })
    ).unwrap();
    const deleteRecord = () =>
      expect(
        store.deleteEligibleTombstones({ endedBefore: Number.MAX_SAFE_INTEGER }).unwrap(),
      ).toBe(1);
    deleteRecord();

    const again = (await delivery.prepareAndPublish(request, publisher)).unwrap();
    expect(again.status).toBe("already-published");
    expect(again.record.publication?.streamId).toBe("1-0");
    expect(store.state(requestDeliveryId).unwrap().state).toBe("terminal");
    deleteRecord();
    const maintainDuring: RequestDeliveryPublisher<CorePreparedRequestEnvelope> = {
      ...publisher,
      acquire: async (input) => {
        expect((await delivery.maintain()).unwrap().tombstonesDeleted).toBe(0);
        return publisher.acquire(input);
      },
      publish: async (input) => {
        expect((await delivery.maintain()).unwrap().tombstonesDeleted).toBe(0);
        return publisher.publish(input);
      },
    };
    // The first call publishes, and the second finds the publication.
    for (let call = 0; call < 2; call += 1) {
      expect((await delivery.prepareAndPublish(request, maintainDuring)).unwrap()).toMatchObject({
        status: "already-published",
        record: { state: "terminal", publication: { streamId: "1-0" } },
      });
    }
    deleteRecord();
    const [, overlapping] = await Promise.all([
      delivery.prepareAndPublish(request, publisher).then(() => delivery.maintain()),
      delivery.prepareAndPublish(request, publisher),
    ]);
    expect(overlapping.unwrap().status).toBe("already-published");
    deleteRecord();
    // The second entry can arrive after that.
    expect(await delivery.handleDelivery(requestDeliveryId)).toEqual({
      disposition: "commit",
      reason: "already-terminal",
    });
    store.close();
    await blobs.close({ deadlineAtMs: Date.now() + 1_000 });
  });

  test("prepares a request and ends the delivery that it takes over in one step", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const settled: string[] = [];
    const delivery = coordinator({
      store,
      blobStore: blobs,
      activity: { requestStarted: () => undefined, requestSettled: (id) => settled.push(id) },
    });
    const missed = { requestDeliveryId: crypto.randomUUID(), requestId: "ended-request" };
    prepareRequest(store, missed);
    await delivery.handleDelivery(missed.requestDeliveryId);
    const takesOver = {
      requestDeliveryId: missed.requestDeliveryId,
      outcome: { kind: "abandoned", code: "target-ended" },
    } as const;
    const stateWhilePublishing: string[] = [];
    const publisher: RequestDeliveryPublisher<CorePreparedRequestEnvelope> = {
      ...publicationClaimMethods(),
      publish: async () => {
        stateWhilePublishing.push(store.state(missed.requestDeliveryId).unwrap().state);
        return Result.err(new Error("connection lost"));
      },
      classifyFailure: () => ({ certainty: "ambiguous", code: "transport" }),
    };
    const request = (requestId: string) => {
      const requestDeliveryId = crypto.randomUUID();
      return {
        requestDeliveryId,
        requestId,
        envelope: envelope({ requestDeliveryId, requestId }),
        inputHandles: [],
        takesOver,
      };
    };

    const first = request("new-request");
    (await delivery.prepareAndPublish(first, publisher)).unwrap();
    expect(stateWhilePublishing).toEqual(["terminal"]);
    expect(store.state(missed.requestDeliveryId).unwrap()).toEqual({
      state: "terminal",
      outcome: { kind: "abandoned", code: "target-ended" },
    });
    expect(store.state(first.requestDeliveryId).unwrap()).toEqual({ state: "prepared" });
    expect(settled).toEqual([missed.requestDeliveryId]);

    const second = request("second-request");
    expect((await delivery.prepareAndPublish(second, publisher)).isErr()).toBe(true);
    expect(
      store.load(second.requestDeliveryId).match({ ok: () => "found", err: (e) => e._tag }),
    ).toBe("RequestDeliveryNotFound");
    await close(store, blobs);
  });

  test("records a receipt when a request is accepted before its publication is recorded", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const requestDeliveryId = crypto.randomUUID();
    prepareRequest(store, { requestDeliveryId, requestId: "request-accepted-first" });
    await coordinator({ store, blobStore: blobs, now: () => 2 }).handleDelivery(requestDeliveryId);
    expect(store.hasReceipt(requestDeliveryId).unwrap()).toBe(true);
    await close(store, blobs);
  });

  test("accepts a lagging fanout commit after terminal tombstone cleanup", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const requestDeliveryId = crypto.randomUUID();
    const requestId = "request-lagging-fanout";
    const streamId = "100-0";
    const preparedEnvelope = prepareRequest(store, { requestDeliveryId, requestId });
    const delivery = coordinator({ store, blobStore: blobs, now: () => 2 });
    await delivery.handleDelivery(requestDeliveryId);
    (
      await delivery.terminalize({
        requestDeliveryId,
        outcome: { kind: "cancelled" },
        transportCommitRequired: true,
      })
    ).unwrap();
    delivery.observeTransportCommit(requestDeliveryId, streamId).unwrap();
    const maintained = await delivery.maintain({
      now: 10 + REQUEST_DELIVERY_RECEIPT_RETENTION_MS,
    });
    expect(maintained.unwrap().tombstonesDeleted).toBe(1);

    const observer = createRequestDeliveryPostCommitObserver({
      observeTransportCommit: (deliveryId, observedStreamId) =>
        delivery.observeTransportCommit(deliveryId, observedStreamId),
    });
    const observed = await observer.observe(
      {
        topic: "cmd.request",
        id: streamId,
        type: lilacEventTypes.CmdRequestMessage,
        ts: 10,
        key: requestId,
        headers: preparedEnvelope.headers,
        data: preparedEnvelope.data,
      },
      {
        cursor: streamId,
        mode: "fanout",
        evidence: {
          source: {
            transport: "redis-streams",
            streamKey: "cmd.request",
            topic: "cmd.request",
            messageId: streamId,
          },
          wire: { kind: "bounded-complete", fields: [] },
        },
        deliveryId: "0".repeat(64),
        attempt: 1,
        leaseDeadline: 1_000,
        signal: new AbortController().signal,
      },
    );

    expect(observed.unwrap()).toBeUndefined();
    await close(store, blobs);
  });

  test("exhausts recovery pages without a published prefix starving later work", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const delivery = coordinator({ store, blobStore: blobs, now: () => 2 });
    const preparedIds = Array.from({ length: 105 }, () => crypto.randomUUID()).toSorted();
    for (const [index, requestDeliveryId] of preparedIds.entries()) {
      prepareRequest(store, { requestDeliveryId, requestId: `prepared-${index}` });
    }
    for (const requestDeliveryId of preparedIds.slice(0, 12)) {
      store
        .recordPublication({
          requestDeliveryId,
          streamId: `published:${requestDeliveryId}`,
          recordedAt: 1,
        })
        .unwrap();
    }
    const published: string[] = [];
    const preparedSummary = (
      await delivery.recoverPreparedPublications(
        {
          ...publicationClaimMethods(),
          publish: async ({ requestDeliveryId }) => {
            published.push(requestDeliveryId);
            return Result.ok({ streamId: `recovered:${requestDeliveryId}` });
          },
          classifyFailure: () => ({
            certainty: "ambiguous",
            code: "unexpected",
          }),
        },
        { limit: 10 },
      )
    ).unwrap();
    expect(preparedSummary).toMatchObject({
      published: 93,
      alreadyPublished: 12,
    });
    expect(published).toHaveLength(93);

    const acceptedIds = Array.from({ length: 105 }, () => crypto.randomUUID()).toSorted();
    for (const [index, requestDeliveryId] of acceptedIds.entries()) {
      prepareRequest(store, { requestDeliveryId, requestId: `accepted-${index}` });
      await delivery.handleDelivery(requestDeliveryId);
    }
    const resumed: string[] = [];
    const acceptedSummary = (
      await delivery.recoverAccepted(
        async (record) => {
          resumed.push(record.requestDeliveryId);
          return Result.ok(undefined);
        },
        { limit: 10 },
      )
    ).unwrap();
    expect(acceptedSummary.resumed).toBe(105);
    expect(resumed.toSorted()).toEqual(acceptedIds);
    await close(store, blobs);
  });

  test("reports an undecodable accepted record and still recovers the rest", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "request-delivery-bad-record-"));
    const dbPath = path.join(directory, "deliveries.db");
    const store = createStore(dbPath);
    const blobs = await memoryBlobStore();
    const delivery = coordinator({ store, blobStore: blobs, now: () => 2 });
    const ids = Array.from({ length: 5 }, () => crypto.randomUUID()).toSorted();
    for (const [index, requestDeliveryId] of ids.entries()) {
      prepareRequest(store, { requestDeliveryId, requestId: `accepted-${index}` });
      await delivery.handleDelivery(requestDeliveryId);
    }
    const corrupt = new Database(dbPath);
    corrupt.run(
      "UPDATE request_delivery_records SET accepted_work_json = '{' WHERE request_delivery_id = ?",
      [ids[1]!],
    );
    corrupt.close();
    const resumed: string[] = [];
    try {
      const summary = (
        await delivery.recoverAccepted(
          async (record) => {
            resumed.push(record.requestDeliveryId);
            return Result.ok(undefined);
          },
          { limit: 2 },
        )
      ).unwrap();
      expect(summary.resumed).toBe(4);
      expect(summary.failures.map(({ requestDeliveryId }) => requestDeliveryId)).toEqual([ids[1]!]);
      expect(resumed).toEqual(ids.filter((id) => id !== ids[1]));
      const inspect = new Database(dbPath, { readonly: true });
      const row = inspect
        .query<{ state: string }, [string]>(
          "SELECT state FROM request_delivery_records WHERE request_delivery_id = ?",
        )
        .get(ids[1]!);
      inspect.close();
      expect(row?.state).toBe("accepted");
    } finally {
      await close(store, blobs);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("lists the unfinished requests that do not decode, and ends them", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "request-delivery-damaged-"));
    const dbPath = path.join(directory, "deliveries.db");
    const store = createStore(dbPath);
    const blobs = await memoryBlobStore();
    const delivery = coordinator({ store, blobStore: blobs, now: () => 2 });
    const [whole, prepared, accepted] = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
    ];
    const database = new Database(dbPath);
    try {
      for (const requestDeliveryId of [whole, prepared, accepted])
        prepareRequest(store, { requestDeliveryId, requestId: `request ${requestDeliveryId}` });
      await delivery.handleDelivery(accepted);
      const damage = (column: string, value: string, id: string) =>
        database.run(
          `UPDATE request_delivery_records SET ${column} = ? WHERE request_delivery_id = ?`,
          [value, id],
        );
      damage("envelope_json", "{", prepared);
      damage("input_handles_json", "{", prepared);
      damage("input_references_json", "{", accepted);

      const damaged = store.listDamaged().unwrap();
      expect(
        damaged.map((request) => ({
          requestDeliveryId: request.requestDeliveryId,
          requestId: request.requestId,
          route: readDamagedCoreRequest(request)?.headers.session_id,
        })),
      ).toEqual([
        { requestDeliveryId: prepared, requestId: `request ${prepared}`, route: undefined },
        { requestDeliveryId: accepted, requestId: `request ${accepted}`, route: "session-1" },
      ]);

      const outcome = { kind: "failed", code: "intake-failed" } as const;
      for (const { requestDeliveryId } of damaged) {
        (await delivery.terminalize({ requestDeliveryId, outcome })).unwrap();
        expect(store.state(requestDeliveryId).unwrap()).toEqual({ state: "terminal", outcome });
      }
      expect(store.listDamaged().unwrap()).toEqual([]);
    } finally {
      database.close();
      await close(store, blobs);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("tells the state of a request without reading the request", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "request-delivery-state-"));
    const dbPath = path.join(directory, "deliveries.db");
    const store = createStore(dbPath);
    const blobs = await memoryBlobStore();
    const delivery = coordinator({ store, blobStore: blobs, now: () => 2 });
    const requestDeliveryId = crypto.randomUUID();
    const requestId = "state";
    const database = new Database(dbPath);
    try {
      const missing = store.state(requestDeliveryId);
      expect(missing.match({ ok: () => null, err: (error) => error._tag })).toBe(
        "RequestDeliveryNotFound",
      );
      prepareRequest(store, { requestDeliveryId, requestId });
      expect(store.state(requestDeliveryId).unwrap()).toEqual({ state: "prepared" });
      expect(store.listUnfinishedRequestIds().unwrap()).toEqual([requestId]);
      await delivery.handleDelivery(requestDeliveryId);
      database.run("UPDATE request_delivery_records SET accepted_work_json = '{'");
      expect(store.state(requestDeliveryId).unwrap()).toEqual({ state: "accepted" });
      expect(store.listUnfinishedRequestIds().unwrap()).toEqual([requestId]);
      const outcome = { kind: "failed", code: "model" } as const;
      store
        .terminalize({
          requestDeliveryId,
          outcome,
          terminalAt: 3,
          transportCommitRequired: false,
        })
        .unwrap();
      expect(store.state(requestDeliveryId).unwrap()).toEqual({ state: "terminal", outcome });
      expect(store.listUnfinishedRequestIds().unwrap()).toEqual([]);
    } finally {
      database.close();
      await close(store, blobs);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("skips and logs undecodable prepared and cleanup records", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "request-delivery-bad-start-"));
    const dbPath = path.join(directory, "deliveries.db");
    const store = createStore(dbPath);
    const blobs = await memoryBlobStore();
    const errors: unknown[] = [];
    const delivery = coordinator({
      store,
      blobStore: blobs,
      now: () => 2,
      logger: {
        debug: () => {},
        error: (_message, { requestDeliveryId }) => errors.push(requestDeliveryId),
      },
    });
    const prepare = async (requestId: string, withInput: boolean) => {
      const requestDeliveryId = crypto.randomUUID();
      const upload = withInput
        ? await resultValue(
            blobs.startUpload({
              source: new TextEncoder().encode(requestId),
              retention: { kind: "durable" },
            }),
          )
        : undefined;
      prepareRequest(store, {
        requestDeliveryId,
        requestId,
        handle: upload?.handle,
        inputHandles: upload ? [upload.handle] : [],
      });
      return requestDeliveryId;
    };
    const prepared: string[] = [];
    for (let index = 0; index < 5; index += 1)
      prepared.push(await prepare(`prepared-${index}`, false));
    const ended = [await prepare("ended-0", true), await prepare("ended-1", true)];
    for (const requestDeliveryId of ended) {
      await delivery.handleDelivery(requestDeliveryId);
      store
        .terminalize({
          requestDeliveryId,
          outcome: { kind: "completed" },
          terminalAt: 1,
          transportCommitRequired: false,
        })
        .unwrap();
    }
    const corrupt = new Database(dbPath);
    corrupt.run(
      "UPDATE request_delivery_records SET envelope_json = '{' WHERE request_delivery_id = ?",
      [prepared[1]!],
    );
    corrupt.run(
      "UPDATE request_delivery_records SET input_cleanup_json = '{' WHERE request_delivery_id = ?",
      [ended[0]!],
    );
    corrupt.close();
    try {
      const published: string[] = [];
      const summary = (
        await delivery.recoverPreparedPublications(
          {
            ...publicationClaimMethods(),
            publish: async ({ requestDeliveryId }) => {
              published.push(requestDeliveryId);
              return Result.ok({ streamId: requestDeliveryId });
            },
            classifyFailure: () => ({ certainty: "ambiguous", code: "unexpected" }),
          },
          { limit: 2 },
        )
      ).unwrap();
      expect(published).toEqual(prepared.filter((id) => id !== prepared[1]));
      expect(summary.failures).toEqual([]);
      expect(errors).toEqual([prepared[1]]);

      const maintained = (await delivery.maintain({ now: 10 })).unwrap();
      expect(maintained).toMatchObject({ inputObjectsDeleted: 1, failures: [] });
      expect(errors).toEqual([prepared[1], ended[0]]);
    } finally {
      await close(store, blobs);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("atomically replaces an accepted alias identity for work, outputs, and recovery", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const requestDeliveryId = crypto.randomUUID();
    const originalRequestId = "request-model-control";
    const aliasRequestId = "request-model-control:projected-run";
    prepareRequest(store, { requestDeliveryId, requestId: originalRequestId });
    const delivery = coordinator({ store, blobStore: blobs, now: () => 2 });
    const accepted = await delivery.handleDelivery(requestDeliveryId);
    if (accepted.disposition !== "accepted") throw new Error("expected accepted work");
    const outputUpload = await resultValue(
      blobs.startUpload({
        source: new TextEncoder().encode("alias output"),
        retention: { kind: "durable" },
      }),
    );
    delivery
      .registerOutputHandle({
        requestDeliveryId,
        handle: outputUpload.handle,
        metadata: { mimeType: "text/plain" },
      })
      .unwrap();

    const replacedWork: CoreAcceptedRequestWork = {
      ...accepted.record.work,
      requestId: aliasRequestId,
      headers: {
        ...accepted.record.work.headers,
        request_id: aliasRequestId,
      },
      data: { ...accepted.record.work.data, queue: "prompt" },
    };
    const replaced = delivery
      .replaceAcceptedWork({
        requestDeliveryId,
        requestId: aliasRequestId,
        work: replacedWork,
      })
      .unwrap();
    expect(replaced).toMatchObject({
      requestId: aliasRequestId,
      work: replacedWork,
    });
    expect(
      delivery
        .registerOutputHandle({
          requestDeliveryId,
          handle: outputUpload.handle,
          metadata: { mimeType: "text/plain" },
        })
        .unwrap().requestId,
    ).toBe(aliasRequestId);
    expect(store.listOutputsForRequest(originalRequestId).unwrap()).toEqual([]);
    expect(store.listOutputsForRequest(aliasRequestId).unwrap()).toMatchObject([
      {
        requestId: aliasRequestId,
        target: { kind: "handle", blob: outputUpload.handle },
        metadata: { mimeType: "text/plain" },
      },
    ]);
    const resumed: string[] = [];
    (
      await delivery.recoverAccepted(async (record) => {
        expect(record.work.requestId).toBe(record.requestId);
        resumed.push(record.requestId);
        return Result.ok(undefined);
      })
    ).unwrap();
    expect(resumed).toEqual([aliasRequestId]);
    await resultValue(outputUpload.completion);
    await close(store, blobs);
  });

  test("keeps output durable through the final Redis replay deadline", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const requestDeliveryId = crypto.randomUUID();
    prepareRequest(store, { requestDeliveryId, requestId: "request-5" });
    const delivery = coordinator({ store, blobStore: blobs, now: () => 2 });
    await delivery.handleDelivery(requestDeliveryId);

    const outputUpload = await resultValue(
      blobs.startUpload({
        source: new TextEncoder().encode("generated output"),
        retention: { kind: "durable" },
      }),
    );
    delivery
      .registerOutputHandle({
        requestDeliveryId,
        handle: outputUpload.handle,
        metadata: { mimeType: "text/plain", filename: "output.txt" },
      })
      .unwrap();
    const outputReference = await resultValue(outputUpload.completion);
    delivery.observeTransportCommit(requestDeliveryId, "transport:request-5").unwrap();
    (
      await delivery.terminalize({
        requestDeliveryId,
        outcome: { kind: "completed" },
        finalReplayDeadline: 1_000,
      })
    ).unwrap();

    const early = (await delivery.maintain({ now: 999 })).unwrap();
    expect(early.outputObjectsDeleted).toBe(0);
    const earlyRead = (await blobs.open(outputReference)).unwrap();
    expect(new TextDecoder().decode((await materializeBlobRead(earlyRead)).unwrap())).toBe(
      "generated output",
    );

    const due = (await delivery.maintain({ now: 1_000 })).unwrap();
    expect(due.outputObjectsDeleted).toBe(1);
    expect(
      (await blobs.open(outputReference)).match({
        ok: () => false,
        err: () => true,
      }),
    ).toBe(true);
    await close(store, blobs);
  });

  test("uses a terminal journal head as execution authority without resuming the agent", async () => {
    const store = createStore();
    const blobs = await memoryBlobStore();
    const requestDeliveryId = crypto.randomUUID();
    const requestId = "request-terminal-journal-recovery";
    prepareRequest(store, { requestDeliveryId, requestId });
    const delivery = coordinator({ store, blobStore: blobs, now: () => 2 });
    await delivery.handleDelivery(requestDeliveryId);
    let resumes = 0;

    const recovered = (
      await delivery.recoverAccepted(
        async () => {
          resumes += 1;
          return Result.ok(undefined);
        },
        {
          terminalRecovery: (record) =>
            record.requestDeliveryId === requestDeliveryId
              ? {
                  outcome: { kind: "completed", code: "journal-terminal" },
                  finalReplayDeadline: 5_000,
                }
              : undefined,
        },
      )
    ).unwrap();

    expect(recovered).toMatchObject({
      resumed: 0,
      terminalized: 1,
      failures: [],
    });
    expect(resumes).toBe(0);
    expect(store.load(requestDeliveryId).unwrap()).toMatchObject({
      state: "terminal",
      outcome: { kind: "completed", code: "journal-terminal" },
      finalReplayDeadline: 5_000,
    });
    await close(store, blobs);
  });
});
