import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  type DisplayMessage,
  type NativeThread,
  nativeThreadSchema,
} from "@stanley2058/lilac-client-protocol";
import { Result } from "better-result";
import { NativeStore, WINDOW_BYTES } from "../src/store";
import { NativeSearchStore } from "../src/store-search";
import { decodeNativeRecord } from "../src/codec";
import { nativeRecordCodecCases } from "./helpers/codec-cases";
import { nativeFailure } from "../src/errors";

function fixture(db = new Database(":memory:")) {
  let now = 1000;
  const store = new NativeStore(db, () => ++now);
  store.initialize().unwrap();
  for (const [id, role, toolMode] of [
    ["owner", "owner", "full"],
    ["alice", "participant", "full"],
    ["bob", "participant", "restricted"],
    ["lilac", "service", "full"],
  ] as const)
    store.upsertUser({ id, providerId: id, displayName: id, role, toolMode }).unwrap();
  return { store, db };
}
function prompt(threadId: string, commandId: string, text = "Hello", historyGeneration = 0) {
  return {
    threadId,
    commandId,
    historyGeneration,
    text,
    mode: "prompt" as const,
    attachmentIds: [],
    skillIds: [],
  };
}

describe("native store codecs", () => {
  for (const [name, fixture] of Object.entries(nativeRecordCodecCases))
    test(name, () => {
      expect(decodeNativeRecord(fixture.input).status).toBe(
        fixture.outcome === "ok" ? "ok" : "error",
      );
    });
});
describe("native store authority and admission", () => {
  test("owner sees all, starter retains restricted access, shared restricted users only read", () => {
    const { store } = fixture();
    const a = store.createThread("alice", { commandId: "new" }).unwrap();
    expect(store.getThread("bob", a.id).isErr()).toBe(true);
    store.shareThread("owner", { threadId: a.id, userId: "bob", grant: "edit" }).unwrap();
    expect(store.getThread("bob", a.id).unwrap().capabilities).toEqual({
      read: true,
      edit: false,
      share: false,
    });
    expect(store.acceptInput("bob", prompt(a.id, "send")).isErr()).toBe(true);
    const b = store.createThread("bob", { commandId: "new" }).unwrap();
    expect(store.getThread("bob", b.id).unwrap().capabilities.edit).toBe(true);
    expect(store.listThreads("owner").unwrap()).toHaveLength(2);
    expect(
      store.shareThread("alice", { threadId: a.id, userId: "bob", grant: "edit" }).isErr(),
    ).toBe(true);
  });
  test("command receipts deduplicate and conflict; generation fences stale inputs", () => {
    const { store } = fixture();
    const thread = store.createThread("alice", { commandId: "new" }).unwrap();
    expect(store.createThread("alice", { commandId: "new" }).unwrap().id).toBe(thread.id);
    const receipt = store.acceptInput("alice", prompt(thread.id, "send")).unwrap();
    expect(store.acceptInput("alice", prompt(thread.id, "send")).unwrap()).toEqual(receipt);
    expect(store.acceptInput("alice", prompt(thread.id, "send", "Different")).isErr()).toBe(true);
    expect(store.acceptInput("alice", prompt(thread.id, "stale", "x", 4)).isErr()).toBe(true);
  });
  test("pending uploads survive acceptance and cancellation prevents late admission", () => {
    const { store } = fixture();
    const thread = store.createThread("alice", { commandId: "new" }).unwrap();
    const upload = store
      .reserveUpload("alice", {
        threadId: thread.id,
        filename: "large.bin",
        mediaType: "application/octet-stream",
        size: 2 ** 28,
      })
      .unwrap();
    const receipt = store
      .acceptInput("alice", { ...prompt(thread.id, "send"), attachmentIds: [upload.id] })
      .unwrap();
    expect(receipt.state).toBe("uploading");
    expect(store.prepareInput(receipt.inputId).unwrap()).toBeNull();
    store.cancelRun("alice", thread.id).unwrap();
    expect(store.claimUpload("alice", upload.id).isErr()).toBe(true);
    expect(
      store
        .settleUpload(upload.id, {
          attempt: upload.attempt,
          historyGeneration: 0,
          state: "ready",
          resourceUri: "resource://upload",
        })
        .isErr(),
    ).toBe(true);
    expect(store.prepareInput(receipt.inputId).unwrap()).toBeNull();
  });
  test("ready input pins starter authority and admitted retry preserves identity", () => {
    const { store } = fixture();
    const thread = store.createThread("bob", { commandId: "new" }).unwrap();
    const receipt = store.acceptInput("bob", prompt(thread.id, "send")).unwrap();
    const ready = store.prepareInput(receipt.inputId).unwrap()!;
    expect(ready.pinnedToolMode).toBe("restricted");
    store.settleInput(ready.id, "admitted").unwrap();
    store.setToolMode("owner", "bob", "full").unwrap();
    expect(store.prepareInput(ready.id).unwrap()?.pinnedToolMode).toBe("restricted");
  });
  test("projection failure rolls back changed record and receipt", () => {
    const { store } = fixture();
    const thread = store.createThread("alice", { commandId: "new" }).unwrap();
    const receipt = store.acceptInput("alice", prompt(thread.id, "send")).unwrap();
    const before = store.getThreadRecord(thread.id).unwrap().revision;
    expect(
      store
        .projectTurn(thread.id, 0, "event1", receipt.turnId!, () =>
          Result.err(nativeFailure("invalid", "No")),
        )
        .isErr(),
    ).toBe(true);
    expect(store.getThreadRecord(thread.id).unwrap().revision).toBe(before);
    const apply = () =>
      store.projectTurn(thread.id, 0, "event1", receipt.turnId!, (slot) =>
        Result.ok({ slot, changes: [] }),
      );
    apply().unwrap();
    apply().unwrap();
    expect(store.getThreadRecord(thread.id).unwrap().revision).toBe(before + 1);
  });
  test("late output of an earlier run stays out, also before the newer runs have any", () => {
    const { store } = fixture();
    const thread = store.createThread("alice", { commandId: "new" }).unwrap();
    const receipt = store.acceptInput("alice", prompt(thread.id, "send")).unwrap();
    const { requestId } = store.prepareInput(receipt.inputId).unwrap()!;
    store.settleInput(receipt.inputId, "admitted").unwrap();
    const begin = () => store.beginOutputAttempt(requestId).unwrap();
    const project = (attempt: ReturnType<typeof begin>, eventId: string) => {
      const revision = () => store.getThreadRecord(thread.id).unwrap().revision;
      const before = revision();
      store
        .projectTurn(
          thread.id,
          0,
          eventId,
          attempt.turnId,
          (slot) => Result.ok({ slot, changes: [] }),
          { requestId, attemptId: attempt.attemptId, run: attempt.run },
        )
        .unwrap();
      return revision() > before;
    };
    const ended = begin();
    const successor = begin();
    // Both have started, but the bus has no output of them yet.
    const [, newest] = [begin(), begin()];
    expect(project(successor, "successor")).toBe(true);
    expect(project(ended, "late")).toBe(false);
    expect(project(newest, "newest")).toBe(true);
    expect(project(successor, "late-successor")).toBe(false);
  });
  test("rewind removes suffix, preserves prefix canonical pointer, fences late output", () => {
    const { store } = fixture();
    const thread = store.createThread("alice", { commandId: "new" }).unwrap();
    const a = store.acceptInput("alice", prompt(thread.id, "a")).unwrap();
    store.prepareInput(a.inputId).unwrap();
    store.settleInput(a.inputId, "admitted").unwrap();
    store.markInputCompleted(a.inputId).unwrap();
    const b = store.acceptInput("alice", prompt(thread.id, "b", "second")).unwrap();
    const current = store.getThreadRecord(thread.id).unwrap();
    const result = store
      .beginRewind("alice", {
        threadId: thread.id,
        commandId: "rewind",
        turnId: b.turnId!,
        historyGeneration: 0,
        revision: current.revision,
      })
      .unwrap();
    expect(result.text).toBe("second");
    expect(store.getLatestCanonicalRequestId(thread.id).unwrap()).toBe(
      store.getInput(a.inputId).unwrap().requestId,
    );
    expect(
      store
        .appendMessage(thread.id, 0, b.turnId!, { id: "late", role: "assistant", parts: [] })
        .isErr(),
    ).toBe(true);
    expect(store.acceptInput("alice", prompt(thread.id, "post-rewind", "x", 1)).isErr()).toBe(true);
    store.finishMutation(thread.id, 1).unwrap();
    expect(store.acceptInput("alice", prompt(thread.id, "post-rewind", "x", 1)).isOk()).toBe(true);
  });
  test("rewind keeps output on its way to a kept turn and refuses that of a discarded one", () => {
    const { store } = fixture();
    const thread = store.createThread("alice", { commandId: "new" }).unwrap();
    const run = (commandId: string) => {
      const { inputId } = store.acceptInput("alice", prompt(thread.id, commandId)).unwrap();
      const input = store.prepareInput(inputId).unwrap()!;
      store.settleInput(inputId, "admitted").unwrap();
      const attempt = store.beginOutputAttempt(input.requestId).unwrap();
      store.markInputCompleted(inputId).unwrap();
      store.setActiveRun(thread.id, 0).unwrap();
      return attempt;
    };
    const kept = run("kept");
    const discarded = run("discarded");
    const complete = ({ turnId, generation }: typeof kept) =>
      store
        .projectTurn(thread.id, generation, `end-${turnId}`, turnId, (slot) =>
          Result.ok({ slot: { ...slot, state: "complete" }, changes: [] }),
        )
        .match({ ok: () => "projected", err: (error) => error.message });

    const { revision } = store.getThreadRecord(thread.id).unwrap();
    store
      .beginRewind("alice", {
        threadId: thread.id,
        commandId: "rewind",
        turnId: discarded.turnId,
        historyGeneration: 0,
        revision,
      })
      .unwrap();
    expect(complete(discarded)).toBe("Output belongs to discarded history");
    expect(complete(kept)).toBe("projected");
    store.finishMutation(thread.id, 1).unwrap();

    expect(complete(discarded)).toBe("Output belongs to discarded history");
    const reply = store.sync("alice", thread.id).unwrap();
    expect(reply.kind === "window" && reply.slots).toMatchObject([
      { turnId: kept.turnId, state: "complete" },
    ]);
  });
  test("latest window uses deferred history and unchanged cursor stays tiny after pruning", () => {
    const { store, db } = fixture();
    const thread = store.createThread("alice", { commandId: "new" }).unwrap();
    for (let i = 0; i < 12; i++) {
      const input = store.acceptInput("alice", prompt(thread.id, `send${i}`)).unwrap();
      store.prepareInput(input.inputId).unwrap();
      store.settleInput(input.inputId, "admitted").unwrap();
      store.markInputCompleted(input.inputId).unwrap();
    }
    const reply = store.sync("alice", thread.id).unwrap();
    expect(reply.kind).toBe("window");
    if (reply.kind !== "window") return;
    expect(reply.slots).toHaveLength(6);
    expect(reply.slots[0]?.kind).toBe("deferred");
    db.run("DELETE FROM native_changes");
    const same = store.sync("alice", thread.id, reply.checkpoint).unwrap();
    expect(same.kind).toBe("unchanged");
    expect(JSON.stringify(same).length).toBeLessThan(1024);
  });
});

