import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, jest, test } from "bun:test";

import {
  BlobAdapterFailure,
  BlobIntegrityFailure,
  createLocalBlobStore,
  materializeBlobRead,
} from "../src";
import {
  reservationDecisionKey,
  reservationFenceKey,
  reservationKey,
  reservationTransitionKey,
  temporaryKey,
} from "../src/backend";
import { S3BlobBackend } from "../src/s3-backend";
import { SupervisedBlobStore } from "../src/store";
import { FakeS3Client } from "./helpers/fake-s3-client";
import { failure } from "./helpers/results";

function backend(client: FakeS3Client): S3BlobBackend {
  return new S3BlobBackend({
    bucket: "private-test-bucket",
    prefix: "/tenant/blobs/",
    accessKeyId: "test-key",
    secretAccessKey: "test-secret",
    forcePathStyle: true,
    client: client as unknown as Bun.S3Client,
    fetch: client.fetch,
  });
}

async function copyLocalLayoutToFakeS3(
  root: string,
  client: FakeS3Client,
  relative = "",
): Promise<void> {
  const entries = await readdir(path.join(root, relative), {
    withFileTypes: true,
  });
  for (const entry of entries) {
    const child = path.join(relative, entry.name);
    if (entry.isDirectory()) {
      await copyLocalLayoutToFakeS3(root, client, child);
    } else if (entry.isFile()) {
      client.values.set(
        `tenant/blobs/${child.split(path.sep).join("/")}`,
        new Uint8Array(await readFile(path.join(root, child))),
      );
    }
  }
}

test("S3 backend uses private prefixed keys, paginates, and verifies bytes without ETag", async () => {
  const client = new FakeS3Client();
  const adapter = backend(client);
  (await adapter.initialize({ createIfMissing: true })).unwrap();
  const store = new SupervisedBlobStore(adapter);
  const bytes = new TextEncoder().encode("s3 bytes");
  const started = (
    await store.startUpload({ source: bytes, retention: { kind: "durable" } })
  ).unwrap();
  const ref = (await started.completion).unwrap();

  expect([...client.values.keys()].every((key) => key.startsWith("tenant/blobs/"))).toBe(true);
  expect(client.writes.every(({ acl }) => acl === "private")).toBe(true);
  expect((await materializeBlobRead((await store.open(ref)).unwrap())).unwrap()).toEqual(bytes);

  for (let index = 0; index < 3; index += 1) {
    await adapter.createReservation(`b1_${index.toString(16).padStart(32, "0")}`, "{}\n", 1);
  }
  const page = (await adapter.listExpiredReservationIds(1, 2)).unwrap();
  expect(page.ids).toHaveLength(2);
  expect(page.remaining).toBe(true);

  const contentKey = [...client.values.keys()].find(
    (key) => key.endsWith(ref.objectId) && !key.endsWith(".json"),
  );
  expect(contentKey).toBeDefined();
  if (contentKey !== undefined) client.values.set(contentKey, new TextEncoder().encode("tampered"));
  expect(failure(await materializeBlobRead((await store.open(ref)).unwrap()))).toBeInstanceOf(
    BlobIntegrityFailure,
  );
});

test("S3 provider authorization failures map to a closed adapter failure", async () => {
  const client = new FakeS3Client();
  client.failExists = new Error("AccessDenied 403");
  const failed = failure(await backend(client).initialize({ createIfMissing: true }));
  expect(failed).toBeInstanceOf(BlobAdapterFailure);
  expect(failed.kind).toBe("authorization");
  expect(failed.message).not.toContain("test-secret");
});

test("S3 conditional reservation publication has one cross-instance winner", async () => {
  const client = new FakeS3Client();
  const first = backend(client);
  const second = backend(client);
  (await first.initialize({ createIfMissing: true })).unwrap();
  (await second.initialize({ createIfMissing: false })).unwrap();
  const objectId = `b1_${"b".repeat(32)}`;
  const pending = '{"state":"pending"}\n';
  const ready = '{"state":"ready"}\n';
  const interrupted = '{"state":"interrupted"}\n';
  (await first.createReservation(objectId, pending)).unwrap();

  const outcomes = await Promise.all([
    first.compareAndSwapReservation(objectId, pending, ready),
    second.compareAndSwapReservation(objectId, pending, interrupted),
  ]);
  expect(outcomes.map((result) => result.unwrap()).filter(Boolean)).toHaveLength(1);
  const observed = (await first.readReservation(objectId)).unwrap();
  expect(observed).not.toBeNull();
  expect([ready, interrupted].includes(observed ?? "")).toBe(true);
});

