import { createHash } from "node:crypto";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, test } from "bun:test";
import { Panic, Result } from "better-result";

import {
  BlobAdapterFailure,
  BlobCloseFailed,
  BlobCloseDeadlineExceeded,
  BlobDeleteFailed,
  BlobIntegrityFailure,
  BlobMaintenanceFailed,
  BlobObjectExpired,
  BlobObjectAbsent,
  BlobOperationAndCleanupFailed,
  BlobReadCancelled,
  BlobReadSourceFailure,
  BlobUploadFailed,
  BlobUploadInterrupted,
  createLocalBlobStore,
  createMemoryBlobStore,
  materializeBlobRead,
  type BlobRefV1,
  type BlobStore,
} from "../src";
import type { BlobSink } from "../src/backend";
import { MemoryBlobBackend } from "../src/memory-backend";
import { SupervisedBlobStore, createVerifiedRead } from "../src/store";
import { controlledStream, failure } from "./helpers/results";

function adapterFailure(operation: string): BlobAdapterFailure {
  return new BlobAdapterFailure({
    adapter: "memory",
    kind: "io",
    operation,
    message: `controlled ${operation} failure`,
  });
}

class ControlledMemoryBackend extends MemoryBlobBackend {
  reservationReads = 0;
  failReads = false;
  failDeletes = 0;
  failSinkWrite = false;
  failSinkFinish = false;
  failSinkAbort = false;
  failReservationState?: string;
  failReservationWrites = 0;
  #blockedState?: string;
  #writeStarted = Promise.withResolvers<void>();
  #writeRelease = Promise.withResolvers<void>();

  blockReservationState(state: string): Promise<void> {
    this.#blockedState = state;
    this.#writeStarted = Promise.withResolvers<void>();
    this.#writeRelease = Promise.withResolvers<void>();
    return this.#writeStarted.promise;
  }

  releaseReservationWrite(): void {
    this.#writeRelease.resolve();
  }

  override async readReservation(objectId: string) {
    this.reservationReads += 1;
    if (this.failReads) return Result.err(adapterFailure("read reservation"));
    return super.readReservation(objectId);
  }

  override async compareAndSwapReservation(
    objectId: string,
    expectedSerialized: string,
    serialized: string,
  ) {
    if (
      this.failReservationState !== undefined &&
      serialized.includes(`"state":"${this.failReservationState}"`) &&
      this.failReservationWrites > 0
    ) {
      this.failReservationWrites -= 1;
      if (this.failReservationWrites === 0) this.failReservationState = undefined;
      return Result.err(adapterFailure("compare reservation"));
    }
    if (
      this.#blockedState !== undefined &&
      serialized.includes(`"state":"${this.#blockedState}"`)
    ) {
      this.#writeStarted.resolve();
      await this.#writeRelease.promise;
      this.#blockedState = undefined;
    }
    return super.compareAndSwapReservation(objectId, expectedSerialized, serialized);
  }

  override async deleteKeys(keys: readonly string[]) {
    if (this.failDeletes > 0) {
      this.failDeletes -= 1;
      return Result.err(adapterFailure("delete keys"));
    }
    return super.deleteKeys(keys);
  }

  override async openSink(objectId: string, generation: string) {
    const opened = await super.openSink(objectId, generation);
    return opened.map((sink): BlobSink => ({
      write: async (chunk) =>
        this.failSinkWrite ? Result.err(adapterFailure("sink write")) : sink.write(chunk),
      finish: async () =>
        this.failSinkFinish ? Result.err(adapterFailure("sink finish")) : sink.finish(),
      abort: async () =>
        this.failSinkAbort ? Result.err(adapterFailure("sink abort")) : sink.abort(),
    }));
  }
}

async function memoryStore(): Promise<BlobStore> {
  return (await createMemoryBlobStore()).unwrap();
}