describe("native store replay durability", () => {
  test.each([WINDOW_BYTES - 1, WINDOW_BYTES])(
    "the first turn's message budget excludes its wrapper at %i bytes",
    (target) => {
      const { store } = fixture();
      const thread = store.createThread("alice", { commandId: "new" }).unwrap();
      const { turnId } = store.acceptInput("alice", prompt(thread.id, "send")).unwrap();
      const tail = { type: "text" as const, text: "" };
      const answer: DisplayMessage = {
        id: "answer",
        role: "assistant",
        parts: [{ type: "text", text: "漢".repeat(60_000) }, tail],
      };
      const messages = [...store.getTurnMessages(turnId!).unwrap(), answer].map(
        (message, position) => ({
          ...message,
          metadata: { ...message.metadata, position },
        }),
      );
      tail.text = "z".repeat(target - Buffer.byteLength(JSON.stringify(messages)));
      store.appendMessage(thread.id, 0, turnId!, answer).unwrap();
      const reply = store.sync("alice", thread.id).unwrap();
      if (reply.kind !== "window") throw new Error("Expected a window");
      const slot = reply.slots[0];
      if (slot?.kind !== "ready") throw new Error("Expected the latest turn");
      expect(slot.partsCursor).toBe(target < WINDOW_BYTES ? undefined : "p_1_1");
      expect(slot.messages.at(-1)?.parts).toEqual(
        target < WINDOW_BYTES ? answer.parts : answer.parts.slice(0, 1),
      );
      store.close();
    },
  );

  test("replays 64 revisions and falls back to the window at 65", () => {
    const { store } = fixture();
    const thread = store.createThread("alice", { commandId: "new" }).unwrap();
    const initial = store.sync("alice", thread.id).unwrap().checkpoint;
    for (let i = 0; i < 64; i++) store.setActiveRun(thread.id, 0, `run_${i}`).unwrap();
    const delta = store.sync("alice", thread.id, initial).unwrap();
    expect(delta.kind).toBe("delta");
    store.setActiveRun(thread.id, 0).unwrap();
    expect(store.sync("alice", thread.id, initial).unwrap().kind).toBe("window");
    expect(store.sync("alice", thread.id, delta.checkpoint).unwrap().kind).toBe("delta");
    store.close();
  });

  test("counts UTF-8 bytes for the replay limit and resumes after a reset", () => {
    const { store, db } = fixture();
    const thread = store.createThread("alice", { commandId: "new" }).unwrap();
    const input = store.acceptInput("alice", prompt(thread.id, "send")).unwrap();
    const initial = store.sync("alice", thread.id).unwrap().checkpoint;
    const append = (id: string, text: string) =>
      store
        .appendMessage(thread.id, 0, input.turnId!, {
          id,
          role: "assistant",
          parts: [
            { type: "text", text },
            { type: "text", text },
          ],
        })
        .unwrap();
    append("latin", "a".repeat(40_000));
    const latin = store.sync("alice", thread.id, initial).unwrap();
    expect(latin.kind).toBe("delta");
    append("unicode", "漢".repeat(40_000));
    const reset = store.sync("alice", thread.id, latin.checkpoint).unwrap();
    expect(reset.kind).toBe("window");
    append("after", "🪻");
    expect(store.sync("alice", thread.id, initial).unwrap().kind).toBe("window");
    expect(store.sync("alice", thread.id, reset.checkpoint).unwrap().kind).toBe("delta");
    const wrongSizes = db
      .query("SELECT revision FROM native_changes WHERE byte_size<>length(CAST(data_json AS BLOB))")
      .all();
    expect(wrongSizes).toEqual([]);
    store.close();
  });

  test("replays only appended text metadata and validates persisted replay", () => {
    const { store } = fixture();
    const thread = store.createThread("alice", { commandId: "new" }).unwrap();
    const receipt = store.acceptInput("alice", prompt(thread.id, "input")).unwrap();
    store
      .appendMessage(thread.id, 0, receipt.turnId!, {
        id: "reply",
        role: "assistant",
        parts: [{ type: "text", text: "old" }],
      })
      .unwrap();
    const before = store.sync("alice", thread.id).unwrap().checkpoint;
    store
      .projectTurn(thread.id, 0, "chunk", receipt.turnId!, (slot) =>
        Result.ok({
          slot: {
            ...slot,
            messages: slot.messages.map((message) =>
              message.id === "reply"
                ? { ...message, parts: [{ type: "text", text: "old new" }] }
                : message,
            ),
          },
          changes: [
            {
              kind: "append-text",
              turnId: slot.turnId,
              position: slot.position,
              messageId: "reply",
              partIndex: 0,
              text: " new",
            },
          ],
        }),
      )
      .unwrap();
    const reply = store.sync("alice", thread.id, before).unwrap();
    expect(reply.kind).toBe("delta");
    expect(JSON.stringify(reply)).not.toContain('"old"');
    expect(JSON.stringify(reply)).toContain('" new"');
  });

  test("checkpoint for another thread cannot return unchanged", () => {
    const { store } = fixture();
    const a = store.createThread("alice", { commandId: "a" }).unwrap();
    const b = store.createThread("alice", { commandId: "b" }).unwrap();
    const checkpoint = store.sync("alice", a.id).unwrap().checkpoint;
    expect(store.sync("alice", b.id, checkpoint).unwrap().kind).toBe("window");
  });
  test("persisted corrupt input fails rather than silently skipping work", () => {
    const { store, db } = fixture();
    const thread = store.createThread("alice", { commandId: "new" }).unwrap();
    const receipt = store.acceptInput("alice", prompt(thread.id, "input")).unwrap();
    // Simulate on-disk corruption beyond the expression indexes' write-time JSON validation.
    for (const name of [
      "native_input_request",
      "native_input_delivery",
      "native_input_created",
      "native_input_turn",
      "native_pending_inputs",
    ])
      db.exec(`DROP INDEX ${name}`);
    db.query("UPDATE native_records SET data_json='{' WHERE kind='input' AND id=?").run(
      receipt.inputId,
    );
    expect(store.listPendingInputs(thread.id).isErr()).toBe(true);
  });
  test("an input that does not decode keeps its place before later work of its thread only", () => {
    const { store, db } = fixture();
    const create = (commandId: string) => store.createThread("alice", { commandId }).unwrap().id;
    const accept = (threadId: string, commandId: string) =>
      store.acceptInput("alice", prompt(threadId, commandId)).unwrap().inputId;
    const send = (threadId: string, requestId: string) => {
      const parts = [{ type: "text" as const, text: requestId }];
      store
        .queueSurfaceSend(
          "alice",
          threadId,
          requestId,
          { id: requestId, role: "assistant", parts },
          false,
        )
        .unwrap();
      store.settleSurfaceSends(requestId).unwrap();
    };
    const broken = create("broken");
    db.query(
      "UPDATE native_records SET data_json=json_set(data_json,'$.value.text',7) WHERE kind='input' AND id=?",
    ).run(accept(broken, "unreadable"));
    send(broken, "blocked");
    send(create("other"), "delivered");

    expect(store.prepareInput(accept(broken, "later")).unwrap()).toBeNull();
    expect(store.prepareInput(accept(create("third"), "free")).unwrap()).not.toBeNull();
    expect(store.deliverSurfaceSends().unwrap().requestIds).toEqual(["delivered"]);
  });
  test("a prompt sent right after a run ends waits behind the steer that run never got", () => {
    const { store } = fixture();
    const thread = store.createThread("alice", { commandId: "new" }).unwrap();
    const first = store.acceptInput("alice", prompt(thread.id, "first")).unwrap();
    const { requestId } = store.prepareInput(first.inputId).unwrap()!;
    store.settleInput(first.inputId, "admitted").unwrap();
    store.setActiveRun(thread.id, 0, requestId).unwrap();
    const steer = store
      .acceptInput("alice", { ...prompt(thread.id, "steer"), mode: "steer" })
      .unwrap();
    store.markInputCompleted(first.inputId).unwrap();
    store.setActiveRun(thread.id, 0, undefined).unwrap();

    const later = store.acceptInput("alice", prompt(thread.id, "later")).unwrap();
    expect(later.turnId).toBeUndefined();
    expect(store.prepareInput(later.inputId).unwrap()).toBeNull();
    expect(store.prepareInput(steer.inputId).unwrap()).toMatchObject({
      mode: "followup",
      state: "queued",
    });
  });
  test("an admitted input that fails releases its run in the same step", () => {
    const { store } = fixture();
    const thread = store.createThread("alice", { commandId: "new" }).unwrap();
    const receipt = store.acceptInput("alice", prompt(thread.id, "input")).unwrap();
    const { requestId } = store.prepareInput(receipt.inputId).unwrap()!;
    store.settleInput(receipt.inputId, "admitted").unwrap();
    store.setActiveRun(thread.id, 0, requestId).unwrap();
    store.settleInput(receipt.inputId, "failed").unwrap();
    expect(store.getThreadRecord(thread.id).unwrap().activeRunId).toBeUndefined();
  });
  test("revision and receipt recover from a reopened disk database", () => {
    const path = `/tmp/lilac-native-store-${crypto.randomUUID()}.sqlite`;
    const db = new Database(path);
    const store = new NativeStore(db);
    store.initialize().unwrap();
    store
      .upsertUser({
        id: "owner",
        providerId: "local",
        displayName: "Owner",
        role: "owner",
        toolMode: "full",
      })
      .unwrap();
    const thread = store.createThread("owner", { commandId: "new" }).unwrap();
    const receipt = store.acceptInput("owner", prompt(thread.id, "input")).unwrap();
    const checkpoint = store.sync("owner", thread.id).unwrap().checkpoint;
    store.close();
    const reopened = new NativeStore(new Database(path));
    reopened.initialize().unwrap();
    expect(reopened.acceptInput("owner", prompt(thread.id, "input")).unwrap()).toEqual(receipt);
    expect(reopened.sync("owner", thread.id, checkpoint).unwrap().kind).toBe("unchanged");
    reopened.close();
    return Bun.file(path).delete();
  });
});