test("S3 constructor forwards endpoint, region, session token, prefix, and path style", () => {
  const client = new FakeS3Client();
  let received: Bun.S3Options | undefined;
  new S3BlobBackend({
    bucket: "configured-bucket",
    prefix: "configured/prefix",
    endpoint: "http://127.0.0.1:9000",
    region: "ap-northeast-1",
    accessKeyId: "key",
    secretAccessKey: "secret",
    sessionToken: "session",
    forcePathStyle: true,
    clientFactory: (options) => {
      received = options;
      return client as unknown as Bun.S3Client;
    },
  });
  expect(received).toMatchObject({
    bucket: "configured-bucket",
    endpoint: "http://127.0.0.1:9000",
    region: "ap-northeast-1",
    accessKeyId: "key",
    secretAccessKey: "secret",
    sessionToken: "session",
    virtualHostedStyle: false,
  });
});

test("S3 ambiguous content PUT is accepted only after exact content inspection", async () => {
  const client = new FakeS3Client();
  client.ambiguousContentWrite = true;
  const adapter = backend(client);
  (await adapter.initialize({ createIfMissing: true })).unwrap();
  const store = new SupervisedBlobStore(adapter);
  const bytes = new TextEncoder().encode("ambiguous but committed");
  const started = (
    await store.startUpload({ source: bytes, retention: { kind: "durable" } })
  ).unwrap();
  const ref = (await started.completion).unwrap();
  expect((await materializeBlobRead((await store.open(ref)).unwrap())).unwrap()).toEqual(bytes);
});

test("S3 rejects an ambiguous content copy whose bytes differ", async () => {
  const client = new FakeS3Client();
  const adapter = backend(client);
  const objectId = `b1_${"c".repeat(32)}`;
  const temporary = `tenant/blobs/${temporaryKey(objectId, "generation")}`;
  const bytes = new TextEncoder().encode("copied");
  const commit = (content: string) => {
    client.values.set(temporary, bytes);
    client.ambiguousContentWrite = true;
    return adapter.commitTemp(objectId, "generation", `content/durable/${objectId}`, "{}", {
      sha256: new Bun.CryptoHasher("sha256").update(content).digest("hex"),
      byteLength: bytes.byteLength,
    });
  };
  expect(failure(await commit("differs"))).toBeInstanceOf(BlobAdapterFailure);
  (await commit("copied")).unwrap();
});

const MIB = 1024 * 1024;

/** An upload of 60 MiB whose source counts what was read from it. */
async function startLargeUpload(client: FakeS3Client) {
  const adapter = backend(client);
  (await adapter.initialize({ createIfMissing: true })).unwrap();
  const store = new SupervisedBlobStore(adapter);
  const exhausted = Promise.withResolvers<void>();
  const read = { bytes: 0 };
  const source = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        read.bytes += MIB;
        controller.enqueue(new Uint8Array(MIB));
        if (read.bytes < 60 * MIB) return;
        controller.close();
        exhausted.resolve();
      },
    },
    { highWaterMark: 0 },
  );
  const { completion } = (
    await store.startUpload({ source, retention: { kind: "durable" } })
  ).unwrap();
  return { completion, read, exhausted: exhausted.promise };
}

test("S3 upload reads no more than 25 MiB ahead of the network", async () => {
  const client = new FakeS3Client();
  const waiting = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const sent = [Promise.withResolvers<number>(), Promise.withResolvers<number>()];
  let flushes = 0;
  client.flushSink = () => {
    const flush = flushes++;
    waiting[flush]!.resolve();
    return sent[flush]!.promise;
  };
  const { completion, read, exhausted } = await startLargeUpload(client);
  for (const [flush, { promise }] of waiting.entries()) {
    await Promise.race([promise, exhausted]);
    expect(read.bytes).toBe((flush + 1) * 25 * MIB);
    sent[flush]!.resolve(25 * MIB);
  }
  expect((await completion).unwrap().byteLength).toBe(60 * MIB);
  expect(flushes).toBe(2);
});

