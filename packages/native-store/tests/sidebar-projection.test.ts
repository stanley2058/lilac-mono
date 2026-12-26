import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "better-result";
import { nativeThreadSchema, type ReadyTurnSlot } from "@stanley2058/lilac-client-protocol";
import { NativeStore } from "../src/store";
import { NativeSurfaceStore } from "../src/store-surface";

function fixture(db = new Database(":memory:")) {
  const store = new NativeStore(db);
  store.initialize().unwrap();
  const surface = new NativeSurfaceStore(db, store);
  surface.initialize().unwrap();
  for (const [id, role] of [
    ["owner", "owner"],
    ["alice", "participant"],
  ] as const)
    store
      .upsertUser({ id, providerId: id, displayName: `${id} display`, role, toolMode: "full" })
      .unwrap();
  const thread = store.createThread("alice", { commandId: "create" }).unwrap();
  function turn(commandId: string, state: ReadyTurnSlot["state"] = "complete", startedAt?: number) {
    const receipt = store
      .acceptInput("alice", {
        threadId: thread.id,
        commandId,
        historyGeneration: store.getThreadRecord(thread.id).unwrap().historyGeneration,
        text: "Hello",
        mode: "prompt",
        attachmentIds: [],
        skillIds: [],
      })
      .unwrap();
    store.settleInput(receipt.inputId, "admitted").unwrap();
    store.markInputCompleted(receipt.inputId).unwrap();
    store
      .projectTurn(thread.id, 0, commandId, receipt.turnId!, (slot) =>
        Result.ok({
          slot: {
            ...slot,
            state,
            startedAt,
            messages: [
              ...slot.messages,
              {
                id: `${commandId}-reply`,
                role: "assistant",
                parts: [{ type: "text", text: "Done" }],
              },
            ],
          },
          changes: [],
        }),
      )
      .unwrap();
    return receipt.turnId!;
  }
  return { db, store, surface, thread, turn };
}