test("a refused write returns an error and stores nothing of its command", () => {
  const { store, db } = fixture();
  const thread = store.createThread("owner", { commandId: "new" }).unwrap();
  const records = () => db.query("SELECT kind, id, data_json FROM native_records").all();
  const before = records();
  db.run(
    "CREATE TRIGGER refuse BEFORE INSERT ON native_records WHEN NEW.kind='input' BEGIN SELECT RAISE(ABORT, 'database is full'); END",
  );
  expect(store.acceptInput("owner", prompt(thread.id, "input"))).toMatchObject({
    status: "error",
    error: { code: "sqlite" },
  });
  expect(records()).toEqual(before);
  db.run("DROP TRIGGER refuse");
  expect(store.acceptInput("owner", prompt(thread.id, "input")).isOk()).toBe(true);
  db.close();
});

type Read = (store: NativeStore, threadId: string) => Result<unknown, unknown>;
// `getUser` and `getThreadRecord` come first where access is checked, and only the grant is read after them.
const READS: readonly [method: string, table: string, read: Read][] = [
  ["findAgentStream", "native_records", (store) => store.findAgentStream("run")],
  ["agentStreamMessages", "native_records", (store) => store.agentStreamMessages("run")],
  ["getDisplayThread", "native_records", (store, id) => store.getDisplayThread(id)],
  ["hasCommand", "native_records", (store) => store.hasCommand("owner", "new")],
  ["getTitleGeneration", "native_records", (store, id) => store.getTitleGeneration(id)],
  ["authorizeThread", "native_grants", (store, id) => store.authorizeThread("owner", id)],
  ["notificationOrigin", "native_grants", (store, id) => store.notificationOrigin("owner", id)],
  [
    "notificationContent",
    "native_records",
    (store, id) => {
      spyOn(store, "getThread").mockReturnValue(Result.ok({ id } as NativeThread));
      return store.notificationContent("owner", id);
    },
  ],
  ["listPendingQuestions", "native_grants", (store, id) => store.listPendingQuestions("owner", id)],
  [
    "authorizeQuestionReply",
    "native_grants",
    (store, id) =>
      store.authorizeQuestionReply("owner", id, 0, { messageId: "question", token: "a" }),
  ],
  [
    "readPendingSecretRequest",
    "native_grants",
    (store, id) => store.readPendingSecretRequest("owner", id, "secret"),
  ],
];