test("S3 upload stops reading when a part fails", async () => {
  const client = new FakeS3Client();
  client.failSinkAbort = true;
  client.flushSink = async () => {
    throw new Error("AccessDenied 403");
  };
  const { completion, read } = await startLargeUpload(client);
  expect(failure(await completion)).toMatchObject({
    primary: { _tag: "BlobUploadFailed", reason: "write" },
  });
  expect(read.bytes).toBe(25 * MIB);
});

test("S3 inspects ambiguous pending, ready, expiry-index, and delete fences", async () => {
  const client = new FakeS3Client();
  const adapter = backend(client);
  (await adapter.initialize({ createIfMissing: true })).unwrap();
  const store = new SupervisedBlobStore(adapter);
  let sourceController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      sourceController = controller;
    },
  });
  client.ambiguousKeyIncludes = "/reservations/";
  const started = (
    await store.startUpload({
      source,
      retention: { kind: "durable" },
    })
  ).unwrap();
  client.ambiguousKeyIncludes = "/reservations/";
  sourceController?.enqueue(new Uint8Array([7]));
  sourceController?.close();
  const ref = (await started.completion).unwrap();
  expect((await store.resolve(started.handle, { timeoutMs: 0 })).unwrap()).toEqual(ref);

  client.ambiguousKeyIncludes = "/reservations/";
  expect((await store.delete(ref)).unwrap()).toBe("deleted");
  expect((await store.delete(ref)).unwrap()).toBe("absent");

  client.ambiguousKeyIncludes = "/expiry/";
  const expiring = (
    await store.startUpload({
      source: new Uint8Array([8]),
      retention: { kind: "expires", expiresAt: Date.now() + 60_000 },
    })
  ).unwrap();
  (await expiring.completion).unwrap();
});

test("S3 compensates a failed expiry index without orphaning its pending reservation", async () => {
  const client = new FakeS3Client();
  const adapter = backend(client);
  (await adapter.initialize({ createIfMissing: true })).unwrap();
  const store = new SupervisedBlobStore(adapter);
  client.failKeyIncludesBeforeWrite = "/expiry/";

  expect(
    failure(
      await store.startUpload({
        source: new Uint8Array([9]),
        retention: { kind: "expires", expiresAt: Date.now() + 60_000 },
      }),
    )._tag,
  ).toBe("BlobUploadReservationFailed");
  expect([...client.values.keys()].some((key) => key.includes("/reservations/"))).toBe(false);
});

test("S3 maps authentication, throttling, and timeout failures", async () => {
  const cases = [
    [new Error("InvalidAccessKeyId credential rejected"), "authentication"],
    [new Error("SlowDown throttled 429"), "throttled"],
    [new Error("request timed out"), "timeout"],
  ] as const;
  for (const [providerError, expectedKind] of cases) {
    const client = new FakeS3Client();
    client.failExists = providerError;
    const mapped = failure(await backend(client).initialize({ createIfMissing: true }));
    expect(mapped.kind).toBe(expectedKind);
  }
});

test("S3 maps structured provider codes and statuses", async () => {
  const cases = [
    [
      Object.assign(new Error("provider rejected request"), {
        code: "InvalidAccessKeyId",
      }),
      "authentication",
    ],
    [
      Object.assign(new Error("provider rejected request"), {
        code: "AccessDenied",
      }),
      "authorization",
    ],
    [
      Object.assign(new Error("provider rejected request"), {
        statusCode: 429,
      }),
      "throttled",
    ],
  ] as const;
  for (const [providerError, expectedKind] of cases) {
    const client = new FakeS3Client();
    client.failExists = providerError;
    expect(failure(await backend(client).initialize({ createIfMissing: true })).kind).toBe(
      expectedKind,
    );
  }
});