async function upload(store: BlobStore, bytes: Uint8Array, expiresAt?: number): Promise<BlobRefV1> {
  const started = (
    await store.startUpload({
      source: bytes,
      retention: expiresAt === undefined ? { kind: "durable" } : { kind: "expires", expiresAt },
    })
  ).unwrap();
  return (await started.completion).unwrap();
}

describe("blob storage contract", () => {
  test("logs successful and failed upload lifecycles", async () => {
    const debug: Array<{ message: string; context: Record<string, unknown> }> = [];
    const errors: Array<{ message: string; context: Record<string, unknown> }> = [];
    const store = (
      await createMemoryBlobStore({
        logger: {
          debug: (message, context) => debug.push({ message, context }),
          error: (message, context) => errors.push({ message, context }),
        },
      })
    ).unwrap();
    const completed = (
      await store.startUpload({
        source: new Uint8Array([1, 2, 3]),
        retention: { kind: "durable" },
      })
    ).unwrap();
    (await completed.completion).unwrap();
    const failed = (
      await store.startUpload({
        source: new Uint8Array([1, 2, 3]),
        retention: { kind: "durable" },
        expectedByteLength: 4,
      })
    ).unwrap();
    expect(failure(await failed.completion)).toBeInstanceOf(BlobUploadFailed);

    expect(debug.map((entry) => entry.message)).toEqual(["blob upload completed"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      message: "blob upload failed",
      context: {
        adapter: "memory",
        errorClass: "BlobUploadFailed",
        failureReason: "expected_byte_length",
        expectedByteLength: 4,
        observedByteLength: 3,
      },
    });
  });

  test("a second local store resolves a pending reservation", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "lilac-blob-cross-process-"));
    const root = path.join(directory, "store");
    const producer = (await createLocalBlobStore({ root })).unwrap();
    const consumer = (await createLocalBlobStore({ root })).unwrap();
    const controlled = controlledStream();
    const started = (
      await producer.startUpload({
        source: controlled.stream,
        retention: { kind: "durable" },
      })
    ).unwrap();
    const resolving = consumer.resolve(started.handle, { timeoutMs: 1_000 });

    controlled.enqueue(new Uint8Array([1, 2, 3]));
    controlled.close();
    const localRef = (await started.completion).unwrap();
    expect((await resolving).unwrap()).toEqual(localRef);
  });

  test("the producing store resolves its active upload without polling the backend", async () => {
    const backend = new ControlledMemoryBackend();
    const store = new SupervisedBlobStore(backend);
    const controlled = controlledStream();
    const started = (
      await store.startUpload({
        source: controlled.stream,
        retention: { kind: "durable" },
      })
    ).unwrap();
    backend.reservationReads = 0;
    const resolving = store.resolve(started.handle, { timeoutMs: 1_000 });
    await Promise.resolve();
    expect(backend.reservationReads).toBe(0);

    controlled.enqueue(new Uint8Array([1, 2, 3]));
    controlled.close();
    const ref = (await started.completion).unwrap();
    expect((await resolving).unwrap()).toEqual(ref);
  });

  test("close returns a deadline error when a mandatory fence cannot settle", async () => {
    let releaseFence: (() => void) | undefined;
    const fenceGate = new Promise<void>((resolve) => {
      releaseFence = resolve;
    });
    class SlowFenceBackend extends MemoryBlobBackend {
      override async compareAndSwapReservation(
        objectId: string,
        expectedSerialized: string,
        serialized: string,
      ) {
        if (serialized.includes('"state":"interrupted"')) await fenceGate;
        return super.compareAndSwapReservation(objectId, expectedSerialized, serialized);
      }
    }
    const store = new SupervisedBlobStore(new SlowFenceBackend());
    const controlled = controlledStream();
    const started = (
      await store.startUpload({
        source: controlled.stream,
        retention: { kind: "durable" },
      })
    ).unwrap();
    const closed = await store.close({ deadlineAtMs: Date.now() + 10 });
    expect(failure(closed)).toBeInstanceOf(BlobCloseDeadlineExceeded);
    releaseFence?.();
    await started.completion;
  });

  test("verified materialization reports success, integrity mismatch, source failure, and cancel", async () => {
    const bytes = new TextEncoder().encode("verified");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const ref: BlobRefV1 = {
      version: 1,
      objectId: "b1_00000000000000000000000000000000",
      sha256,
      byteLength: bytes.byteLength,
    };
    const good = createVerifiedRead(
      ref,
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
    );
    expect((await materializeBlobRead(good)).unwrap()).toEqual(bytes);

    const corrupt = createVerifiedRead(
      { ...ref, byteLength: bytes.byteLength + 1 },
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
    );
    expect(failure(await materializeBlobRead(corrupt))).toBeInstanceOf(BlobIntegrityFailure);

    const failed = createVerifiedRead(
      ref,
      new ReadableStream({
        pull(controller) {
          controller.error(new Error("controlled source failure"));
        },
      }),
    );
    expect(failure(await materializeBlobRead(failed))).toBeInstanceOf(BlobReadSourceFailure);

    const blocked = controlledStream();
    const cancelled = createVerifiedRead(ref, blocked.stream);
    await cancelled.stream.cancel();
    expect(failure(await cancelled.completion)).toBeInstanceOf(BlobReadCancelled);
  });

  test("verified read rejects stream and completion with the same Panic for a non-byte chunk", async () => {
    const ref: BlobRefV1 = {
      version: 1,
      objectId: "b1_00000000000000000000000000000000",
      sha256: "0".repeat(64),
      byteLength: 0,
    };
    const maliciousSource = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue({} as Uint8Array);
        controller.close();
      },
    });
    const read = createVerifiedRead(ref, maliciousSource);
    const completionFailure = read.completion.then(
      () => null,
      (panic: unknown) => panic,
    );
    const streamFailure = read.stream
      .getReader()
      .read()
      .then(
        () => null,
        (panic: unknown) => panic,
      );
    const [observedStreamPanic, observedCompletionPanic] = await Promise.all([
      streamFailure,
      completionFailure,
    ]);

    expect(Panic.is(observedStreamPanic)).toBeTrue();
    expect(observedCompletionPanic).toBe(observedStreamPanic);
  });

  test("open rejects an expired reference", async () => {
    const store = await memoryStore();
    const ref = await upload(store, new Uint8Array([1]));
    const expiredRef: BlobRefV1 = { ...ref, expiresAt: Date.now() - 1 };
    expect(failure(await store.open(expiredRef))).toBeInstanceOf(BlobObjectExpired);
  });

  test("maintenance continues past a failed expired object and retries it later", async () => {
    const backend = new ControlledMemoryBackend();
    (await backend.initialize()).unwrap();
    const store = new SupervisedBlobStore(backend);
    const now = Date.now() + 60_000;
    const first = await upload(store, new Uint8Array([1]), now - 1);
    const second = await upload(store, new Uint8Array([2]), now);

    backend.failDeletes = 1;
    expect(failure(await store.maintain({ now, limit: 2 }))).toBeInstanceOf(BlobMaintenanceFailed);
    expect((await backend.readReservation(second.objectId)).unwrap()).toBeNull();
    expect((await store.delete(second)).unwrap()).toBe("absent");

    expect((await store.maintain({ now, limit: 2 })).unwrap()).toEqual({
      inspected: 1,
      deleted: 1,
      remaining: false,
    });
    expect((await backend.readReservation(first.objectId)).unwrap()).toBeNull();
  });

  test("an unexpected source Panic rejects completion with the exact defect", async () => {
    const backend = new MemoryBlobBackend();
    (await backend.initialize()).unwrap();
    const store = new SupervisedBlobStore(backend);
    const observer = new SupervisedBlobStore(backend);
    const panic = new Panic({ message: "controlled upload defect" });
    const source = new ReadableStream<Uint8Array>({
      pull() {
        throw panic;
      },
    });
    const started = (await store.startUpload({ source, retention: { kind: "durable" } })).unwrap();
    await expect(started.completion).rejects.toBe(panic);
    expect(failure(await observer.resolve(started.handle, { timeoutMs: 0 }))).toBeInstanceOf(
      BlobUploadInterrupted,
    );
    expect(
      (await store.close({ deadlineAtMs: Date.now() + 1_000 })).unwrap().interruptedUploads,
    ).toBe(0);
  });

  test("a panicking upload stays supervised until shutdown retries its durable fence", async () => {
    const backend = new ControlledMemoryBackend();
    (await backend.initialize()).unwrap();
    backend.failReservationState = "interrupted";
    backend.failReservationWrites = 3;
    const store = new SupervisedBlobStore(backend);
    const observer = new SupervisedBlobStore(backend);
    const panic = new Panic({ message: "controlled unfenced upload defect" });
    const source = new ReadableStream<Uint8Array>({
      pull() {
        throw panic;
      },
    });
    const started = (await store.startUpload({ source, retention: { kind: "durable" } })).unwrap();
    await expect(started.completion).rejects.toBe(panic);

    expect(
      (await store.close({ deadlineAtMs: Date.now() + 1_000 })).unwrap().interruptedUploads,
    ).toBe(1);
    expect(failure(await observer.resolve(started.handle, { timeoutMs: 0 }))).toBeInstanceOf(
      BlobUploadInterrupted,
    );
  });

  test("close re-fences a ready publication that settles after its first fence", async () => {
    const backend = new ControlledMemoryBackend();
    (await backend.initialize()).unwrap();
    const store = new SupervisedBlobStore(backend);
    const readyWriteStarted = backend.blockReservationState("ready");
    const started = (
      await store.startUpload({
        source: new Uint8Array([1, 2, 3]),
        retention: { kind: "durable" },
      })
    ).unwrap();
    await readyWriteStarted;

    const closed = store.close({ deadlineAtMs: Date.now() + 1_000 });
    backend.releaseReservationWrite();
    expect((await closed).unwrap().interruptedUploads).toBe(1);
    expect(failure(await started.completion)).toBeInstanceOf(BlobUploadInterrupted);
    expect(failure(await store.resolve(started.handle, { timeoutMs: 0 }))).toBeInstanceOf(
      BlobUploadInterrupted,
    );
  });

  test("close fences an upload whose delete fence is still blocked", async () => {
    const backend = new ControlledMemoryBackend();
    (await backend.initialize()).unwrap();
    const store = new SupervisedBlobStore(backend);
    const source = controlledStream();
    const started = (
      await store.startUpload({
        source: source.stream,
        retention: { kind: "durable" },
      })
    ).unwrap();
    const deleteWriteStarted = backend.blockReservationState("deleted");
    const deleting = store.delete(started.handle);
    await deleteWriteStarted;

    expect(
      (await store.close({ deadlineAtMs: Date.now() + 1_000 })).unwrap().interruptedUploads,
    ).toBe(1);
    backend.releaseReservationWrite();
    expect((await deleting).unwrap()).toBe("deleted");
  });

  test("close fails and settles completion when reservation inspection fails", async () => {
    const backend = new ControlledMemoryBackend();
    (await backend.initialize()).unwrap();
    const store = new SupervisedBlobStore(backend);
    const source = controlledStream();
    const started = (
      await store.startUpload({
        source: source.stream,
        retention: { kind: "durable" },
      })
    ).unwrap();
    backend.failReads = true;

    expect(failure(await store.close({ deadlineAtMs: Date.now() + 1_000 }))).toBeInstanceOf(
      BlobCloseFailed,
    );
    expect(failure(await started.completion)).toBeInstanceOf(BlobUploadInterrupted);
  });

  test("delete retries physical cleanup behind a durable deleted fence", async () => {
    const backend = new ControlledMemoryBackend();
    (await backend.initialize()).unwrap();
    const store = new SupervisedBlobStore(backend);
    const ref = await upload(store, new Uint8Array([4, 5, 6]));
    backend.failDeletes = 1;

    expect(failure(await store.delete(ref))).toBeInstanceOf(BlobDeleteFailed);
    expect((await store.delete(ref)).unwrap()).toBe("deleted");
    expect((await store.delete(ref)).unwrap()).toBe("absent");
  });

  test("sink write failure is durable and finish plus cleanup failure is combined", async () => {
    const writeBackend = new ControlledMemoryBackend();
    (await writeBackend.initialize()).unwrap();
    writeBackend.failSinkWrite = true;
    const writeStore = new SupervisedBlobStore(writeBackend);
    const writeStarted = (
      await writeStore.startUpload({
        source: new Uint8Array([1]),
        retention: { kind: "durable" },
      })
    ).unwrap();
    const writeFailure = failure(await writeStarted.completion);
    expect(writeFailure).toBeInstanceOf(BlobUploadFailed);
    if (writeFailure instanceof BlobUploadFailed) expect(writeFailure.reason).toBe("write");
    expect(failure(await writeStore.resolve(writeStarted.handle, { timeoutMs: 0 }))).toMatchObject({
      _tag: "BlobUploadFailed",
      reason: "write",
    });

    const finishBackend = new ControlledMemoryBackend();
    (await finishBackend.initialize()).unwrap();
    finishBackend.failSinkFinish = true;
    finishBackend.failSinkAbort = true;
    const finishStore = new SupervisedBlobStore(finishBackend);
    const finishStarted = (
      await finishStore.startUpload({
        source: new Uint8Array([2]),
        retention: { kind: "durable" },
      })
    ).unwrap();
    expect(failure(await finishStarted.completion)).toBeInstanceOf(BlobOperationAndCleanupFailed);
    expect(
      failure(await finishStore.resolve(finishStarted.handle, { timeoutMs: 0 })),
    ).toMatchObject({ _tag: "BlobUploadFailed", reason: "write" });
  });

  test("local committed files use private permissions and corruption fails terminal verification", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "lilac-blob-local-"));
    const root = path.join(directory, "store");
    const store = (await createLocalBlobStore({ root })).unwrap();
    const bytes = new TextEncoder().encode("content");
    const ref = await upload(store, bytes);
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    const contentPath = path.join(root, "content", "durable", ref.objectId);
    expect((await stat(contentPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(contentPath)).toEqual(Buffer.from(bytes));

    await writeFile(contentPath, "corrupt", { mode: 0o600 });
    const read = (await store.open(ref)).unwrap();
    expect(failure(await materializeBlobRead(read))).toBeInstanceOf(BlobIntegrityFailure);
  });
});

