import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Result } from "better-result";
import { SqliteTranscriptStore } from "../../src/transcript/transcript-store";

function value<T, E>(result: Result<T, E>): T {
  return result.match({
    ok: (item) => item,
    err: (error) => {
      throw error;
    },
  });
}
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function fixture(options?: ConstructorParameters<typeof SqliteTranscriptStore>[3]) {
  const directory = await mkdtemp(join(tmpdir(), "native-transcript-retention-"));
  directories.push(directory);
  const path = join(directory, "transcripts.db");
  const store = new SqliteTranscriptStore(path, undefined, undefined, options);
  const save = (
    requestId: string,
    requestClient: "native" | "discord" = "native",
    sessionId = requestClient === "native" ? "native:thread" : "discord:channel",
  ) =>
    value(
      store.saveRequestTranscript({
        requestId,
        requestClient,
        sessionId,
        messages: [{ role: "user", content: requestId }],
      }),
    );
  const age = (...requestIds: string[]) => {
    using db = new Database(path);
    db.run(
      "UPDATE request_transcripts SET created_ts=0,updated_ts=0 WHERE request_id IN (SELECT value FROM json_each(?))",
      [JSON.stringify(requestIds)],
    );
  };
  const present = (requestId: string) => value(store.getRequestTranscript({ requestId })) !== null;
  return { store, path, save, age, present };
}

test("age pruning deletes a native thread's rows only once the whole thread is idle", async () => {
  const f = await fixture();
  try {
    f.save("active-old");
    f.save("active-new");
    f.save("idle-1", "native", "native:idle");
    f.save("idle-2", "native", "native:idle");
    f.age("active-old", "idle-1", "idle-2");

    f.save("trigger", "discord");
    expect(f.present("active-old")).toBe(true);
    expect(f.present("active-new")).toBe(true);
    expect(f.present("idle-1")).toBe(false);
    expect(f.present("idle-2")).toBe(false);
  } finally {
    f.store.close();
  }
});

test("each transcript of an active direct session expires by its own age", async () => {
  const f = await fixture({
    retention: {
      maxAgeMs: { kind: "bounded", value: 30 * 24 * 60 * 60 * 1_000 },
      maxRequests: { kind: "bounded", value: 1 },
    },
  });
  try {
    f.save("dm-old", "native", "native:dm");
    f.save("dm-recent", "native", "native:dm");
    f.save("dm-new", "native", "native:dm");
    f.save("thread-old");
    f.save("thread-new");
    f.age("dm-old", "thread-old");

    f.store.applyRetention(Date.now(), ["native:dm"]);
    expect(f.present("dm-old")).toBe(false);
    expect(["dm-recent", "dm-new", "thread-old", "thread-new"].every(f.present)).toBe(true);
  } finally {
    f.store.close();
  }
});

test("every reference to a transcript is indexed, so deleting one scans no table", async () => {
  const f = await fixture();
  try {
    using db = new Database(f.path);
    const unindexed = db
      .query<{ child: string }, []>(
        `SELECT tables.name || '.' || fk."from" AS child
         FROM sqlite_schema tables, pragma_foreign_key_list(tables.name) fk
         WHERE tables.type = 'table' AND fk."table" = 'request_transcripts' AND NOT EXISTS (
           SELECT 1 FROM pragma_index_list(tables.name) indexes, pragma_index_info(indexes.name) part
           WHERE indexes.partial = 0 AND part.seqno = 0 AND part.name = fk."from"
         ) ORDER BY child`,
      )
      .all()
      .map(({ child }) => child);
    expect(unindexed).toEqual([]);
  } finally {
    f.store.close();
  }
});

test("transcripts expire without another save", async () => {
  const f = await fixture();
  try {
    f.save("idle");
    f.age("idle");
    f.store.applyRetention();
    expect(f.present("idle")).toBe(false);
  } finally {
    f.store.close();
  }
});

test("age pruning also removes the expired requests that a pruned request released", async () => {
  const f = await fixture();
  try {
    using db = new Database(f.path);
    const chain = ["oldest", "middle", "newest"];
    for (const requestId of chain) f.save(requestId, "discord");
    for (const [index, user] of chain.entries()) {
      if (index === 0) continue;
      db.run("INSERT INTO core_primary_lineage_manifests VALUES (?, 2, '{}', 0)", [user]);
      for (const [position, used] of chain.slice(0, index).entries())
        db.run("INSERT INTO core_lineage_request_refs VALUES (?, 0, ?, 'request', ?, 'digest')", [
          user,
          position,
          used,
        ]);
    }
    f.age(...chain);

    f.save("trigger", "discord");
    expect(chain.filter(f.present)).toEqual([]);
  } finally {
    f.store.close();
  }
});

