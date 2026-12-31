import { describe, expect, test } from "bun:test";
import {
  materializeBlobRead,
  type BlobHandleV1,
  type BlobRefV1,
  type BlobStore,
} from "@stanley2058/lilac-blob-storage";
import path from "node:path";
import type { Decisions } from "./engine/decisions";
import { play } from "./engine/play";
import type { Generation } from "./engine/simulation";
import { SimulatedBlobs } from "./models/blob-store";
import { loadProduction } from "./production";

const production = await loadProduction();
const BYTES = new TextEncoder().encode("the bytes of a blob");
const DURABLE = { kind: "durable" } as const;

type Life = (store: BlobStore, seen: unknown[], generation: Generation) => Promise<void>;

/** Runs lives of Core one after another, each until its function returns. */
async function lives(kind: string, each: readonly Life[], decisions: Decisions = {}) {
  const seen: unknown[] = [];
  let blobs: SimulatedBlobs | undefined;
  let ended = 0;
  const result = await play(
    {
      production,
      create: () => ({
        settled: () => ended === each.length,
        async life(generation, simulation, directory) {
          blobs ??=
            kind === "files"
              ? SimulatedBlobs.inFiles(simulation, path.join(directory, "blobs"))
              : SimulatedBlobs.inMemory(simulation);
          const store = await blobs.open(generation);
          await each[generation.number - 1]!(store, seen, generation);
          ended = generation.number;
          if (ended < each.length) generation.note("next");
        },
      }),
    },
    decisions,
  );
  return { seen, result };
}

async function put(store: BlobStore): Promise<BlobRefV1> {
  const upload = (await store.startUpload({ source: BYTES, retention: DURABLE })).unwrap();
  return (await upload.completion).unwrap();
}

async function get(store: BlobStore, ref: BlobRefV1): Promise<string> {
  const opened = await store.open(ref);
  if (opened.isErr()) return opened.error.name;
  const read = await materializeBlobRead(opened.value);
  return read.match({ ok: (bytes) => new TextDecoder().decode(bytes), err: ({ name }) => name });
}

describe.each(["memory", "files"])("blobs in %s", (kind) => {
  test("behave as the store of production without faults", async () => {
    const { seen, result } = await lives(kind, [
      async (store, notes) => {
        const ref = await put(store);
        notes.push(await get(store, ref));
        const staged = (
          await store.startStagedUpload({ source: BYTES, stagingExpiresAt: Date.now() + 60_000 })
        ).unwrap();
        await staged.completion;
        const adopted = (await store.adopt(staged.handle)).unwrap();
        const resolved = await store.resolve(staged.handle, { timeoutMs: 1_000 });
        notes.push(resolved.unwrap().objectId === adopted.objectId);
        notes.push((await store.delete(ref)).unwrap(), await get(store, ref));
        notes.push((await store.maintain()).unwrap().remaining);
        notes.push((await store.close({ deadlineAtMs: Date.now() + 1_000 })).unwrap());
        const late = await store.startUpload({ source: BYTES, retention: DURABLE });
        notes.push(late.isErr() && late.error.name);
      },
    ]);
    expect(result.outcome).toEqual({ kind: "passed" });
    expect(seen).toEqual([
      "the bytes of a blob",
      true,
      "deleted",
      "BlobObjectAbsent",
      false,
      { interruptedUploads: 0 },
      "BlobStoreClosed",
    ]);
  });

  test("are there for the next life, and an upload that was cut off is not", async () => {
    let kept: BlobRefV1;
    let open: BlobHandleV1;
    const endless = (): ReadableStream<Uint8Array> =>
      new ReadableStream({ start: (controller) => controller.enqueue(BYTES) });
    const { seen, result } = await lives(
      kind,
      [
        async (store, _, generation) => {
          kept = await put(store);
          const upload = await store.startUpload({ source: endless(), retention: DURABLE });
          open = upload.unwrap().handle;
          await generation.call("peer", "crash", () => {});
          await generation.never();
        },
        async (store, notes) => {
          notes.push(await get(store, kept));
          const resolved = await store.resolve(open, { timeoutMs: 1_000 });
          notes.push(resolved.isErr());
        },
      ],
      { "crash:core@core#1>peer.crash answered": 100 },
    );
    expect(result.outcome).toEqual({ kind: "passed" });
    expect(seen).toEqual(["the bytes of a blob", true]);
  });

  test("can fail, lose an answer, break off, and be slow", async () => {
    const at = (operation: string, fate: string) => ({
      [`blob:core#1!blobs.${operation}`]: fate,
    });
    const { seen, result } = await lives(
      kind,
      [
        async (store, notes) => {
          const refused = await store.startUpload({ source: BYTES, retention: DURABLE });
          notes.push(refused.isErr() && refused.error.name);
          const ref = await put(store);
          notes.push(await get(store, ref), await get(store, ref), performance.now());
          const lost = await store.delete(ref);
          notes.push(lost.isErr() && lost.error.name, (await store.delete(ref)).unwrap());
          const broken = (await store.startUpload({ source: BYTES, retention: DURABLE })).unwrap();
          const completed = await broken.completion;
          notes.push(completed.isErr() && completed.error.name);
        },
      ],
      {
        ...at("startUpload", "refused"),
        ...at("open transfer", "broken"),
        ...at("open transfer~2", "slow/700"),
        ...at("delete", "lost"),
        ...at("startUpload transfer~3", "broken"),
      },
    );
    expect(result.outcome).toEqual({ kind: "passed" });
    expect(seen).toEqual([
      "BlobUploadReservationFailed",
      "BlobReadSourceFailure",
      "the bytes of a blob",
      700,
      "BlobDeleteFailed",
      "absent",
      "BlobUploadFailed",
    ]);
  });

  test("can leave a call without an answer until Core ends", async () => {
    const { seen, result } = await lives(
      kind,
      [
        async (store) => {
          await store.maintain();
        },
        async (store, notes) => {
          notes.push((await store.maintain()).isOk());
        },
      ],
      { "blob:core#1!blobs.maintain": "silent", "crash:core@core starts (1)": 100 },
    );
    expect(result.outcome).toEqual({ kind: "passed" });
    expect(seen).toEqual([true]);
  });
});