describe("staged blob recovery", () => {
  test("a reopened local store adopts staged bytes and preserves their identity", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "lilac-staged-reopen-"));
    const root = path.join(parent, "store");
    const store = (await createLocalBlobStore({ root })).unwrap();
    const bytes = new TextEncoder().encode("staged before process restart");
    const started = (
      await store.startStagedUpload({ source: bytes, stagingExpiresAt: Date.now() + 60_000 })
    ).unwrap();
    const ref = (await started.completion).unwrap();
    (await store.close({ deadlineAtMs: Date.now() + 1000 })).unwrap();
    const reopened = (await createLocalBlobStore({ root })).unwrap();
    expect((await reopened.adopt(started.handle)).unwrap()).toEqual(ref);
    expect((await materializeBlobRead((await reopened.open(ref)).unwrap())).unwrap()).toEqual(
      bytes,
    );
  });

  test("expiry losing to adoption does not delete the adopted object", async () => {
    const backend = new ControlledMemoryBackend();
    const producer = new SupervisedBlobStore(backend);
    const maintainer = new SupervisedBlobStore(backend);
    const stagingExpiresAt = Date.now() + 60_000;
    const started = (
      await producer.startStagedUpload({ source: new Uint8Array([1]), stagingExpiresAt })
    ).unwrap();
    const ref = (await started.completion).unwrap();
    const blocked = backend.blockReservationState("deleted");
    const maintenance = maintainer.maintain({ now: stagingExpiresAt });
    await blocked;
    expect((await producer.adopt(started.handle)).unwrap()).toEqual(ref);
    backend.releaseReservationWrite();
    expect((await maintenance).unwrap().deleted).toBe(0);
    expect((await materializeBlobRead((await producer.open(ref)).unwrap())).unwrap()).toEqual(
      new Uint8Array([1]),
    );
  });

  test("adoption losing to completed expiry cleanup cannot resurrect an object", async () => {
    const backend = new ControlledMemoryBackend();
    const producer = new SupervisedBlobStore(backend);
    const maintainer = new SupervisedBlobStore(backend);
    const stagingExpiresAt = Date.now() + 60_000;
    const started = (
      await producer.startStagedUpload({ source: new Uint8Array([1]), stagingExpiresAt })
    ).unwrap();
    const ref = (await started.completion).unwrap();
    const blocked = backend.blockReservationState("ready");
    const adoption = producer.adopt(started.handle);
    await blocked;
    expect((await maintainer.maintain({ now: stagingExpiresAt })).unwrap().deleted).toBe(1);
    backend.releaseReservationWrite();
    expect(failure(await adoption)).toBeInstanceOf(BlobObjectAbsent);
    expect(failure(await producer.open(ref))).toBeInstanceOf(BlobObjectAbsent);
  });

  test("failed staged deletion stays indexed for another maintenance cycle", async () => {
    const backend = new ControlledMemoryBackend();
    const store = new SupervisedBlobStore(backend);
    const stagingExpiresAt = Date.now() + 60_000;
    const started = (
      await store.startStagedUpload({ source: new Uint8Array([1]), stagingExpiresAt })
    ).unwrap();
    await started.completion;
    backend.failDeletes = 1;
    expect(failure(await store.maintain({ now: stagingExpiresAt }))).toBeInstanceOf(
      BlobMaintenanceFailed,
    );
    expect(failure(await store.adopt(started.handle))).toBeInstanceOf(BlobObjectAbsent);
    expect((await store.maintain({ now: stagingExpiresAt })).unwrap().deleted).toBe(1);
    expect((await store.maintain({ now: stagingExpiresAt })).unwrap().inspected).toBe(0);
  });
});

