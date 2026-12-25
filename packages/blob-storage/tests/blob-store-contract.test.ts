import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import {
  BlobIntegrityFailure,
  BlobInvalidRetention,
  BlobObjectAbsent,
  BlobResolveTimeout,
  BlobStoreClosed,
  BlobUploadFailed,
  BlobUploadInterrupted,
  createLocalBlobStore,
  createMemoryBlobStore,
  materializeBlobRead,
  type BlobRefV1,
  type BlobStore,
} from "../src";
import { S3BlobBackend } from "../src/s3-backend";
import { SupervisedBlobStore } from "../src/store";
import { FakeS3Client } from "./helpers/fake-s3-client";
import { controlledStream, failure } from "./helpers/results";

type ContractAdapter = {
  readonly name: string;
  readonly create: () => Promise<BlobStore>;
};

const adapters: readonly ContractAdapter[] = [
  {
    name: "memory",
    create: async () => (await createMemoryBlobStore()).unwrap(),
  },
  {
    name: "local",
    create: async () => {
      const parent = await mkdtemp(path.join(tmpdir(), "lilac-blob-contract-"));
      return (await createLocalBlobStore({ root: path.join(parent, "store") })).unwrap();
    },
  },
  {
    name: "controlled S3",
    create: async () => {
      const client = new FakeS3Client();
      const backend = new S3BlobBackend({
        bucket: "contract-bucket",
        prefix: "contract",
        accessKeyId: "contract-key",
        secretAccessKey: "contract-secret",
        forcePathStyle: true,
        client: client as unknown as Bun.S3Client,
        fetch: client.fetch,
      });
      (await backend.initialize({ createIfMissing: true })).unwrap();
      return new SupervisedBlobStore(backend);
    },
  },
];

