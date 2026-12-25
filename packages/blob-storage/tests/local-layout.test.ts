import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, spyOn, test } from "bun:test";
import type { Result } from "better-result";

import {
  BlobAdapterLayoutInvalid,
  BlobInvalidConfiguration,
  createLocalBlobStore,
  preflightLocalBlobStore,
} from "../src";
import { LocalBlobBackend } from "../src/local-backend";

function success<T, E>(result: Result<T, E>): T {
  return result.match({
    ok: (value) => value,
    err: (error) => {
      throw error;
    },
  });
}

function failure<T, E>(result: Result<T, E>): E {
  return result.match({
    ok: () => {
      throw new Error("Expected an error Result");
    },
    err: (error) => error,
  });
}

test("local factory rejects relative roots and unmarked nonempty roots", async () => {
  expect(failure(await createLocalBlobStore({ root: "relative" }))).toBeInstanceOf(
    BlobInvalidConfiguration,
  );

  const root = await mkdtemp(path.join(tmpdir(), "lilac-blob-unmarked-"));
  await writeFile(path.join(root, "unrelated"), "do not adopt");
  expect(failure(await preflightLocalBlobStore({ root }))).toBeInstanceOf(BlobAdapterLayoutInvalid);
  expect(failure(await createLocalBlobStore({ root }))).toBeInstanceOf(BlobAdapterLayoutInvalid);
});

test("local preflight is read-only for an absent root", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "lilac-blob-preflight-"));
  const root = path.join(parent, "absent");
  const preflight = await preflightLocalBlobStore({ root });
  expect(preflight.match({ ok: (value) => value.status, err: () => "error" })).toBe("absent");
  expect(await Bun.file(root).exists()).toBe(false);
});

test("local preflight does not repair permissions on an existing layout", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "lilac-blob-preflight-mode-"));
  const root = path.join(parent, "store");
  await createLocalBlobStore({ root });
  await chmod(root, 0o755);

  expect(
    (await preflightLocalBlobStore({ root })).match({
      ok: (value) => value.status,
      err: () => "error",
    }),
  ).toBe("ready");
  expect((await stat(root)).mode & 0o777).toBe(0o755);
});

test("local preflight rejects a non-directory or symlinked existing ancestor", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "lilac-blob-ancestor-"));
  const file = path.join(parent, "file");
  await writeFile(file, "not a directory");
  expect(failure(await preflightLocalBlobStore({ root: path.join(file, "child") }))).toBeInstanceOf(
    BlobAdapterLayoutInvalid,
  );

  const target = await mkdtemp(path.join(tmpdir(), "lilac-blob-ancestor-target-"));
  const link = path.join(parent, "link");
  await symlink(target, link);
  expect(
    failure(await preflightLocalBlobStore({ root: path.join(link, "missing") })),
  ).toBeInstanceOf(BlobAdapterLayoutInvalid);
  const realBelowLink = path.join(target, "real");
  await mkdir(realBelowLink);
  expect(
    failure(
      await preflightLocalBlobStore({
        root: path.join(link, "real", "missing"),
      }),
    ),
  ).toBeInstanceOf(BlobAdapterLayoutInvalid);
});

test("local runtime rejects replacement of its configured root with a symlink", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "lilac-blob-root-swap-"));
  const root = path.join(parent, "store");
  const store = (await createLocalBlobStore({ root })).match({
    ok: (value) => value,
    err: (error) => {
      throw error;
    },
  });
  const moved = path.join(parent, "moved-store");
  const outside = await mkdtemp(path.join(tmpdir(), "lilac-blob-swap-outside-"));
  await rename(root, moved);
  await symlink(outside, root);

  expect(
    failure(
      await store.startUpload({
        source: new Uint8Array([1]),
        retention: { kind: "durable" },
      }),
    )._tag,
  ).toBe("BlobUploadReservationFailed");
  expect(await readdir(outside)).toEqual([]);
});

test("local initialization removes an abandoned temporary object", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "lilac-blob-restart-"));
  const root = path.join(parent, "store");
  await createLocalBlobStore({ root });
  const temporary = path.join(
    root,
    "temporary",
    `b1_${"a".repeat(32)}.00000000-0000-4000-8000-000000000000`,
  );
  await writeFile(temporary, "abandoned", { mode: 0o600 });

  await createLocalBlobStore({ root });
  expect(await Bun.file(temporary).exists()).toBe(false);
});