test.each(READS)("a failed read of %s returns an error", (_method, table, read) => {
  const { store, db } = fixture();
  const thread = store.createThread("owner", { commandId: "new" }).unwrap();
  db.run(`ALTER TABLE ${table} RENAME TO unreadable`);
  const caller = Result.gen(function* () {
    return Result.ok(yield* read(store, thread.id));
  });
  expect(caller).toMatchObject({ status: "error", error: { code: "sqlite" } });
  db.close();
});

test("only a failure that can pass is temporary", () => {
  const { store, db } = fixture();
  const thread = store.createThread("owner", { commandId: "new" }).unwrap();
  const input = { ...prompt(thread.id, "input"), text: "x".repeat(50_000) };
  db.run("PRAGMA max_page_count = 1");
  expect(store.acceptInput("owner", input)).toMatchObject({
    status: "error",
    error: { code: "sqlite", temporary: true },
  });
  db.run("PRAGMA max_page_count = 100000");
  db.run(
    "CREATE TRIGGER refuse BEFORE INSERT ON native_records BEGIN SELECT RAISE(ABORT, 'refused'); END",
  );
  expect(store.acceptInput("owner", input)).toMatchObject({
    status: "error",
    error: { code: "sqlite", temporary: false },
  });
  db.run("DROP TRIGGER refuse");
  expect(store.acceptInput("owner", input).isOk()).toBe(true);
  db.close();
});