test("S3 shutdown fence wins over a controlled late content copy", async () => {
  const client = new FakeS3Client();
  let releaseCopy: (() => void) | undefined;
  client.blockContentCopy = new Promise<void>((resolve) => {
    releaseCopy = resolve;
  });
  let announceCopy: (() => void) | undefined;
  const copyStarted = new Promise<void>((resolve) => {
    announceCopy = resolve;
  });
  client.notifyContentCopy = announceCopy;
  const adapter = backend(client);
  (await adapter.initialize({ createIfMissing: true })).unwrap();
  const store = new SupervisedBlobStore(adapter);
  const started = (
    await store.startUpload({
      source: new TextEncoder().encode("late copy"),
      retention: { kind: "durable" },
    })
  ).unwrap();
  await copyStarted;

  const closed = store.close({ deadlineAtMs: Date.now() + 1_000 });
  expect((await closed).unwrap().interruptedUploads).toBe(1);
  releaseCopy?.();
  await expect(started.completion).resolves.toMatchObject({ status: "error" });
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
  const resolved = await store.resolve(started.handle, { timeoutMs: 0 });
  expect(failure(resolved)._tag).toBe("BlobUploadInterrupted");
});

test("S3 cross-process fence wins while content commit is in flight", async () => {
  const client = new FakeS3Client();
  let releaseCopy: (() => void) | undefined;
  client.blockContentCopy = new Promise<void>((resolve) => {
    releaseCopy = resolve;
  });
  let announceCopy: (() => void) | undefined;
  const copyStarted = new Promise<void>((resolve) => {
    announceCopy = resolve;
  });
  client.notifyContentCopy = announceCopy;
  const producerBackend = backend(client);
  const fencingBackend = backend(client);
  (await producerBackend.initialize({ createIfMissing: true })).unwrap();
  const store = new SupervisedBlobStore(producerBackend);
  const started = (
    await store.startUpload({
      source: new TextEncoder().encode("cross-process fence"),
      retention: { kind: "durable" },
    })
  ).unwrap();
  await copyStarted;

  const pending = (await fencingBackend.readReservation(started.handle.objectId)).unwrap();
  expect(pending).not.toBeNull();
  const interrupted = `${JSON.stringify({ ...JSON.parse(pending ?? "{}"), state: "interrupted" })}\n`;
  expect(
    (
      await fencingBackend.compareAndSwapReservation(
        started.handle.objectId,
        pending ?? "",
        interrupted,
      )
    ).unwrap(),
  ).toBe(true);

  releaseCopy?.();
  expect(failure(await started.completion)._tag).toBe("BlobUploadFailed");
  expect((await fencingBackend.readReservation(started.handle.objectId)).unwrap()).toBe(
    interrupted,
  );
  expect([...client.values.keys()].some((key) => key.includes("/content/"))).toBe(false);
});

test("S3 close starts multipart abort while its interruption fence is blocked", async () => {
  const client = new FakeS3Client();
  let announceWrite: (() => void) | undefined;
  const sinkWriteStarted = new Promise<void>((resolve) => {
    announceWrite = resolve;
  });
  client.notifySinkWrite = announceWrite;
  let announceAbort: (() => void) | undefined;
  const sinkAbortStarted = new Promise<void>((resolve) => {
    announceAbort = resolve;
  });
  client.notifySinkAbort = announceAbort;
  let releaseFence: (() => void) | undefined;
  client.blockReservationState = "interrupted";
  client.blockReservationWrite = new Promise<void>((resolve) => {
    releaseFence = resolve;
  });
  let sourceController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      sourceController = controller;
    },
    cancel() {
      return new Promise<void>(() => undefined);
    },
  });
  const adapter = backend(client);
  (await adapter.initialize({ createIfMissing: true })).unwrap();
  const store = new SupervisedBlobStore(adapter);
  const started = (await store.startUpload({ source, retention: { kind: "durable" } })).unwrap();
  sourceController?.enqueue(new Uint8Array([1]));
  await sinkWriteStarted;

  const closed = store.close({ deadlineAtMs: Date.now() + 1_000 });
  await sinkAbortStarted;
  releaseFence?.();
  expect((await closed).unwrap().interruptedUploads).toBe(1);
  expect(failure(await started.completion)._tag).toBe("BlobUploadInterrupted");
});