describe("native sidebar display projection", () => {
  test("catalog and thread watchers share the turn but keep their own read frontiers", () => {
    const { db, store, thread, surface, turn } = fixture();
    const first = turn("first");
    surface.markTurnRead("alice", thread.id, first).unwrap();
    const checkpoint = store.getCheckpoint("owner", thread.id).unwrap();
    using queries = spyOn(db, "query");
    expect(store.getThread("alice", thread.id).unwrap().displayStatus).toBe("idle");
    const update = store.getThreadUpdate("owner", thread.id, checkpoint).unwrap();
    expect(update.summary.displayStatus).toBe("completed");
    expect(update.reply.kind).toBe("unchanged");
    expect(queries.mock.calls.filter(([sql]) => sql.includes(" AS run_is_visible"))).toHaveLength(
      1,
    );
    store.close();
  });

  test("a rolled back turn cannot replace the visible one, even on a cold read", async () => {
    await using directory = await mkdtempDisposable(join(tmpdir(), "lilac-display-"));
    const file = join(directory.path, "native.db");
    using db = new Database(file);
    const { store, thread, turn } = fixture(db);
    const id = turn("first");
    const read = () => store.getThread("alice", thread.id).unwrap().displayStatus;
    const update = `UPDATE native_records SET data_json=json_set(data_json,'$.value.state',?)
                    WHERE kind='turn' AND id=?`;
    for (const state of ["failed", "canceled"]) {
      db.run("BEGIN IMMEDIATE");
      db.query(update).run(state, id);
      expect(read()).toBe(state === "failed" ? "error" : "idle");
      db.run("ROLLBACK");
      expect(read()).toBe("completed");
    }
    using writer = new Database(file);
    writer.query(update).run("failed", id);
    expect(read()).toBe("error");
    db.query(update).run("running", id);
    expect(read()).toBe("working");
  });

  test("projects starter identity and each state using the actor's existing read frontier", () => {
    const f = fixture();
    expect(f.thread.starterDisplayName).toBe("alice display");
    expect(f.thread.displayStatus).toBe("idle");
    const first = f.turn("first");
    expect(f.store.getThread("owner", f.thread.id).unwrap().displayStatus).toBe("completed");
    f.surface.markTurnRead("alice", f.thread.id, first).unwrap();
    expect(f.store.getThread("alice", f.thread.id).unwrap().displayStatus).toBe("idle");
    expect(f.store.getThread("owner", f.thread.id).unwrap().displayStatus).toBe("completed");
    f.store.setActiveRun(f.thread.id, 0, "active").unwrap();
    expect(f.store.getThread("alice", f.thread.id).unwrap().displayStatus).toBe("working");
    f.store.setActiveRun(f.thread.id, 0).unwrap();
    f.turn("failed", "failed");
    expect(f.store.getThread("alice", f.thread.id).unwrap().displayStatus).toBe("error");
    f.turn("canceled", "canceled");
    expect(f.store.getThread("alice", f.thread.id).unwrap().displayStatus).toBe("idle");
    f.store.close();
  });

  test("projects the latest turn start while working", () => {
    const f = fixture();
    f.turn("first");
    expect(f.store.getThread("alice", f.thread.id).unwrap().workingSince).toBeUndefined();
    f.turn("running", "running", 1_000);
    const working = f.store.getThread("alice", f.thread.id).unwrap();
    expect(working.displayStatus).toBe("working");
    expect(working.workingSince).toBe(1_000);
    f.store.close();
  });

  test("a silent wake preserves each reader's status until its first message", () => {
    const { store, thread, surface, turn } = fixture();
    const first = turn("first");
    surface.markTurnRead("alice", thread.id, first).unwrap();
    const wake = store
      .acceptInput("alice", {
        threadId: thread.id,
        commandId: "job-wake:background",
        historyGeneration: 0,
        text: "Check for updates",
        mode: "prompt",
        attachmentIds: [],
        skillIds: [],
      })
      .unwrap();
    store.settleInput(wake.inputId, "admitted").unwrap();
    store.setActiveRun(thread.id, 0, "wake").unwrap();
    expect(store.getThread("alice", thread.id).unwrap().displayStatus).toBe("idle");
    expect(store.getThread("owner", thread.id).unwrap().displayStatus).toBe("completed");
    store
      .appendMessage(thread.id, 0, wake.turnId!, {
        id: "result",
        role: "assistant",
        metadata: { createdAt: 2_000 },
        parts: [{ type: "text", text: "An update" }],
      })
      .unwrap();
    expect(store.getThread("alice", thread.id).unwrap()).toMatchObject({
      displayStatus: "working",
      workingSince: 2_000,
    });
    store.close();
  });

  test("a parked run is still working but tells viewers it is waiting", async () => {
    const f = fixture();
    f.turn("running", "running", 1_000);
    f.store.setActiveRun(f.thread.id, 0, "active").unwrap();
    const read = () => f.store.getThread("alice", f.thread.id).unwrap();
    expect(read().waitingOn).toBeUndefined();

    await Promise.resolve();
    const changes: string[] = [];
    const stop = f.store.subscribe((threadId) => changes.push(threadId));
    const revision = read().revision;
    f.store.setRunWaiting(f.thread.id, "active", true);
    await Promise.resolve();
    expect(changes).toEqual([f.thread.id]);
    expect(read()).toMatchObject({ displayStatus: "working", waitingOn: "other", revision });
    expect(read().workingSince).toBe(1_000);

    f.store.setRunWaiting(f.thread.id, "active", true);
    await Promise.resolve();
    expect(changes).toEqual([f.thread.id]);

    f.store.setRunWaiting(f.thread.id, "active", false);
    expect(read().waitingOn).toBeUndefined();
    stop();
    f.store.close();
  });

  test("a wait reported by an earlier run does not touch the next run", () => {
    const f = fixture();
    f.turn("running", "running", 1_000);
    f.store.setActiveRun(f.thread.id, 0, "first").unwrap();
    f.store.setRunWaiting(f.thread.id, "first", true);
    f.store.setActiveRun(f.thread.id, 0, "second").unwrap();
    const second = nativeThreadSchema.parse(f.store.getThread("alice", f.thread.id).unwrap());
    expect(second.activeRunId).toBe("second");
    expect(second.waitingOn).toBeUndefined();
    f.store.setRunWaiting(f.thread.id, "second", true);
    f.store.setRunWaiting(f.thread.id, "first", false);
    expect(f.store.getThread("alice", f.thread.id).unwrap().waitingOn).toBe("other");
    f.store.close();
  });

  test("reading updates catalogs without changing replay, and cannot move the same-generation frontier backwards", async () => {
    const f = fixture();
    const first = f.turn("first");
    const last = f.turn("last");
    await Promise.resolve();
    const changes: string[] = [];
    const stop = f.store.subscribe((threadId) => changes.push(threadId));
    const before = f.store.getThreadRecord(f.thread.id).unwrap();
    f.surface.markTurnRead("alice", f.thread.id, last).unwrap();
    await Promise.resolve();
    expect(changes).toEqual([f.thread.id]);
    expect(f.store.getThreadRecord(f.thread.id).unwrap()).toEqual(before);
    expect(f.store.getThread("alice", f.thread.id).unwrap().displayStatus).toBe("idle");
    f.surface.markTurnRead("alice", f.thread.id, first).unwrap();
    await Promise.resolve();
    expect(changes).toEqual([f.thread.id]);
    expect(f.store.getThread("alice", f.thread.id).unwrap().displayStatus).toBe("idle");
    stop();
    f.store.close();
  });

  test("an old-generation read cursor cannot hide a newly completed turn", () => {
    const f = fixture();
    const first = f.turn("first");
    f.surface.markTurnRead("alice", f.thread.id, first).unwrap();
    f.db
      .query("UPDATE native_surface_read SET generation=? WHERE thread_id=?")
      .run(10, f.thread.id);
    expect(f.store.getThread("alice", f.thread.id).unwrap().displayStatus).toBe("completed");
    f.store.close();
  });
});