test("open reports a deletion during technical metadata lookup as absent", async () => {
  const backend = new MemoryBlobBackend();
  (await backend.initialize()).unwrap();
  const store = new SupervisedBlobStore(backend);
  const ref = await upload(store, new Uint8Array([1, 2, 3]));
  const original = backend.readMetadata.bind(backend);
  backend.readMetadata = async (key) => {
    (await store.delete(ref)).unwrap();
    return original(key);
  };
  expect(failure(await store.open(ref))).toBeInstanceOf(BlobObjectAbsent);
  (await store.close({ deadlineAtMs: Date.now() + 1_000 })).unwrap();
});

test("deleted pending uploads leave the active-upload index", async () => {
  const backend = new ControlledMemoryBackend();
  (await backend.initialize()).unwrap();
  const store = new SupervisedBlobStore(backend);
  const pending = controlledStream();
  const started = (
    await store.startUpload({ source: pending.stream, retention: { kind: "durable" } })
  ).unwrap();
  (await store.delete(started.handle)).unwrap();
  backend.reservationReads = 0;
  expect(failure(await store.resolve(started.handle, { timeoutMs: 0 }))).toBeInstanceOf(
    BlobObjectAbsent,
  );
  expect(backend.reservationReads).toBeGreaterThan(0);
  (await store.close({ deadlineAtMs: Date.now() + 1_000 })).unwrap();
});