test("completed deletion removes native payloads while keeping fencing and idempotency receipts", () => {
  const path = `/tmp/lilac-native-delete-${crypto.randomUUID()}.sqlite`;
  const { store, db } = fixture(new Database(path));
  const thread = store
    .createThread("alice", { commandId: "create", title: "private title" })
    .unwrap();
  const upload = store
    .reserveUpload("alice", {
      threadId: thread.id,
      filename: "private file.txt",
      mediaType: "text/plain",
      size: 2,
    })
    .unwrap();
  const receipt = store
    .acceptInput("alice", {
      ...prompt(thread.id, "input", "private prompt"),
      attachmentIds: [upload.id],
    })
    .unwrap();
  store.registerPublishedPath("alice", thread.id, "/private/path").unwrap();
  store
    .appendMessage(thread.id, 0, receipt.turnId!, {
      id: "response",
      role: "assistant",
      parts: [{ type: "text", text: "private response" }],
    })
    .unwrap();
  const checkpoint = store.sync("alice", thread.id).unwrap().checkpoint;
  const deleted = store
    .deleteThread("alice", { threadId: thread.id, commandId: "delete" })
    .unwrap();
  expect(store.getInput(receipt.inputId).unwrap().text).toBe("private prompt");
  store.finishMutation(thread.id, deleted.historyGeneration!).unwrap();
  const persisted = db
    .query<{ data_json: string }, [string]>(
      "SELECT data_json FROM native_records WHERE thread_id=?",
    )
    .all(thread.id)
    .map((row) => row.data_json)
    .join("\n");
  expect(persisted).not.toContain("private");
  expect(store.getUpload(upload.id).isErr()).toBe(true);
  expect(store.getInput(receipt.inputId).unwrap().state).toBe("canceled");
  expect(store.sync("alice", thread.id, checkpoint).isErr()).toBe(true);
  expect(
    store.deleteThread("alice", { threadId: thread.id, commandId: "delete" }).unwrap(),
  ).toEqual(deleted);
  expect(
    store
      .appendMessage(thread.id, 0, receipt.turnId!, { id: "late", role: "assistant", parts: [] })
      .isErr(),
  ).toBe(true);
  store.finishMutation(thread.id, deleted.historyGeneration!).unwrap();
  store.close();
  const reopened = new NativeStore(new Database(path));
  reopened.initialize().unwrap();
  expect(reopened.sync("alice", thread.id, checkpoint).isErr()).toBe(true);
  expect(reopened.getInput(receipt.inputId).unwrap().text).toBe("");
  expect(
    reopened.deleteThread("alice", { threadId: thread.id, commandId: "delete" }).unwrap(),
  ).toEqual(deleted);
  reopened.close();
  return Bun.file(path).delete();
});

test("input receipt lookup settles retry before catalog validation and rejects conflicting content", () => {
  const { store } = fixture();
  const thread = store.createThread("alice", { commandId: "create" }).unwrap();
  const input = prompt(thread.id, "input", "same");
  expect(store.lookupInputReceipt("alice", input).unwrap()).toBeNull();
  const accepted = store.acceptInput("alice", input).unwrap();
  expect(store.lookupInputReceipt("alice", input).unwrap()).toEqual(accepted);
  expect(store.lookupInputReceipt("alice", { ...input, text: "different" }).isErr()).toBe(true);
});

test("single request membership follows the canonical list through cancellation and deletion", () => {
  const { store } = fixture();
  const thread = store.createThread("alice", { commandId: "thread" }).unwrap();
  const other = store.createThread("alice", { commandId: "other" }).unwrap();
  const receipt = store.acceptInput("alice", prompt(thread.id, "input")).unwrap();
  const input = store.prepareInput(receipt.inputId).unwrap()!;
  const check = (expected: boolean) => {
    expect(store.hasCanonicalRequest(thread.id, input.requestId).unwrap()).toBe(expected);
    expect(store.listCanonicalRequestIds(thread.id).unwrap().includes(input.requestId)).toBe(
      expected,
    );
    expect(store.hasCanonicalRequest(other.id, input.requestId).unwrap()).toBe(false);
  };
  check(false);
  store.settleInput(input.id, "admitted").unwrap();
  check(true);
  store.settleInput(input.id, "canceled").unwrap();
  check(true);
  store.deleteThread("alice", { threadId: thread.id, commandId: "delete" }).unwrap();
  check(false);
});

test("canonical membership checks validate the matching stored input", () => {
  const { store, db } = fixture();
  const thread = store.createThread("alice", { commandId: "thread" }).unwrap();
  const receipt = store.acceptInput("alice", prompt(thread.id, "input")).unwrap();
  const input = store.prepareInput(receipt.inputId).unwrap()!;
  store.settleInput(input.id, "admitted").unwrap();
  db.run("UPDATE native_records SET format_version=99 WHERE kind='input' AND id=?", [input.id]);
  expect(store.listCanonicalRequestIds(thread.id).isErr()).toBe(true);
  expect(store.hasCanonicalRequest(thread.id, input.requestId).isErr()).toBe(true);
  expect(store.hasCanonicalRequest(thread.id, "unrelated").unwrap()).toBe(false);
  store.close();
});

test("canonical history boundary pins once on admitted current-generation inputs", () => {
  const { store } = fixture();
  const thread = store.createThread("alice", { commandId: "thread" }).unwrap();
  const first = store.acceptInput("alice", prompt(thread.id, "first")).unwrap();
  const firstInput = store.getInput(first.inputId).unwrap();
  expect(store.setInputCanonicalHistoryStart(first.inputId, firstInput.requestId).isErr()).toBe(
    true,
  );
  store.prepareInput(first.inputId).unwrap();
  store.settleInput(first.inputId, "admitted").unwrap();
  store.setInputCanonicalHistoryStart(first.inputId, firstInput.requestId).unwrap();
  store.setInputCanonicalHistoryStart(first.inputId, firstInput.requestId).unwrap();
  store.markInputCompleted(first.inputId).unwrap();
  const second = store.acceptInput("alice", prompt(thread.id, "second")).unwrap();
  const secondInput = store.prepareInput(second.inputId).unwrap()!;
  store.settleInput(second.inputId, "admitted").unwrap();
  store.setInputCanonicalHistoryStart(second.inputId, firstInput.requestId).unwrap();
  expect(store.getInput(second.inputId).unwrap().canonicalHistoryStartRequestId).toBe(
    firstInput.requestId,
  );
  expect(store.setInputCanonicalHistoryStart(second.inputId, secondInput.requestId).isErr()).toBe(
    true,
  );
  const current = store.getThreadRecord(thread.id).unwrap();
  store
    .beginRewind("alice", {
      threadId: thread.id,
      commandId: "rewind",
      turnId: secondInput.turnId!,
      historyGeneration: 0,
      revision: current.revision,
    })
    .unwrap();
  expect(store.setInputCanonicalHistoryStart(second.inputId, firstInput.requestId).isErr()).toBe(
    true,
  );
});