test("an existing database switches to incremental vacuum and then shrinks in bounded steps", async () => {
  const f = await fixture();
  f.save("kept");
  f.store.close();
  {
    using db = new Database(f.path);
    db.run("PRAGMA auto_vacuum = NONE");
    db.run("VACUUM");
    expect(db.query("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 0 });
  }

  const reopened = new SqliteTranscriptStore(f.path);
  try {
    expect(value(reopened.getRequestTranscript({ requestId: "kept" }))).not.toBeNull();
    using db = new Database(f.path);
    expect(db.query("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 2 });
    const freePages = () =>
      db.query<{ freelist_count: number }, []>("PRAGMA freelist_count").get()!.freelist_count;
    db.run("CREATE TABLE filler (data BLOB)");
    db.run("INSERT INTO filler VALUES (zeroblob(5000 * 4096))");
    db.run("DROP TABLE filler");
    const before = freePages();
    expect(before).toBeGreaterThan(4_000);

    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    const size = statSync(f.path).size;
    value(reopened.reclaimFreePages());
    expect(freePages()).toBe(before - 2_000);
    expect(statSync(f.path).size).toBeLessThanOrEqual(size - 2_000 * 4_096);
    for (let pass = 0; pass < 3; pass += 1) value(reopened.reclaimFreePages());
    expect(freePages()).toBe(2_000);
  } finally {
    reopened.close();
  }
});

test("age pruning preserves active native canonical history and releases removed turns", async () => {
  const f = await fixture();
  f.save("first");
  f.save("second");
  f.save("latest");
  f.save("unowned", "discord");
  f.age("first", "second", "unowned");
  f.save("trigger-1", "discord");
  expect(f.present("first")).toBe(true);
  expect(f.present("second")).toBe(true);
  expect(f.present("unowned")).toBe(false);
  value(
    f.store.reconcileNativeTranscriptReferences({
      sessionId: "native:thread",
      requestIds: ["first", "latest"],
    }),
  );
  f.save("trigger-2", "discord");
  expect(f.present("first")).toBe(true);
  expect(f.present("second")).toBe(false);
  value(
    f.store.reconcileNativeTranscriptReferences({ sessionId: "native:thread", requestIds: [] }),
  );
  f.save("trigger-3", "discord");
  expect(f.present("first")).toBe(false);
  f.store.close();
});

test("native pins are saved before count pruning and persist across restart", async () => {
  const f = await fixture({
    retention: { maxAgeMs: { kind: "unlimited" }, maxRequests: { kind: "bounded", value: 1 } },
  });
  f.save("first");
  f.save("second");
  expect(f.present("first")).toBe(true);
  expect(f.present("second")).toBe(true);
  f.store.close();
  const restarted = new SqliteTranscriptStore(f.path, undefined, undefined, {
    retention: { maxAgeMs: { kind: "unlimited" }, maxRequests: { kind: "bounded", value: 1 } },
  });
  value(
    restarted.reconcileNativeTranscriptReferences({
      sessionId: "native:thread",
      requestIds: ["second"],
    }),
  );
  value(
    restarted.saveRequestTranscript({
      requestId: "third",
      requestClient: "native",
      sessionId: "native:thread",
      messages: [{ role: "user", content: "third" }],
    }),
  );
  expect(value(restarted.getRequestTranscript({ requestId: "first" }))).not.toBeNull();
  value(
    restarted.saveRequestTranscript({
      requestId: "unowned",
      requestClient: "discord",
      sessionId: "discord:channel",
      messages: [{ role: "user", content: "unowned" }],
    }),
  );
  expect(value(restarted.getRequestTranscript({ requestId: "first" }))).toBeNull();
  expect(value(restarted.getRequestTranscript({ requestId: "unowned" }))).not.toBeNull();
  expect(value(restarted.getRequestTranscript({ requestId: "second" }))).not.toBeNull();
  expect(value(restarted.getRequestTranscript({ requestId: "third" }))).not.toBeNull();
  restarted.close();
});

test("pinned native history does not push other requests out of the count limit", async () => {
  const f = await fixture({
    retention: { maxAgeMs: { kind: "unlimited" }, maxRequests: { kind: "bounded", value: 2 } },
  });
  try {
    const native = ["native-1", "native-2", "native-3", "native-4"];
    for (const requestId of native) f.save(requestId);

    f.save("discord-1", "discord");
    f.save("discord-2", "discord");
    expect(f.present("discord-1")).toBe(true);
    expect(f.present("discord-2")).toBe(true);

    f.save("discord-3", "discord");
    expect(f.present("discord-1")).toBe(false);
    expect(f.present("discord-2")).toBe(true);
    expect(f.present("discord-3")).toBe(true);
    expect(native.every(f.present)).toBe(true);
  } finally {
    f.store.close();
  }
});

test("count pruning also removes the requests that a pruned request released", async () => {
  const f = await fixture({
    retention: { maxAgeMs: { kind: "unlimited" }, maxRequests: { kind: "bounded", value: 1 } },
  });
  try {
    using db = new Database(f.path);
    f.save("used");
    f.save("user", "discord");
    db.run("INSERT INTO core_primary_lineage_manifests VALUES ('user', 2, '{}', 0)");
    db.run(
      "INSERT INTO core_lineage_request_refs VALUES ('user', 0, 0, 'request', 'used', 'digest')",
    );
    value(
      f.store.reconcileNativeTranscriptReferences({ sessionId: "native:thread", requestIds: [] }),
    );

    f.save("newest", "discord");
    expect(f.present("user")).toBe(false);
    expect(f.present("used")).toBe(false);
    expect(f.present("newest")).toBe(true);
  } finally {
    f.store.close();
  }
});

test("schema 12 migration pins existing native transcripts before the next global prune", async () => {
  const f = await fixture();
  f.save("existing");
  f.save("latest");
  f.age("existing");
  f.store.close();
  const db = new Database(f.path);
  db.run("DROP TABLE discord_skipped_replies");
  db.run("DROP TABLE core_native_transcript_refs");
  db.run("ALTER TABLE core_resources DROP COLUMN image_preview_json");
  db.run("DELETE FROM transcript_schema_migrations WHERE version>=13");
  db.close();
  const upgraded = new SqliteTranscriptStore(f.path);
  value(
    upgraded.saveRequestTranscript({
      requestId: "trigger",
      requestClient: "discord",
      sessionId: "discord:channel",
      messages: [{ role: "user", content: "trigger" }],
    }),
  );
  expect(value(upgraded.getRequestTranscript({ requestId: "existing" }))).not.toBeNull();
  upgraded.close();
});