for (const adapter of adapters) {
  describe(`BlobStore contract: ${adapter.name}`, () => {
    test("staged bytes stay unreadable until durable adoption, then survive staging expiry", async () => {
      const store = await adapter.create();
      const bytes = new TextEncoder().encode("recoverable publication");
      const stagingExpiresAt = Date.now() + 60_000;
      const started = (await store.startStagedUpload({ source: bytes, stagingExpiresAt })).unwrap();
      const ref = (await started.completion).unwrap();
      expect(ref.expiresAt).toBeUndefined();
      expect(failure(await store.resolve(started.handle, { timeoutMs: 0 }))).toBeInstanceOf(
        BlobResolveTimeout,
      );
      expect(failure(await store.open(ref))).toBeInstanceOf(BlobObjectAbsent);
      expect((await store.adopt(started.handle)).unwrap()).toEqual(ref);
      expect((await store.adopt(started.handle)).unwrap()).toEqual(ref);
      expect((await store.maintain({ now: stagingExpiresAt, limit: 10 })).unwrap().deleted).toBe(0);
      expect((await store.maintain({ now: stagingExpiresAt, limit: 10 })).unwrap().inspected).toBe(
        0,
      );
      expect((await materializeBlobRead((await store.open(ref)).unwrap())).unwrap()).toEqual(bytes);
      expect((await store.delete(ref)).unwrap()).toBe("deleted");
      expect(failure(await store.adopt(started.handle))).toBeInstanceOf(BlobObjectAbsent);
    });

    test("unadopted staged bytes expire and cannot be adopted after cleanup", async () => {
      const store = await adapter.create();
      const stagingExpiresAt = Date.now() + 60_000;
      const started = (
        await store.startStagedUpload({ source: new Uint8Array([1, 2]), stagingExpiresAt })
      ).unwrap();
      const ref = (await started.completion).unwrap();
      expect((await store.maintain({ now: stagingExpiresAt, limit: 10 })).unwrap().deleted).toBe(1);
      expect(failure(await store.adopt(started.handle))).toBeInstanceOf(BlobObjectAbsent);
      expect(failure(await store.open(ref))).toBeInstanceOf(BlobObjectAbsent);
      expect((await store.maintain({ now: stagingExpiresAt, limit: 10 })).unwrap().inspected).toBe(
        0,
      );
    });

    test("staged validation, pending adoption, and explicit deletion preserve lifecycle errors", async () => {
      const store = await adapter.create();
      const source = controlledStream();
      expect(
        failure(await store.startStagedUpload({ source: new Uint8Array(), stagingExpiresAt: -1 }))
          ._tag,
      ).toBe("BlobInvalidInput");
      const started = (
        await store.startStagedUpload({
          source: source.stream,
          stagingExpiresAt: Date.now() + 60_000,
        })
      ).unwrap();
      expect(failure(await store.adopt(started.handle))).toBeInstanceOf(BlobResolveTimeout);
      source.enqueue(new Uint8Array([1]));
      source.close();
      const ref = (await started.completion).unwrap();
      expect((await store.delete(ref)).unwrap()).toBe("deleted");
      expect(failure(await store.adopt(started.handle))).toBeInstanceOf(BlobObjectAbsent);
    });

    test("reserves asynchronously, resolves, and verifies readable bytes", async () => {
      const store = await adapter.create();
      const source = controlledStream();
      const started = (
        await store.startUpload({
          source: source.stream,
          retention: { kind: "durable" },
        })
      ).unwrap();
      expect(started.handle.objectId).toMatch(/^b1_[0-9a-f]{32}$/);
      expect(failure(await store.resolve(started.handle, { timeoutMs: 0 }))).toBeInstanceOf(
        BlobResolveTimeout,
      );

      const bytes = new TextEncoder().encode("shared contract bytes");
      source.enqueue(bytes);
      source.close();
      const ref = (await started.completion).unwrap();
      expect(ref.byteLength).toBe(bytes.byteLength);
      expect((await store.resolve(started.handle, { timeoutMs: 100 })).unwrap()).toEqual(ref);
      expect((await materializeBlobRead((await store.open(ref)).unwrap())).unwrap()).toEqual(bytes);
    });

    test("deletes pending and ready objects idempotently", async () => {
      const store = await adapter.create();
      const pendingSource = controlledStream();
      const pending = (
        await store.startUpload({
          source: pendingSource.stream,
          retention: { kind: "durable" },
        })
      ).unwrap();
      expect((await store.delete(pending.handle)).unwrap()).toBe("deleted");
      expect(failure(await pending.completion)).toBeInstanceOf(BlobUploadFailed);
      expect((await store.delete(pending.handle)).unwrap()).toBe("absent");

      const ready = (
        await store.startUpload({
          source: new Uint8Array([1, 2]),
          retention: { kind: "durable" },
        })
      ).unwrap();
      const ref = (await ready.completion).unwrap();
      expect((await store.delete(ref)).unwrap()).toBe("deleted");
      expect(failure(await store.open(ref))).toBeInstanceOf(BlobObjectAbsent);
    });

    test("closes idempotently, fences pending work, and rejects new uploads", async () => {
      const store = await adapter.create();
      const source = controlledStream();
      const started = (
        await store.startUpload({
          source: source.stream,
          retention: { kind: "durable" },
        })
      ).unwrap();
      const first = store.close({ deadlineAtMs: Date.now() + 1_000 });
      const second = store.close({ deadlineAtMs: Date.now() + 2_000 });
      expect(second).toBe(first);
      expect((await first).unwrap().interruptedUploads).toBe(1);
      expect(failure(await started.completion)).toBeInstanceOf(BlobUploadInterrupted);
      expect(failure(await store.resolve(started.handle, { timeoutMs: 0 }))).toBeInstanceOf(
        BlobUploadInterrupted,
      );
      expect(
        failure(
          await store.startUpload({
            source: new Uint8Array(),
            retention: { kind: "durable" },
          }),
        ),
      ).toBeInstanceOf(BlobStoreClosed);
    });

    test("publishes terminal expected-integrity failures", async () => {
      const store = await adapter.create();
      const bytes = new Uint8Array([1, 2, 3]);
      const started = (
        await store.startUpload({
          source: bytes,
          retention: { kind: "durable" },
          expectedSha256: createHash("sha256")
            .update(new Uint8Array([9]))
            .digest("hex"),
        })
      ).unwrap();
      expect(failure(await started.completion)).toMatchObject({
        _tag: "BlobUploadFailed",
        reason: "expected_sha256",
      });
      expect(failure(await store.resolve(started.handle, { timeoutMs: 0 }))).toMatchObject({
        _tag: "BlobUploadFailed",
        reason: "expected_sha256",
      });
    });

    test("keeps equal payload ownership independent and reclaims expiry", async () => {
      const store = await adapter.create();
      const bytes = new TextEncoder().encode("equal payload");
      const upload = async (expiresAt?: number): Promise<BlobRefV1> => {
        const started = (
          await store.startUpload({
            source: bytes,
            retention:
              expiresAt === undefined ? { kind: "durable" } : { kind: "expires", expiresAt },
          })
        ).unwrap();
        return (await started.completion).unwrap();
      };
      const first = await upload();
      const second = await upload();
      expect(first.objectId).not.toBe(second.objectId);
      expect(first.sha256).toBe(second.sha256);
      expect((await store.delete(first)).unwrap()).toBe("deleted");
      expect((await materializeBlobRead((await store.open(second)).unwrap())).unwrap()).toEqual(
        bytes,
      );

      const expiresAt = Date.now() + 60_000;
      const expiring = await upload(expiresAt);
      expect((await store.maintain({ now: expiresAt, limit: 1 })).unwrap().deleted).toBe(1);
      expect(failure(await store.open(expiring))).toBeInstanceOf(BlobObjectAbsent);
    });

    test("reports source, retention, and terminal integrity failures", async () => {
      const store = await adapter.create();
      const source = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error("controlled source failure"));
        },
      });
      const failed = (
        await store.startUpload({
          source,
          retention: { kind: "durable" },
        })
      ).unwrap();
      expect(failure(await failed.completion)).toMatchObject({
        _tag: "BlobUploadFailed",
        reason: "source",
      });
      expect(
        failure(
          await store.startUpload({
            source: new Uint8Array(),
            retention: {
              kind: "expires",
              expiresAt: 8_640_000_000_000_001,
            },
          }),
        ),
      ).toBeInstanceOf(BlobInvalidRetention);

      const bytes = new Uint8Array([7]);
      const uploaded = (
        await store.startUpload({
          source: bytes,
          retention: { kind: "durable" },
        })
      ).unwrap();
      const ref = (await uploaded.completion).unwrap();
      const corruptRef = { ...ref, byteLength: ref.byteLength + 1 };
      expect(failure(await store.open(corruptRef))).toBeInstanceOf(BlobIntegrityFailure);
    });
  });
}