test("S3 delete fence wins over a controlled late content copy", async () => {
  const client = new FakeS3Client();
  let releaseCopy: (() => void) | undefined;
  client.blockContentCopy = new Promise<void>((resolve) => {
    releaseCopy = resolve;
  });
  let announceCopy: (() => void) | undefined;
  const copyStarted = new Promise<void>((resolve) => {
    announceCopy = resolve;
  });
  client.notifyContentCopy = announceCopy;
  const adapter = backend(client);
  (await adapter.initialize({ createIfMissing: true })).unwrap();
  const store = new SupervisedBlobStore(adapter);
  const started = (
    await store.startUpload({
      source: new TextEncoder().encode("late deleted copy"),
      retention: { kind: "durable" },
    })
  ).unwrap();
  await copyStarted;

  const deleted = store.delete(started.handle);
  releaseCopy?.();
  expect((await deleted).unwrap()).toBe("deleted");
  expect(failure(await started.completion)._tag).toBe("BlobUploadFailed");
  expect(failure(await store.resolve(started.handle, { timeoutMs: 0 }))._tag).toBe(
    "BlobObjectAbsent",
  );
  expect([...client.values.keys()].some((key) => key.includes("/content/"))).toBe(false);
});

test("S3 maintenance removes expiring objects across bounded pages", async () => {
  const client = new FakeS3Client();
  const adapter = backend(client);
  (await adapter.initialize({ createIfMissing: true })).unwrap();
  const store = new SupervisedBlobStore(adapter);
  const expiresAt = Date.now() + 60_000;
  for (let index = 0; index < 5; index += 1) {
    const started = (
      await store.startUpload({
        source: new Uint8Array([index]),
        retention: { kind: "expires", expiresAt },
      })
    ).unwrap();
    (await started.completion).unwrap();
  }
  let deleted = 0;
  for (let page = 0; page < 3; page += 1) {
    deleted += (await store.maintain({ now: expiresAt, limit: 2 })).unwrap().deleted;
  }
  expect(deleted).toBe(5);
  expect([...client.values.keys()].some((key) => key.includes("/content/expires/"))).toBe(false);
});

test("a key-for-key local to S3 copy preserves adapter-neutral references", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "lilac-blob-copy-"));
  const root = path.join(parent, "local");
  const local = (await createLocalBlobStore({ root })).unwrap();
  const bytes = new TextEncoder().encode("copied between adapters");
  const started = (
    await local.startUpload({
      source: bytes,
      retention: { kind: "durable" },
    })
  ).unwrap();
  const ref = (await started.completion).unwrap();
  const client = new FakeS3Client();
  await copyLocalLayoutToFakeS3(root, client);
  const adapter = backend(client);
  (await adapter.initialize({ createIfMissing: false })).unwrap();
  const copied = new SupervisedBlobStore(adapter);

  expect((await materializeBlobRead((await copied.open(ref)).unwrap())).unwrap()).toEqual(bytes);
});

test("S3 staged adoption and expiry use one conditional decision key", async () => {
  const client = new FakeS3Client();
  const first = backend(client);
  const second = backend(client);
  const objectId = `b1_${"d".repeat(32)}`;
  const pending = '{"state":"pending"}\n';
  const staged = '{"state":"staged"}\n';
  const ready = '{"state":"ready"}\n';
  const deleted = '{"state":"deleted"}\n';
  (await first.initialize({ createIfMissing: true })).unwrap();
  (await first.createReservation(objectId, pending)).unwrap();
  expect((await first.compareAndSwapReservation(objectId, pending, staged)).unwrap()).toBe(true);

  const decisions = await Promise.all([
    first.compareAndSwapReservation(objectId, staged, ready),
    second.compareAndSwapReservation(objectId, staged, deleted),
  ]);
  expect(decisions.map((result) => result.unwrap()).filter(Boolean)).toHaveLength(1);
  const expected = decisions[0]!.unwrap() ? ready : deleted;
  expect((await first.readReservation(objectId)).unwrap()).toBe(expected);
  expect((await second.readReservation(objectId)).unwrap()).toBe(expected);
  expect((await second.compareAndSwapReservation(objectId, staged, ready)).unwrap()).toBe(false);
  expect((await first.compareAndSwapReservation(objectId, staged, deleted)).unwrap()).toBe(false);
  expect(client.values.has(`tenant/blobs/reservations/${objectId}.decision.json`)).toBe(true);
});