test("local initialization removes an upload that has been pending for more than a day", async () => {
  const root = path.join(await mkdtemp(path.join(tmpdir(), "lilac-blob-pending-")), "store");
  const store = success(await createLocalBlobStore({ root }));
  const reading = Promise.withResolvers<void>();
  // The store reads the source only after it has created the temporary object.
  const source = new ReadableStream<Uint8Array>(
    { pull: () => reading.resolve() },
    { highWaterMark: 0 },
  );
  const { handle } = success(await store.startUpload({ source, retention: { kind: "durable" } }));
  await reading.promise;
  await createLocalBlobStore({ root });
  expect(await readdir(path.join(root, "temporary"))).toHaveLength(1);

  const yesterday = new Date(Date.now() - 25 * 60 * 60_000);
  await utimes(path.join(root, "reservations", `${handle.objectId}.json`), yesterday, yesterday);
  await createLocalBlobStore({ root });
  expect(await readdir(path.join(root, "temporary"))).toEqual([]);
  success(await store.close({ deadlineAtMs: Date.now() + 1_000 }));
});

test("maintenance removes a failed upload whose day has no completed upload yet", async () => {
  const root = path.join(await mkdtemp(path.join(tmpdir(), "lilac-blob-failed-")), "store");
  const store = success(await createLocalBlobStore({ root }));
  const expiresAt = Date.now() + 60_000;
  const started = success(
    await store.startUpload({
      source: new Uint8Array([1]),
      retention: { kind: "expires", expiresAt },
      expectedByteLength: 2,
    }),
  );
  failure(await started.completion);

  expect(success(await store.maintain({ now: expiresAt })).deleted).toBe(1);
  expect(success(await store.maintain({ now: expiresAt })).inspected).toBe(0);
  expect(await readdir(path.join(root, "reservations"))).toEqual([]);
});

test("maintenance removes the past partitions of the expiry index once they are empty", async () => {
  const root = path.join(await mkdtemp(path.join(tmpdir(), "lilac-blob-expiry-")), "store");
  const store = success(await createLocalBlobStore({ root }));
  const soon = Date.now() + 60_000;
  const later = soon + 60_000;
  for (const expiresAt of [soon, later]) {
    const started = success(
      await store.startUpload({
        source: new Uint8Array([1]),
        retention: { kind: "expires", expiresAt },
      }),
    );
    success(await started.completion);
  }

  expect(success(await store.maintain({ now: soon })).deleted).toBe(1);
  expect(success(await store.maintain({ now: soon })).inspected).toBe(0);
  expect((await readdir(path.join(root, "expiry"))).map(Number)).toEqual([later]);
  expect(success(await store.maintain({ now: later })).deleted).toBe(1);
});

test("local layout rejects unsupported markers and symlink traversal", async () => {
  const first = await mkdtemp(path.join(tmpdir(), "lilac-blob-layout-"));
  await createLocalBlobStore({ root: first });
  await writeFile(path.join(first, "layout.json"), '{"version":999}\n');
  expect(failure(await createLocalBlobStore({ root: first }))).toBeInstanceOf(
    BlobAdapterLayoutInvalid,
  );

  const second = await mkdtemp(path.join(tmpdir(), "lilac-blob-symlink-"));
  await writeFile(path.join(second, "layout.json"), '{"version":1,"name":"lilac-blob-storage"}\n');
  await mkdir(path.join(second, "reservations"), { mode: 0o700 });
  await mkdir(path.join(second, "temporary"), { mode: 0o700 });
  await mkdir(path.join(second, "expiry"), { mode: 0o700 });
  const outside = await mkdtemp(path.join(tmpdir(), "lilac-blob-outside-"));
  await symlink(outside, path.join(second, "content"));
  expect(failure(await createLocalBlobStore({ root: second }))).toBeInstanceOf(
    BlobAdapterLayoutInvalid,
  );
  expect(await readFile(path.join(second, "layout.json"), "utf8")).toContain("lilac-blob-storage");
  expect((await stat(outside)).isDirectory()).toBe(true);

  const third = await mkdtemp(path.join(tmpdir(), "lilac-blob-marker-link-"));
  const externalMarker = path.join(outside, "external-layout.json");
  await writeFile(externalMarker, '{"version":1,"name":"lilac-blob-storage"}\n');
  await symlink(externalMarker, path.join(third, "layout.json"));
  expect(failure(await preflightLocalBlobStore({ root: third }))).toBeInstanceOf(
    BlobAdapterLayoutInvalid,
  );
});

