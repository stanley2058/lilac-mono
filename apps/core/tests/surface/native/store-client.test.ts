import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { NativeThreadStore } from "../../../../../packages/client/src/thread-store";
import { wireActivityPart } from "../../../../../packages/native-store/src/activity-text";
import { outlineStore } from "../../../../../packages/native-store/tests/helpers/outline-store";
import { ownerThread } from "../../../../../packages/surface-native/tests/helpers/owner-thread";
import {
  hydrationSchema,
  replayReplySchema,
  turnPageSchema,
} from "@stanley2058/lilac-client-protocol";
import { NativeStore } from "@stanley2058/lilac-native-store/store";

test("huge turns paint recent content then hydrate without duplicate or reordered messages", () => {
  const store = new NativeStore(new Database(":memory:"));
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
  const receipt = store
    .acceptInput("owner", {
      threadId: thread.id,
      commandId: "input",
      historyGeneration: 0,
      text: "hello",
      mode: "prompt",
      attachmentIds: [],
      skillIds: [],
    })
    .unwrap();
  for (let i = 0; i < 50; i++)
    store
      .appendMessage(thread.id, 0, receipt.turnId!, {
        id: `message_${i}`,
        role: "assistant",
        parts: [{ type: "text", text: `${i}:` + "漢".repeat(6000) }],
      })
      .unwrap();
  const reply = store.sync("owner", thread.id).unwrap();
  expect(replayReplySchema.safeParse(reply).success).toBe(true);
  const client = new NativeThreadStore();
  expect(client.replay(reply)).toBe("applied");
  const slotId = receipt.turnId!;
  let slot = client.get(slotId);
  expect(slot?.kind).toBe("ready");
  if (slot?.kind !== "ready") return;
  expect(slot.messages.at(-1)?.id).toBe("message_49");
  let pages = 0;
  while (slot.partsCursor) {
    const cursor = slot.partsCursor;
    const page = store
      .turnPage("owner", {
        threadId: thread.id,
        turnId: slot.turnId,
        historyGeneration: reply.checkpoint.historyGeneration,
        projectionRevision: reply.checkpoint.projectionRevision,
        cursor,
      })
      .unwrap();
    expect(turnPageSchema.safeParse(page).success).toBe(true);
    expect(client.turnPage(slotId, cursor, page)).toBe("applied");
    const next = client.get(slotId);
    if (next?.kind !== "ready") throw new Error("Lost turn");
    slot = next;
    pages++;
    expect(pages).toBeLessThan(10);
  }
  expect(slot.messages).toHaveLength(51);
  expect(slot.messages[0]?.role).toBe("user");
  expect(slot.messages.slice(1).map((message) => message.id)).toEqual(
    Array.from({ length: 50 }, (_, i) => `message_${i}`),
  );
});