test("S3 adopted reservations retain their explicit deletion fence", async () => {
  const client = new FakeS3Client();
  const first = backend(client);
  const objectId = `b1_${"e".repeat(32)}`;
  const pending = '{"state":"pending"}\n';
  const staged = '{"state":"staged"}\n';
  const ready = '{"state":"ready"}\n';
  const deleted = '{"state":"deleted"}\n';
  (await first.initialize({ createIfMissing: true })).unwrap();
  (await first.createReservation(objectId, pending)).unwrap();
  expect((await first.compareAndSwapReservation(objectId, pending, staged)).unwrap()).toBe(true);
  expect((await first.compareAndSwapReservation(objectId, staged, ready)).unwrap()).toBe(true);
  const reopened = backend(client);
  expect((await reopened.readReservation(objectId)).unwrap()).toBe(ready);
  expect((await reopened.compareAndSwapReservation(objectId, ready, deleted)).unwrap()).toBe(true);
  expect((await first.readReservation(objectId)).unwrap()).toBe(deleted);
  expect(client.values.has(`tenant/blobs/reservations/${objectId}.fence.json`)).toBe(true);
  expect((await first.compareAndSwapReservation(objectId, staged, ready)).unwrap()).toBe(false);
});

test("S3 a delayed staged adopter cannot recreate a deleted reservation", async () => {
  const client = new FakeS3Client();
  const first = backend(client);
  const second = backend(client);
  const objectId = `b1_${"f".repeat(32)}`;
  const pending = '{"state":"pending"}\n';
  const staged = '{"state":"staged"}\n';
  const ready = '{"state":"ready"}\n';
  const deleted = '{"state":"deleted"}\n';
  (await first.initialize({ createIfMissing: true })).unwrap();
  (await first.createReservation(objectId, pending)).unwrap();
  expect((await first.compareAndSwapReservation(objectId, pending, staged)).unwrap()).toBe(true);
  const observed = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const readReservation = first.readReservation.bind(first);
  let pause = true;
  first.readReservation = async (id) => {
    const result = await readReservation(id);
    if (pause) {
      pause = false;
      observed.resolve();
      await resume.promise;
    }
    return result;
  };

  const adopting = first.compareAndSwapReservation(objectId, staged, ready);
  await observed.promise;
  expect((await second.compareAndSwapReservation(objectId, staged, deleted)).unwrap()).toBe(true);
  (
    await second.deleteKeys([
      reservationKey(objectId),
      reservationFenceKey(objectId),
      reservationDecisionKey(objectId),
      reservationTransitionKey(objectId),
    ])
  ).unwrap();
  resume.resolve();

  expect((await adopting).unwrap()).toBe(false);
  expect((await second.readReservation(objectId)).unwrap()).toBeNull();
  expect(client.values.has(`tenant/blobs/${reservationDecisionKey(objectId)}`)).toBe(false);
});

for (const maxListKeys of [1, 1_000]) {
  test(`S3 expiry pages advance past retained entries with provider page limit ${maxListKeys}`, async () => {
    const client = new FakeS3Client();
    client.maxListKeys = maxListKeys;
    const adapter = backend(client);
    const first = `b1_${"a".repeat(32)}`;
    const second = `b1_${"b".repeat(32)}`;
    const third = `b1_${"c".repeat(32)}`;
    (await adapter.initialize({ createIfMissing: true })).unwrap();
    (await adapter.createReservation(second, '{"state":"deleted"}\n', 1)).unwrap();
    (await adapter.createReservation(third, '{"state":"deleted"}\n', 2)).unwrap();
    (await adapter.createReservation(first, '{"state":"deleted"}\n', 1)).unwrap();
    for (let index = 0; index < 5; index += 1) {
      (
        await adapter.createReservation(
          `b1_${index.toString().padStart(32, "0")}`,
          '{"state":"pending"}\n',
          10,
        )
      ).unwrap();
    }

    expect((await adapter.listExpiredReservationIds(2, 1)).unwrap()).toEqual({
      ids: [first],
      remaining: true,
    });
    client.failList = new Error("controlled list failure");
    expect(failure(await adapter.listExpiredReservationIds(2, 1))).toBeInstanceOf(
      BlobAdapterFailure,
    );
    expect((await adapter.listExpiredReservationIds(2, 1)).unwrap()).toEqual({
      ids: [second],
      remaining: true,
    });
    expect((await adapter.listExpiredReservationIds(2, 1)).unwrap()).toEqual({
      ids: [third],
      remaining: false,
    });
    expect((await adapter.listExpiredReservationIds(2, 1)).unwrap()).toEqual({
      ids: [first],
      remaining: true,
    });
  });
}