test("DM is unique per user, private, permanent, and outside ordinary queues", () => {
  const { store } = fixture();
  const dm = store.ensureDirectThread("alice").unwrap();
  expect(store.ensureDirectThread("alice").unwrap().id).toBe(dm.id);
  expect(store.ensureDirectThread("bob").unwrap().id).not.toBe(dm.id);
  expect(store.getThread("owner", dm.id).isErr()).toBe(true);
  expect(store.getThread("bob", dm.id).isErr()).toBe(true);
  expect(dm.capabilities).toEqual({ read: true, edit: true, share: false });
  expect(store.deleteThread("alice", { threadId: dm.id, commandId: "delete" }).isErr()).toBe(true);
  expect(
    store.updateThread("alice", { threadId: dm.id, commandId: "archive", archived: true }).isErr(),
  ).toBe(true);
  expect(
    store.shareThread("owner", { threadId: dm.id, userId: "bob", grant: "read" }).isErr(),
  ).toBe(true);
  const turn = store.acceptInput("alice", prompt(dm.id, "send")).unwrap();
  expect(
    store
      .beginRewind("alice", {
        threadId: dm.id,
        commandId: "rewind",
        turnId: turn.turnId!,
        historyGeneration: 0,
        revision: store.getThread("alice", dm.id).unwrap().revision,
      })
      .isErr(),
  ).toBe(true);
  expect(store.listExpiredThreadIds(Number.MAX_SAFE_INTEGER).unwrap()).not.toContain(dm.id);
  expect(store.listThreads("alice").unwrap()).toEqual([]);
  expect(store.listSidebar("alice", { section: "active" }).unwrap().items).toEqual([]);
  expect(store.moveSidebarThread("alice", { threadId: dm.id, section: "pinned" }).isErr()).toBe(
    true,
  );
  store.close();
});

test("DM title follows the agent name without counting as activity", () => {
  const { store } = fixture();
  const dm = store.ensureDirectThread("alice").unwrap();
  expect(dm.title).toBe("lilac DM");
  store.setAgentIdentity("owner", { displayName: "Garden" }).unwrap();
  const renamed = store.ensureDirectThread("alice").unwrap();
  expect(renamed).toEqual({ ...dm, title: "Garden DM" });
  expect(store.getThread("alice", dm.id).unwrap().title).toBe("Garden DM");
  store.close();
});

test("DM summary previews its latest text message", () => {
  const { store } = fixture();
  const dm = store.ensureDirectThread("alice").unwrap();
  expect(dm.preview).toBeUndefined();
  const turn = store.acceptInput("alice", prompt(dm.id, "send", "Plan the\n\nlaunch")).unwrap();
  expect(store.getThread("alice", dm.id).unwrap().preview).toEqual({
    role: "user",
    text: "Plan the launch",
  });
  store
    .appendMessage(dm.id, 0, turn.turnId!, {
      id: "reply",
      role: "assistant",
      parts: [
        { type: "text", text: "Draft" },
        { type: "text", text: "x".repeat(200) },
      ],
    })
    .unwrap();
  expect(store.getThread("alice", dm.id).unwrap().preview).toEqual({
    role: "assistant",
    text: `Draft ${"x".repeat(154)}`,
  });
  store
    .appendMessage(dm.id, 0, turn.turnId!, {
      id: "unicode",
      role: "assistant",
      parts: [{ type: "text", text: ` \n${"🪻".repeat(159)}\t 漢字` }],
    })
    .unwrap();
  expect(store.getThread("alice", dm.id).unwrap().preview?.text).toBe(`${"🪻".repeat(159)} `);
  const thread = store.createThread("alice", { commandId: "create" }).unwrap();
  store.acceptInput("alice", prompt(thread.id, "ordinary")).unwrap();
  expect(store.getThread("alice", thread.id).unwrap().preview).toBeUndefined();
  store.close();
});

test("DM watchers share a preview read but receive separate objects", () => {
  const { store, db } = fixture();
  const dm = store.ensureDirectThread("alice").unwrap();
  store.acceptInput("alice", prompt(dm.id, "send", "Private")).unwrap();
  const checkpoint = store.getCheckpoint("alice", dm.id).unwrap();
  using queries = spyOn(db, "query");
  const first = store.getThread("alice", dm.id).unwrap().preview;
  expect(first).toEqual({ role: "user", text: "Private" });
  expect(store.getThread("bob", dm.id).isErr()).toBe(true);
  const next = store.getThreadUpdate("alice", dm.id, checkpoint).unwrap().summary.preview;
  expect(next).toEqual(first);
  expect(next).not.toBe(first);
  expect(queries.mock.calls.filter(([sql]) => sql.includes(" AS parts"))).toHaveLength(1);
  store.close();
});

test("DM preview uses later parts until the first has 160 visible characters", () => {
  const { store } = fixture();
  const dm = store.ensureDirectThread("alice").unwrap();
  const turn = store.acceptInput("alice", prompt(dm.id, "send")).unwrap();
  function reply(count: number) {
    store
      .appendMessage(dm.id, 0, turn.turnId!, {
        id: `answer-${count}`,
        role: "assistant",
        parts: [
          { type: "text", text: ` \t${"🪻".repeat(count)}\n\n` },
          { type: "text", text: "  next" },
        ],
      })
      .unwrap();
    return store.getThread("alice", dm.id).unwrap().preview?.text;
  }
  expect(reply(158)).toBe(`${"🪻".repeat(158)} n`);
  expect(reply(159)).toBe(`${"🪻".repeat(159)} `);
  expect(reply(160)).toBe("🪻".repeat(160));
  store.close();
});

test("DM summary skips messages whose text is only whitespace", () => {
  const { store } = fixture();
  const dm = store.ensureDirectThread("alice").unwrap();
  const turn = store.acceptInput("alice", prompt(dm.id, "send", "Plan the launch")).unwrap();
  const whitespace = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code))
    .filter((character) => /\s/u.test(character))
    .join("");
  for (const [index, text] of ["\n\n", whitespace].entries())
    store
      .appendMessage(dm.id, 0, turn.turnId!, {
        id: `blank-${index}`,
        role: "assistant",
        parts: [{ type: "text", text }],
      })
      .unwrap();
  const summary = store.getThread("alice", dm.id).unwrap();
  expect(summary.preview).toEqual({ role: "user", text: "Plan the launch" });
  expect(nativeThreadSchema.safeParse(summary).success).toBe(true);
  store.close();
});