test("local reservation compare-and-swap has one cross-instance winner", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "lilac-blob-local-cas-"));
  const root = path.join(parent, "store");
  const first = new LocalBlobBackend(root);
  const second = new LocalBlobBackend(root);
  success(await first.initialize({ createIfMissing: true }));
  success(await second.initialize({ createIfMissing: false }));
  const objectId = `b1_${"a".repeat(32)}`;
  const pending = '{"state":"pending"}\n';
  const ready = '{"state":"ready"}\n';
  const interrupted = '{"state":"interrupted"}\n';
  success(await first.createReservation(objectId, pending));

  const outcomes = await Promise.all([
    first.compareAndSwapReservation(objectId, pending, ready),
    second.compareAndSwapReservation(objectId, pending, interrupted),
  ]);
  expect(outcomes.map(success).filter(Boolean)).toHaveLength(1);
  const observed = success(await first.readReservation(objectId));
  expect(observed).not.toBeNull();
  expect([ready, interrupted].includes(observed ?? "")).toBe(true);
});

test("a missing file is an io failure whatever digits its object id contains", async () => {
  const root = path.join(await mkdtemp(path.join(tmpdir(), "lilac-blob-kind-")), "store");
  const backend = new LocalBlobBackend(root);
  success(await backend.initialize({ createIfMissing: true }));
  for (const digits of ["403", "429"]) {
    const objectId = `b1_${digits.padEnd(32, "a")}`;
    const failed = failure(
      await backend.commitTemp(objectId, "absent", `content/durable/${objectId}`, "{}", {
        sha256: "",
        byteLength: 0,
      }),
    );
    expect(failed.kind).toBe("io");
  }
});

test("a failed metadata write leaves no temporary file", async () => {
  const root = path.join(await mkdtemp(path.join(tmpdir(), "lilac-blob-write-")), "store");
  const backend = new LocalBlobBackend(root);
  success(await backend.initialize({ createIfMissing: true }));
  const objectId = `b1_${"b".repeat(32)}`;
  await mkdir(path.join(root, "reservations", `${objectId}.json`));

  failure(await backend.createReservation(objectId, "{}"));
  expect(await readdir(path.join(root, "reservations"))).toEqual([`${objectId}.json`]);
});

test("local initialization removes day-old metadata writes that a crash interrupted", async () => {
  const root = path.join(await mkdtemp(path.join(tmpdir(), "lilac-blob-residue-")), "store");
  success(await createLocalBlobStore({ root }));
  const residue = (key: string) => `${key}.${crypto.randomUUID()}.tmp`;
  const recent = residue(`reservations/b1_${"c".repeat(32)}.json`);
  const abandoned = [
    residue(`reservations/b1_${"d".repeat(32)}.json`),
    residue(`expiry/${"1".padStart(16, "0")}/b1_${"d".repeat(32)}`),
    residue(`content/durable/b1_${"d".repeat(32)}.json`),
  ];
  const yesterday = new Date(Date.now() - 25 * 60 * 60_000);
  for (const key of [recent, ...abandoned]) {
    await mkdir(path.dirname(path.join(root, key)), { recursive: true });
    await writeFile(path.join(root, key), "");
  }
  for (const key of abandoned) await utimes(path.join(root, key), yesterday, yesterday);

  const store = success(await createLocalBlobStore({ root }));
  expect(await Bun.file(path.join(root, recent)).exists()).toBe(true);
  for (const key of abandoned) expect(await Bun.file(path.join(root, key)).exists()).toBe(false);

  success(await store.maintain({ now: Date.now() }));
  expect(await readdir(path.join(root, "expiry"))).toEqual([]);
});

test("local initialization tolerates a directory that another process removes during cleanup", async () => {
  const root = path.join(await mkdtemp(path.join(tmpdir(), "lilac-blob-scan-")), "store");
  success(await createLocalBlobStore({ root }));
  using scan = spyOn(Bun.Glob.prototype, "scan").mockImplementation(async function* () {
    yield* await readdir(path.join(root, "expiry", "removed"));
  });

  success(await createLocalBlobStore({ root }));
  expect(scan).toHaveBeenCalled();
});