test("steering and removed queued inputs do not create gaps in deferred turn coverage", () => {
  const store = new NativeStore(new Database(":memory:"));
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
  const base = {
    threadId: thread.id,
    historyGeneration: 0,
    text: "hello",
    mode: "prompt" as const,
    attachmentIds: [],
    skillIds: [],
  };
  const first = store.acceptInput("owner", { ...base, commandId: "first" }).unwrap();
  const prepared = store.prepareInput(first.inputId).unwrap()!;
  store.settleInput(first.inputId, "admitted").unwrap();
  store.setActiveRun(thread.id, 0, prepared.requestId).unwrap();
  const steer = store.acceptInput("owner", { ...base, commandId: "steer", mode: "steer" }).unwrap();
  store.settleInput(steer.inputId, "admitted").unwrap();
  const queued = store
    .acceptInput("owner", { ...base, commandId: "queued", mode: "followup" })
    .unwrap();
  store.removeInput("owner", queued.inputId).unwrap();
  store.setActiveRun(thread.id, 0).unwrap();
  store.markInputCompleted(first.inputId).unwrap();
  for (let i = 0; i < 7; i++) {
    const input = store.acceptInput("owner", { ...base, commandId: `next_${i}` }).unwrap();
    store.prepareInput(input.inputId).unwrap();
    store.settleInput(input.inputId, "admitted").unwrap();
    store.markInputCompleted(input.inputId).unwrap();
  }
  const reply = store.sync("owner", thread.id).unwrap();
  const client = new NativeThreadStore();
  expect(client.replay(reply)).toBe("applied");
  const deferred = client.at(0);
  expect(deferred?.kind).toBe("deferred");
  if (deferred?.kind !== "deferred") return;
  const hydration = store
    .hydrate("owner", {
      threadId: thread.id,
      slotId: deferred.slotId,
      historyGeneration: reply.checkpoint.historyGeneration,
      projectionRevision: reply.checkpoint.projectionRevision,
    })
    .unwrap();
  expect(client.hydrate(hydration)).toBe("applied");
  expect(client.slotIds.map((id) => client.get(id)?.position)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
});

test("renaming a cached thread advances its cursor without repeating message text", () => {
  const store = new NativeStore(new Database(":memory:"));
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
  store
    .acceptInput("owner", {
      threadId: thread.id,
      commandId: "input",
      historyGeneration: 0,
      text: "secret visible history",
      mode: "prompt",
      attachmentIds: [],
      skillIds: [],
    })
    .unwrap();
  const before = store.sync("owner", thread.id).unwrap();
  store
    .updateThread("owner", { threadId: thread.id, commandId: "rename", title: "Renamed" })
    .unwrap();
  const after = store.sync("owner", thread.id, before.checkpoint).unwrap();
  expect(replayReplySchema.safeParse(after).success).toBe(true);
  expect(after.kind).toBe("delta");
  expect(JSON.stringify(after)).not.toContain("secret visible history");
  expect(JSON.stringify(after).length).toBeLessThan(1024);
  const client = new NativeThreadStore();
  expect(client.replay(before)).toBe("applied");
  expect(client.replay(after)).toBe("applied");
});

test("positioned hydration loads around a target and leaves both sides deferred", () => {
  const { store, turn } = outlineStore();
  const thread = store.createThread("owner", { commandId: "jump" }).unwrap();
  for (let index = 0; index < 40; index++) turn(thread.id, index, `Question ${index}`, index);
  const reply = store.sync("owner", thread.id).unwrap();
  const client = new NativeThreadStore();
  expect(client.replay(reply)).toBe("applied");
  const range = client.at(0);
  if (range?.kind !== "deferred") throw new Error("Expected older history to be deferred");
  const base = {
    threadId: thread.id,
    historyGeneration: reply.checkpoint.historyGeneration,
    projectionRevision: reply.checkpoint.projectionRevision,
  };
  const jump = store
    .hydrate("owner", { ...base, slotId: range.slotId, aroundPosition: 12 })
    .unwrap();
  expect(hydrationSchema.safeParse(jump).success).toBe(true);
  expect(client.hydrate(jump)).toBe("applied");
  const shape = () =>
    client.slotIds.map((id) => {
      const slot = client.get(id)!;
      return slot.kind === "ready" ? slot.position : `${slot.position}-${slot.endPosition}`;
    });
  expect(shape()).toEqual(["0-11", 11, 12, 13, 14, 15, "16-35", 35, 36, 37, 38, 39]);
  const below = client.get(client.slotIds[6]!);
  if (below?.kind !== "deferred") throw new Error("Expected the gap below the target");
  const down = store
    .hydrate("owner", { ...base, slotId: below.slotId, aroundPosition: below.position })
    .unwrap();
  expect(client.hydrate(down)).toBe("applied");
  expect(shape().slice(5, 12)).toEqual([15, 16, 17, 18, 19, 20, "21-35"]);
  const above = client.get(client.slotIds[0]!);
  if (above?.kind !== "deferred") throw new Error("Expected the range above the target");
  expect(client.hydrate(store.hydrate("owner", { ...base, slotId: above.slotId }).unwrap())).toBe(
    "applied",
  );
  expect(shape().slice(0, 7)).toEqual(["0-6", 6, 7, 8, 9, 10, 11]);
  expect(
    store.hydrate("owner", { ...base, slotId: above.slotId, aroundPosition: 40 }).isErr(),
  ).toBe(true);
});

for (const oversized of [false, true]) {
  test(
    oversized
      ? "oversized structured parts page and reconstruct without cursor loops"
      : "129 tiny parts produce schema-valid replay and hydrate every part",
    () => {
      const { store, thread, submit } = ownerThread();
      const receipt = submit("paging");
      const parts = oversized
        ? [
            {
              type: "data-activity" as const,
              id: "tool",
              data: {
                kind: "tool" as const,
                label: "tool",
                state: "complete" as const,
                detail: "\u0001".repeat(65_536),
                output: "漢".repeat(65_536),
              },
            },
          ]
        : Array.from({ length: 129 }, () => ({ type: "text" as const, text: "x" }));
      store
        .appendMessage(thread.id, 0, receipt.turnId!, {
          id: "assistant",
          role: "assistant",
          parts,
        })
        .unwrap();
      const reply = store.sync("owner", thread.id).unwrap();
      expect(replayReplySchema.safeParse(reply).success).toBe(true);
      const client = new NativeThreadStore();
      client.replay(reply);
      const visited = new Set<string>();
      for (let n = 0; n < 100; n++) {
        const slot = client.get(receipt.turnId!);
        if (slot?.kind !== "ready") throw new Error("missing turn");
        if (!slot.partsCursor) {
          expect(slot.messages.find((message) => message.id === "assistant")?.parts).toEqual(
            parts.map(wireActivityPart),
          );
          store.close();
          return;
        }
        const cursor = slot.partsCursor;
        expect(visited.has(cursor)).toBe(false);
        if (visited.has(cursor)) throw new Error("cursor did not advance");
        visited.add(cursor);
        const page = store
          .turnPage("owner", {
            threadId: thread.id,
            turnId: receipt.turnId!,
            historyGeneration: 0,
            projectionRevision: reply.checkpoint.projectionRevision,
            cursor,
          })
          .unwrap();
        expect(turnPageSchema.safeParse(page).success).toBe(true);
        expect(client.turnPage(receipt.turnId!, cursor, page)).toBe("applied");
      }
      throw new Error("paging exceeded bound");
    },
  );
}

test("fragment paging restarts after a revision bump and finishes", () => {
  const { store, thread, submit } = ownerThread();
  const receipt = submit("fragment");
  const parts = [
    {
      type: "data-activity" as const,
      id: "tool",
      data: {
        kind: "tool" as const,
        label: "tool",
        state: "complete" as const,
        detail: "\u0001".repeat(65_536),
        output: "漢".repeat(65_536),
      },
    },
  ];
  store
    .appendMessage(thread.id, 0, receipt.turnId!, {
      id: "assistant",
      role: "assistant",
      parts,
    })
    .unwrap();
  const client = new NativeThreadStore();
  client.replay(store.sync("owner", thread.id).unwrap());
  let cachedCursor: string | undefined;
  client.subscribe((change) => {
    const slot = change.patch?.put.find((value) => value.slot.slotId === receipt.turnId)?.slot;
    if (slot?.kind === "ready") cachedCursor = slot.partsCursor;
  });
  for (let n = 0; n < 30; n++) {
    const slot = client.get(receipt.turnId!);
    if (slot?.kind !== "ready") throw new Error("missing turn");
    if (!slot.partsCursor) {
      expect(slot.messages.find((message) => message.id === "assistant")?.parts).toEqual(
        parts.map(wireActivityPart),
      );
      store.close();
      return;
    }
    const page = store
      .turnPage("owner", {
        threadId: thread.id,
        turnId: receipt.turnId!,
        historyGeneration: 0,
        projectionRevision: client.checkpoint!.projectionRevision,
        cursor: slot.partsCursor,
      })
      .unwrap();
    client.turnPage(slot.slotId, slot.partsCursor, page);
    if (n !== 0) continue;
    expect(cachedCursor).toBe("p_1_0");
    store
      .updateThread("owner", { threadId: thread.id, commandId: "rename", title: "renamed" })
      .unwrap();
    client.replay(store.sync("owner", thread.id, client.checkpoint).unwrap());
  }
  throw new Error("fragment paging stuck");
});

test("delta sync bounds a newly appended 129-part message and pages the remainder", () => {
  const { store, thread, submit } = ownerThread();
  const receipt = submit("delta");
  const initial = store.sync("owner", thread.id).unwrap();
  const parts = Array.from({ length: 129 }, () => ({ type: "text" as const, text: "x" }));
  store
    .appendMessage(thread.id, 0, receipt.turnId!, {
      id: "assistant",
      role: "assistant",
      parts,
    })
    .unwrap();
  const reply = store.sync("owner", thread.id, initial.checkpoint).unwrap();
  expect(replayReplySchema.safeParse(reply).success).toBe(true);
  const client = new NativeThreadStore();
  client.replay(initial);
  client.replay(reply);
  for (let n = 0; n < 10; n++) {
    const slot = client.get(receipt.turnId!);
    if (slot?.kind !== "ready") throw new Error("missing turn");
    if (!slot.partsCursor) {
      expect(slot.messages.find((message) => message.id === "assistant")?.parts).toEqual(parts);
      store.close();
      return;
    }
    const page = store
      .turnPage("owner", {
        threadId: thread.id,
        turnId: receipt.turnId!,
        historyGeneration: 0,
        projectionRevision: reply.checkpoint.projectionRevision,
        cursor: slot.partsCursor,
      })
      .unwrap();
    expect(client.turnPage(slot.slotId, slot.partsCursor, page)).toBe("applied");
  }
  throw new Error("delta remainder stuck");
});