test("unscoped search keeps another user's DM private from owners", () => {
  const { store, db } = fixture();
  const dm = store.ensureDirectThread("alice").unwrap();
  store.acceptInput("alice", prompt(dm.id, "secret", "distinctive private message")).unwrap();
  const search = new NativeSearchStore({ db, store });
  expect(search.searchMessages("alice", { query: "distinctive", limit: 10 }).unwrap()).toHaveLength(
    1,
  );
  expect(search.searchMessages("owner", { query: "distinctive", limit: 10 }).unwrap()).toEqual([]);
  expect(search.searchMessages("bob", { query: "distinctive", limit: 10 }).unwrap()).toEqual([]);
  store.close();
});

describe("deferred surface sends", () => {
  function setup() {
    const { store, db } = fixture();
    const thread = store.createThread("owner", { commandId: "deferred" }).unwrap();
    const send = (request: string, id: string, silent = false) =>
      store
        .queueSurfaceSend(
          "owner",
          thread.id,
          request,
          {
            id,
            role: "assistant",
            metadata: { authorId: "lilac", createdAt: 1000, phase: "final" },
            parts: [{ type: "text", text: id }],
          },
          silent,
        )
        .unwrap();
    const texts = () =>
      db
        .query<{ text: string }, [string]>(
          "SELECT json_extract(p.value,'$.text') AS text FROM native_records r, json_each(r.data_json,'$.value.messages') m, json_each(m.value,'$.parts') p WHERE r.kind='turn' AND r.thread_id=? AND json_extract(p.value,'$.type')='text' ORDER BY r.position,m.key,p.key",
        )
        .all(thread.id)
        .map((row) => row.text);
    return { store, db, thread, send, texts };
  }

  test("settled groups preserve first-send order, survive reopen, and deliver once", () => {
    const f = setup();
    f.send("A", "A-1");
    f.send("B", "B-2");
    f.send("A", "A-3");
    expect(f.texts()).toEqual([]);
    f.store.settleSurfaceSends("B").unwrap();
    expect(f.store.deliverSurfaceSends().unwrap().notifications).toEqual([]);
    expect(f.texts()).toEqual([]);
    const reopened = new NativeStore(f.db);
    reopened.initialize().unwrap();
    reopened.settleSurfaceSends("A").unwrap();
    expect(reopened.deliverSurfaceSends().unwrap().notifications).toEqual([f.thread.id]);
    expect(f.texts()).toEqual(["A-1", "A-3", "B-2"]);
    reopened.settleSurfaceSends("A").unwrap();
    expect(reopened.deliverSurfaceSends().unwrap().notifications).toEqual([]);
    expect(f.texts()).toEqual(["A-1", "A-3", "B-2"]);
    expect(reopened.listProjectedMessageLinks("A").unwrap()).toEqual([
      { requestId: "A", threadId: f.thread.id, messageIds: ["A-1", "A-3"] },
    ]);
    f.db.close();
  });

  test("pending user work blocks delivery; canceled work releases silent messages", () => {
    const f = setup();
    f.store.acceptInput("owner", prompt(f.thread.id, "user")).unwrap();
    f.send("A", "A-1", true);
    f.store.settleSurfaceSends("A").unwrap();
    expect(f.store.deliverSurfaceSends().unwrap().notifications).toEqual([]);
    expect(f.texts()).not.toContain("A-1");
    f.store.cancelRun("owner", f.thread.id).unwrap();
    expect(f.store.deliverSurfaceSends().unwrap().notifications).toEqual([]);
    expect(f.texts()).toContain("A-1");
    f.db.close();
  });

  test("deleting a destination removes open and settled groups", () => {
    const f = setup();
    f.send("A", "A-1");
    f.send("B", "B-2");
    f.store.settleSurfaceSends("B").unwrap();
    f.store.deleteThread("owner", { threadId: f.thread.id, commandId: "delete" }).unwrap();
    expect(f.db.query("SELECT id FROM native_records WHERE kind='send-group'").all()).toEqual([]);
    f.store.settleSurfaceSends("A").unwrap();
    expect(f.store.deliverSurfaceSends().unwrap().notifications).toEqual([]);
    f.db.close();
  });

  test("a blocked destination does not hold up a different destination", () => {
    const f = setup();
    f.send("A", "A-1");
    const other = f.store.createThread("owner", { commandId: "other" }).unwrap();
    f.store
      .queueSurfaceSend(
        "owner",
        other.id,
        "B",
        { id: "B-1", role: "assistant", parts: [{ type: "text", text: "B-1" }] },
        false,
      )
      .unwrap();
    f.store.settleSurfaceSends("B").unwrap();
    expect(f.store.deliverSurfaceSends().unwrap().notifications).toEqual([other.id]);
    expect(f.texts()).toEqual([]);
    f.db.close();
  });

  function withFile(f: ReturnType<typeof setup>, threadId = f.thread.id) {
    const file = { threadId, filename: "a.txt", mediaType: "text/plain", size: 1 };
    const upload = f.store.reserveUpload("owner", file).unwrap();
    const { attempt, historyGeneration } = f.store.claimUpload("owner", upload.id).unwrap();
    f.store
      .settleUpload(upload.id, {
        attempt,
        historyGeneration,
        state: "ready",
        resourceUri: "resource://a",
      })
      .unwrap();
    const data = { resourceId: upload.id, name: "a.txt", mediaType: "text/plain", size: 1 };
    return {
      id: `with-${upload.id}`,
      role: "assistant" as const,
      parts: [
        { type: "text" as const, text: "with file" },
        {
          type: "data-resource" as const,
          id: upload.id,
          data: { ...data, state: "ready" as const },
        },
      ],
    };
  }

  function rewindFirstTurn(f: ReturnType<typeof setup>) {
    const { turnId } = f.store.acceptInput("owner", prompt(f.thread.id, "turn")).unwrap();
    const { historyGeneration, revision } = f.store.getThreadRecord(f.thread.id).unwrap();
    const target = { threadId: f.thread.id, turnId: turnId!, historyGeneration, revision };
    f.store.beginRewind("owner", { ...target, commandId: "rewind" }).unwrap();
    f.store.finishMutation(f.thread.id, historyGeneration + 1).unwrap();
  }

  test("a stored group that the store refuses is dropped whole and holds up no other send", () => {
    const f = setup();
    f.store.queueSurfaceSend("owner", f.thread.id, "A", withFile(f), false).unwrap();
    f.send("A", "A-2");
    rewindFirstTurn(f);
    f.db.run(
      "UPDATE native_records SET data_json=json_set(data_json,'$.value.historyGeneration',1) WHERE kind='send-group'",
    );
    f.send("B", "B-1");
    for (const request of ["A", "B"]) f.store.settleSurfaceSends(request).unwrap();

    expect(f.store.deliverSurfaceSends().unwrap().requestIds).toEqual(["B"]);
    expect(f.texts()).toEqual(["B-1"]);
    expect(f.store.listProjectedMessageLinks("A").unwrap()).toEqual([]);
    f.db.close();
  });

  test("a group stays queued when SQLite fails during its delivery", () => {
    const f = setup();
    f.send("A", "A-1");
    f.store.settleSurfaceSends("A").unwrap();
    const post = spyOn(f.store, "postMessage").mockReturnValueOnce(
      Result.err(nativeFailure("sqlite", "Disk is full")),
    );
    expect(f.store.deliverSurfaceSends().isErr()).toBe(true);
    expect(f.store.deliverSurfaceSends().unwrap().requestIds).toEqual(["A"]);
    expect(f.texts()).toEqual(["A-1"]);
    post.mockRestore();
    f.db.close();
  });

  test("a file from before a rewind cannot be queued after it", () => {
    const f = setup();
    const message = withFile(f);
    rewindFirstTurn(f);
    const queued = f.store.queueSurfaceSend("owner", f.thread.id, "A", message, false);
    expect(queued.match({ ok: () => undefined, err: (error) => error.message })).toBe(
      "Upload belongs to discarded history",
    );
    expect(f.db.query("SELECT id FROM native_records WHERE kind='send-group'").all()).toEqual([]);
    f.db.close();
  });

  test("a rewind drops the earlier sends of a request and keeps its later ones", () => {
    const f = setup();
    f.send("A", "before");
    rewindFirstTurn(f);
    f.send("A", "after");
    f.store.settleSurfaceSends("A").unwrap();
    expect(f.store.deliverSurfaceSends().unwrap().requestIds).toEqual(["A"]);
    expect(f.texts()).toEqual(["after"]);
    f.db.close();
  });
});

