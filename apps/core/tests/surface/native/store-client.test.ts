import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Result } from "better-result";
import { NativeThreadStore } from "../../../../../packages/client/src/thread-store";
import { wireActivityPart } from "../../../../../packages/native-store/src/activity-text";
import { outlineStore } from "../../../../../packages/native-store/tests/helpers/outline-store";
import { ownerThread } from "../../../../../packages/surface-native/tests/helpers/owner-thread";
import { event, text } from "../../../../../packages/surface-native/tests/helpers/native-output";
import {
  hydrationSchema,
  replayReplySchema,
  turnPageSchema,
} from "@stanley2058/lilac-client-protocol";
import { NativeStore } from "@stanley2058/lilac-native-store/store";
import { projectNativeOutput } from "@stanley2058/lilac-surface-native/output-projection";

test("catch-up joins consecutive appends to one text part and preserves every resume point", () => {
  const { store, thread, submit } = ownerThread();
  const turnId = submit("prompt").turnId!;
  const chunks = [
    text(1, "a".repeat(8187)),
    text(1, "漢"),
    text(1, "😀"),
    text(1, "🪻second"),
    text(1, " part"),
    text(1, "!"),
    text(2, "another message"),
    text(2, "x"),
    text(1, "y"),
    text(2, "z"),
  ];
  const snapshots = chunks.map((chunk, index) => {
    const before = store.sync("owner", thread.id).unwrap();
    const output = { ...event(chunk, "attempt", index + 1), threadId: thread.id, turnId };
    store
      .projectTurn(thread.id, 0, output.eventId, turnId, (slot, projection) =>
        Result.ok(projectNativeOutput(slot, output, projection)),
      )
      .unwrap();
    const update = store.sync("owner", thread.id, before.checkpoint).unwrap();
    return { before, update };
  });
  for (const [index, { before }] of snapshots.entries()) {
    const delta = replayReplySchema.parse(
      store.sync("owner", thread.id, before.checkpoint).unwrap(),
    );
    if (delta.kind !== "delta") throw new Error("Expected a delta");
    if (index === 0)
      expect(
        delta.changes.flatMap((change) => (change.kind === "append-text" ? [change.text] : [])),
      ).toEqual(["漢😀🪻", " part!", "x", "y", "z"]);
    const live = new NativeThreadStore();
    live.replay(before);
    for (const { update } of snapshots.slice(index)) expect(live.replay(update)).toBe("applied");
    const client = new NativeThreadStore();
    expect(client.replay(before)).toBe("applied");
    expect(client.replay(delta)).toBe("applied");
    expect(client.get(turnId)).toEqual(live.get(turnId));
    expect(client.checkpoint).toEqual(live.checkpoint);
    expect(client.replay(delta)).toBe("ignored");
  }
  store.close();
});

test("catch-up payload size follows the text, independent of how often it streamed", () => {
  const answer = "漢🪻hello".repeat(640);
  function replaySize(chunks: number) {
    const { store, thread, submit } = ownerThread();
    const turnId = submit("prompt").turnId!;
    const before = store.sync("owner", thread.id).unwrap();
    const size = answer.length / chunks;
    for (let i = 0; i < chunks; i++) {
      const part = text(1, answer.slice(i * size, (i + 1) * size));
      const output = { ...event(part, "attempt", i + 1), threadId: thread.id, turnId };
      store
        .projectTurn(thread.id, 0, output.eventId, turnId, (slot, projection) =>
          Result.ok(projectNativeOutput(slot, output, projection)),
        )
        .unwrap();
    }
    const reply = store.sync("owner", thread.id, before.checkpoint).unwrap();
    store.close();
    expect(reply.kind).toBe("delta");
    const client = new NativeThreadStore();
    client.replay(before);
    expect(client.replay(replayReplySchema.parse(reply))).toBe("applied");
    const loaded = client.get(turnId);
    if (loaded?.kind !== "ready") throw new Error("Expected a ready turn");
    expect(
      loaded.messages
        .at(-1)
        ?.parts.map((part) => (part.type === "text" ? part.text : ""))
        .join(""),
    ).toBe(answer);
    return Buffer.byteLength(JSON.stringify(reply));
  }
  // One extra append envelope can follow the initial part.
  expect(replaySize(64)).toBeLessThanOrEqual(replaySize(1) + 512);
});

test("text beyond the loaded prefix arrives with the next page, even across part boundaries", () => {
  const { store, thread, submit } = ownerThread();
  const turnId = submit("long").turnId!;
  const append = (value: string, sequence: number) => {
    const output = { ...event(text(1, value), "attempt", sequence), threadId: thread.id, turnId };
    store
      .projectTurn(thread.id, 0, output.eventId, turnId, (slot, projection) =>
        Result.ok(projectNativeOutput(slot, output, projection)),
      )
      .unwrap();
  };
  const first = "漢".repeat(45_000);
  const last = "🪻".repeat(5_000);
  append(first, 1);
  append(first, 2);
  const client = new NativeThreadStore();
  const before = store.sync("owner", thread.id).unwrap();
  client.replay(before);
  const slot = client.get(turnId);
  if (slot?.kind !== "ready" || !slot.partsCursor) throw new Error("Expected a partial answer");
  const cursor = slot.partsCursor;
  const page = (projectionRevision: number) =>
    store
      .turnPage("owner", {
        threadId: thread.id,
        turnId,
        historyGeneration: 0,
        projectionRevision,
        cursor,
      })
      .unwrap();
  const stale = page(before.checkpoint.projectionRevision);
  append(last, 3);
  const delta = store.sync("owner", thread.id, before.checkpoint).unwrap();
  expect(delta.kind).toBe("delta");
  expect(client.replay(delta)).toBe("applied");
  expect(client.get(turnId)).toBe(slot);
  expect(client.turnPage(turnId, cursor, stale)).toBe("ignored");
  expect(client.turnPage(turnId, cursor, page(delta.checkpoint.projectionRevision))).toBe(
    "applied",
  );
  const loaded = client.get(turnId);
  if (loaded?.kind !== "ready") throw new Error("Lost turn");
  expect(loaded.partsCursor).toBeUndefined();
  const parts = loaded.messages.at(-1)?.parts;
  expect(parts?.map((part) => (part.type === "text" ? part.text : "")).join("")).toBe(
    first + first + last,
  );
  store.close();
});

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
    if (pages === 0) expect(page.messages[0]?.id).toBe("message_0");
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
        if (!oversized) {
          expect(page.messages).toEqual([]);
          expect(page.chunks?.map((chunk) => chunk.partIndex)).toEqual([128]);
          expect(page.nextCursor).toBeUndefined();
        }
        expect(client.turnPage(receipt.turnId!, cursor, page)).toBe("applied");
      }
      throw new Error("paging exceeded bound");
    },
  );
}

test.each(["rename", "shorter replacement"])("fragment paging finishes after a %s", (edit) => {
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
  const expected = edit === "rename" ? parts : [{ type: "text" as const, text: "short" }];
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
        expected.map(wireActivityPart),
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
    if (edit === "rename")
      store
        .updateThread("owner", { threadId: thread.id, commandId: "rename", title: "renamed" })
        .unwrap();
    else
      store
        .updateSurfaceMessage("owner", thread.id, "assistant", {
          id: "assistant",
          role: "assistant",
          parts: expected,
        })
        .unwrap();
    expect(client.replay(store.sync("owner", thread.id, client.checkpoint).unwrap())).toBe(
      "applied",
    );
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