describe("S3 storage that does not answer", () => {
  const silence = <T>() => new Promise<T>(() => {});

  class SilentS3Client extends FakeS3Client {
    readonly aborted: string[] = [];
    override exists = () => silence<boolean>();
    override write = () => silence<number>();
    override delete = () => silence<void>();
    override list = () => silence<never>();
    override readonly fetch = (_input: string | URL | Request, init?: RequestInit) => {
      init?.signal?.addEventListener("abort", () => this.aborted.push(init.method ?? "GET"));
      return silence<Response>();
    };
  }

  /** Lets the time pass until the operation has ended, and says how much that took. */
  async function ended<T>(start: () => Promise<T>): Promise<{ value: T; afterMs: number }> {
    jest.useFakeTimers({ now: 0 });
    try {
      let value: { readonly value: T } | undefined;
      void start().then((result) => {
        value = { value: result };
      });
      while (Date.now() < 60 * 60_000) {
        for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
        if (value) return { value: value.value, afterMs: Date.now() };
        jest.advanceTimersByTime(1_000);
      }
      throw new Error("The operation goes on");
    } finally {
      jest.useRealTimers();
    }
  }

  const key = "b1_00000000000000000000000000000001";
  test.each<[string, number, (adapter: S3BlobBackend) => Promise<unknown>]>([
    ["initialize", 30_000, (adapter) => adapter.initialize({ createIfMissing: true })],
    ["readMetadata", 30_000, (adapter) => adapter.readMetadata(key)],
    ["readReservation", 60_000, (adapter) => adapter.readReservation(key)],
    ["createReservation", 60_000, (adapter) => adapter.createReservation(key, "{}")],
    ["deleteKeys", 30_000, (adapter) => adapter.deleteKeys([key])],
    ["openContent", 30_000, (adapter) => adapter.openContent(key)],
    ["listExpiredReservationIds", 30_000, (adapter) => adapter.listExpiredReservationIds(1, 2)],
  ])("%s fails after %d ms", async (_operation, limitMs, run) => {
    const { value, afterMs } = await ended(() => run(backend(new SilentS3Client())));
    expect(value).toMatchObject({ error: { _tag: "BlobAdapterFailure", kind: "timeout" } });
    expect(afterMs).toBe(limitMs);
  });

  test("a request that is given up is aborted", async () => {
    const client = new SilentS3Client();
    await ended(() => backend(client).readReservation(key));
    expect(client.aborted).toEqual(["GET", "GET", "GET", "GET"]);
  });

  test("an upload fails when the network takes nothing", async () => {
    const client = new FakeS3Client();
    client.flushSink = () => silence<number>();
    const { value, afterMs } = await ended(async () => {
      const sink = (await backend(client).openSink(key, "generation")).unwrap();
      return sink.write(new Uint8Array(25 * MIB));
    });
    expect(value).toMatchObject({ error: { kind: "timeout" } });
    expect(afterMs).toBe(5 * 60_000);
  });

  test("a read lasts as long as its content arrives, and fails when nothing more does", async () => {
    let sent = 0;
    let isCancelled = false;
    const client = new FakeS3Client();
    client.values.set(`tenant/blobs/${key}`, new Uint8Array(1));
    const file = client.file.bind(client);
    client.file = (name) => ({
      ...file(name),
      stream: () =>
        new ReadableStream<Uint8Array>({
          pull: async (controller) => {
            sent += 1;
            if (sent > 4) return silence<void>();
            // test-wait-justification: runs on fake timers, which stand for a slow network
            await new Promise((resolve) => setTimeout(resolve, 20_000));
            controller.enqueue(new Uint8Array(1));
          },
          cancel: () => {
            isCancelled = true;
          },
        }),
    });
    let received = 0;
    const { value, afterMs } = await ended(async () => {
      const stream = (await backend(client).openContent(key)).unwrap()!;
      const reader = stream.getReader();
      const readAll = async (): Promise<unknown> => {
        while (!(await reader.read()).done) received += 1;
        return "complete";
      };
      return readAll().catch((error: unknown) => error);
    });
    expect(value).toMatchObject({ message: "S3 request timed out" });
    expect(received).toBe(4);
    expect(afterMs).toBe(4 * 20_000 + 30_000);
    expect(isCancelled).toBe(true);
  });
});