test("deferred posts use delivery time after the active reply finishes", () => {
  using db = new Database(":memory:");
  let now = 1000;
  const store = new NativeStore(db, () => now);
  store.initialize().unwrap();
  store
    .upsertUser({
      id: "owner",
      providerId: "owner",
      displayName: "Owner",
      role: "owner",
      toolMode: "full",
    })
    .unwrap();
  const thread = store.createThread("owner", { commandId: "thread" }).unwrap();
  store.setActiveRun(thread.id, 0, "active").unwrap();
  store
    .queueSurfaceSend(
      "owner",
      thread.id,
      "sender",
      {
        id: "queued",
        role: "assistant",
        metadata: { authorId: "lilac", createdAt: now },
        parts: [{ type: "text", text: "Later post" }],
      },
      false,
    )
    .unwrap();
  store.settleSurfaceSends("sender").unwrap();
  now = 31_000;
  store
    .postMessage("owner", thread.id, {
      id: "reply",
      role: "assistant",
      metadata: { authorId: "lilac", createdAt: now },
      parts: [{ type: "text", text: "Finished reply" }],
    })
    .unwrap();
  store.setActiveRun(thread.id, 0, undefined).unwrap();
  now = 32_000;
  store.deliverSurfaceSends().unwrap();
  const window = store.sync("owner", thread.id).unwrap();
  if (window.kind !== "window") throw new Error("Expected window");
  const post = window.slots.find((slot) => slot.slotId === "queued");
  expect(post?.kind === "ready" && post.messages[0]?.metadata?.createdAt).toBe(32_000);
});

test("model favorites belong to each user and survive reopening the store", () => {
  const { store, db } = fixture();
  expect(store.setModelFavorite("alice", "opus", true).unwrap()).toEqual(["opus"]);
  expect(
    store.setModelFavorite("alice", "vercel/anthropic/claude-opus-5.5", true).unwrap(),
  ).toEqual(["opus", "vercel/anthropic/claude-opus-5.5"]);
  expect(store.getModelFavorites("bob").unwrap()).toEqual([]);
  const reopened = new NativeStore(db);
  reopened.initialize().unwrap();
  expect(reopened.getModelFavorites("alice").unwrap()).toHaveLength(2);
  expect(reopened.setModelFavorite("alice", "opus", false).unwrap()).toEqual([
    "vercel/anthropic/claude-opus-5.5",
  ]);
});

test("changing thread model clears its old reasoning override", () => {
  const { store } = fixture();
  const thread = store
    .createThread("alice", { commandId: "reasoning-create", modelId: "opus", reasoning: "high" })
    .unwrap();
  expect(thread.reasoning).toBe("high");
  expect(
    store
      .updateThread("alice", {
        commandId: "reasoning-change",
        threadId: thread.id,
        modelId: "other",
      })
      .unwrap().reasoning,
  ).toBeUndefined();
});

test("agent discovery lists archived threads and the actor's own DM", () => {
  const { store } = fixture();
  const open = store.createThread("alice", { commandId: "open" }).unwrap();
  const archived = store.createThread("alice", { commandId: "old" }).unwrap();
  store
    .updateThread("alice", { threadId: archived.id, commandId: "archive", archived: true })
    .unwrap();
  const dm = store.ensureDirectThread("alice").unwrap();
  const bobDm = store.ensureDirectThread("bob").unwrap();
  const ids = (actor: string, includeArchivedAndOwnDm?: boolean) =>
    store
      .listThreads(actor, includeArchivedAndOwnDm ? { includeArchivedAndOwnDm } : {})
      .unwrap()
      .map((thread) => thread.id)
      .sort();

  expect(ids("alice")).toEqual([open.id]);
  expect(ids("alice", true)).toEqual([open.id, archived.id, dm.id].sort());
  expect(ids("owner", true)).toEqual([open.id, archived.id].sort());
  expect(ids("owner", true)).not.toContain(bobDm.id);
});

test("a send that an earlier build accepted is known by all of its fields", () => {
  const { store, db } = fixture();
  const input = prompt(store.createThread("owner", { commandId: "new" }).unwrap().id, "earlier");
  const receipt = store.acceptInput("owner", input).unwrap();
  const hash = createHash("sha256")
    .update(JSON.stringify({ operation: "input", ...input }))
    .digest("hex");
  db.run(
    "UPDATE native_records SET data_json=json_set(data_json,'$.value.fingerprint',?) WHERE kind='command' AND json_extract(data_json,'$.value.id')='earlier'",
    [hash],
  );
  expect(store.acceptInput("owner", input).unwrap()).toEqual(receipt);
  expect(store.lookupInputReceipt("owner", input).unwrap()).toEqual(receipt);
  expect(store.acceptInput("owner", { ...input, mode: "followup" }).isErr()).toBe(true);
});
