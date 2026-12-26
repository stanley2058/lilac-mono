import { describe, expect, spyOn, test } from "bun:test";
import type { ReadyTurnSlot, ReplayCheckpoint } from "@stanley2058/lilac-client-protocol";
import { NativeThreadStore } from "../src/thread-store.ts";
import {
  MemoryNativeCache,
  NoNativeCache,
  cacheProjectionKey,
  cacheScopeKey,
  type CacheScope,
} from "../src/cache.ts";
import { DisplayCatalogCache } from "../src/catalog.ts";

const checkpoint = (revision = 1, generation = 0): ReplayCheckpoint => ({
  protocolVersion: 1,
  historyGeneration: generation,
  projectionRevision: revision,
  cursor: `cursor_${generation}_${revision}`,
});
const ready = (position: number): ReadyTurnSlot => ({
  kind: "ready",
  slotId: `slot_${position}`,
  turnId: `turn_${position}`,
  position,
  messages: [
    { id: `message_${position}`, role: "assistant", parts: [{ type: "text", text: "start" }] },
  ],
});
const scope: CacheScope = {
  installationId: "install",
  principalId: "owner",
  protocolVersion: 1,
  projectionVersion: 1,
};

function initial(): NativeThreadStore {
  const store = new NativeThreadStore();
  store.replay({
    kind: "window",
    checkpoint: checkpoint(),
    slots: [{ kind: "deferred", slotId: "old", position: 0, endPosition: 2 }, ready(2)],
  });
  return store;
}

describe("NativeThreadStore", () => {
  test("out-of-order hydration preserves newer live data and partial coverage", () => {
    const store = initial();
    store.update({
      checkpoint: checkpoint(2),
      changes: [
        {
          kind: "append-text",
          turnId: "turn_2",
          position: 2,
          messageId: "message_2",
          partIndex: 0,
          text: " now",
        },
      ],
    });
    expect(
      store.hydrate({
        historyGeneration: 0,
        projectionRevision: 1,
        slotId: "old",
        slots: [ready(0), ready(1)],
      }),
    ).toBe("applied");
    expect(store.get("slot_2")).toMatchObject({ messages: [{ parts: [{ text: "start now" }] }] });
    expect(store.checkpoint).toEqual(checkpoint(2));
  });

  test("changing an unresolved range fences stale hydration", () => {
    const store = initial();
    store.update({
      checkpoint: checkpoint(2),
      changes: [
        {
          kind: "append-text",
          turnId: "turn_1",
          position: 1,
          messageId: "message_1",
          partIndex: 0,
          text: " later",
        },
      ],
    });
    expect(
      store.hydrate({
        historyGeneration: 0,
        projectionRevision: 1,
        slotId: "old",
        slots: [ready(0), ready(1)],
      }),
    ).toBe("ignored");
    expect(store.get("old")?.kind).toBe("deferred");
    expect(
      store.hydrate({
        historyGeneration: 0,
        projectionRevision: 2,
        slotId: "old",
        slots: [ready(0), ready(1)],
      }),
    ).toBe("applied");
  });

  test("rewind and revision gaps fence snapshots below the observed floor", () => {
    const store = initial();
    expect(store.update({ checkpoint: checkpoint(5, 1), changes: [] })).toBe("resync");
    expect(store.replay({ kind: "window", checkpoint: checkpoint(4, 1), slots: [ready(0)] })).toBe(
      "ignored",
    );
    expect(
      store.hydrate({
        historyGeneration: 0,
        projectionRevision: 1,
        slotId: "old",
        slots: [ready(0), ready(1)],
      }),
    ).toBe("ignored");
    expect(store.replay({ kind: "window", checkpoint: checkpoint(5, 1), slots: [ready(0)] })).toBe(
      "applied",
    );
    expect(store.get("slot_2")).toBeUndefined();
    expect(store.resyncRequired).toBe(false);
  });

  test("batch rollback does not partially apply an invalid suffix", () => {
    const store = initial();
    const before = store.get("slot_2");
    expect(
      store.update({
        checkpoint: checkpoint(2),
        changes: [
          {
            kind: "append-text",
            turnId: "turn_2",
            position: 2,
            messageId: "message_2",
            partIndex: 0,
            text: " accepted?",
          },
          {
            kind: "append-text",
            turnId: "turn_2",
            position: 2,
            messageId: "missing",
            partIndex: 0,
            text: "no",
          },
        ],
      }),
    ).toBe("resync");
    expect(store.get("slot_2")).toBe(before);
    expect(store.checkpoint).toEqual(checkpoint());
  });

  test("insert and append in one delta apply once without notifying unchanged slots", () => {
    const store = initial();
    let oldNotifications = 0;
    store.subscribeSlot("slot_2", () => oldNotifications++);
    const delta = {
      kind: "delta" as const,
      checkpoint: checkpoint(3),
      fromRevision: 1,
      changes: [
        { kind: "insert" as const, slot: ready(3) },
        {
          kind: "append-text" as const,
          turnId: "turn_3",
          position: 3,
          messageId: "message_3",
          partIndex: 0,
          text: " end",
        },
      ],
    };
    expect(store.replay(delta)).toBe("applied");
    expect(store.replay(delta)).toBe("ignored");
    expect(store.get("slot_3")).toMatchObject({ messages: [{ parts: [{ text: "start end" }] }] });
    expect(oldNotifications).toBe(0);
  });

  test("malformed hydration cannot collide, overlap or leave silent holes", () => {
    const store = initial();
    expect(
      store.hydrate({
        historyGeneration: 0,
        projectionRevision: 1,
        slotId: "old",
        slots: [ready(0)],
      }),
    ).toBe("ignored");
    expect(
      store.hydrate({
        historyGeneration: 0,
        projectionRevision: 1,
        slotId: "old",
        slots: [ready(0), { ...ready(1), turnId: "turn_2" }],
      }),
    ).toBe("ignored");
    expect(
      store.hydrate({
        historyGeneration: 0,
        projectionRevision: 1,
        slotId: "old",
        slots: [ready(0), { ...ready(1), slotId: "slot_2" }],
      }),
    ).toBe("ignored");
    expect(store.get("old")?.kind).toBe("deferred");
  });

  test("huge-turn pages append parts once without advancing the live cursor", () => {
    const store = new NativeThreadStore();
    store.replay({
      kind: "window",
      checkpoint: checkpoint(),
      slots: [{ ...ready(0), partsCursor: "page_1" }],
    });
    const page = {
      turnId: "turn_0",
      historyGeneration: 0,
      projectionRevision: 1,
      messages: [],
      chunks: [
        { messageId: "message_0", partIndex: 1, part: { type: "text" as const, text: "page" } },
      ],
    };
    expect(store.turnPage("slot_0", "page_1", page)).toBe("applied");
    expect(store.turnPage("slot_0", "page_1", page)).toBe("ignored");
    expect(store.checkpoint).toEqual(checkpoint());
    expect(store.get("slot_0")).toMatchObject({
      messages: [{ parts: [{ text: "start" }, { text: "page" }] }],
    });
  });

  test("backend overlapping page headers merge between first and latest messages", () => {
    const store = new NativeThreadStore();
    const first = {
      id: "first",
      role: "user" as const,
      metadata: { position: 0 },
      parts: [{ type: "text" as const, text: "prompt" }],
    };
    const last = {
      id: "last",
      role: "assistant" as const,
      metadata: { position: 2 },
      parts: [{ type: "text" as const, text: "final" }],
    };
    store.replay({
      kind: "window",
      checkpoint: checkpoint(),
      slots: [{ ...ready(0), messages: [first, last], partsCursor: "p_0_0" }],
    });
    expect(
      store.turnPage("slot_0", "p_0_0", {
        turnId: "turn_0",
        historyGeneration: 0,
        projectionRevision: 1,
        messages: [
          { ...first, parts: [] },
          { id: "middle", role: "assistant", metadata: { position: 1 }, parts: [] },
          { ...last, parts: [] },
        ],
        chunks: [
          { messageId: "first", partIndex: 0, part: { type: "text", text: "prompt" } },
          { messageId: "middle", partIndex: 0, part: { type: "text", text: "commentary" } },
          { messageId: "last", partIndex: 0, part: { type: "text", text: "final" } },
        ],
      }),
    ).toBe("applied");
    const slot = store.get("slot_0");
    expect(slot?.kind === "ready" && slot.messages.map((message) => message.id)).toEqual([
      "first",
      "middle",
      "last",
    ]);
  });

  test("a page joins a turn that already shows its reactions without the names", () => {
    const reactions = (names: { userNames?: string[]; overflowCount?: number }) => ({
      type: "data-reactions" as const,
      id: "reactions",
      data: { items: [{ emoji: "+1", count: 6, reacted: true, ...names }] },
    });
    const message = { id: "message_0", role: "assistant" as const, metadata: { position: 1 } };
    const store = new NativeThreadStore();
    store.replay({
      kind: "window",
      checkpoint: checkpoint(),
      slots: [
        { ...ready(0), messages: [{ ...message, parts: [reactions({})] }], partsCursor: "p_0_0" },
      ],
    });
    const page = {
      turnId: "turn_0",
      historyGeneration: 0,
      projectionRevision: 1,
      messages: [
        { id: "older", role: "assistant" as const, metadata: { position: 0 }, parts: [] },
        { ...message, parts: [] },
      ],
    };
    const chunk = (part: ReturnType<typeof reactions>) => ({
      ...page,
      chunks: [{ messageId: message.id, partIndex: 0, part }],
    });
    const changed = reactions({});
    changed.data.items[0]!.count = 7;
    expect(store.turnPage("slot_0", "p_0_0", chunk(changed))).toBe("ignored");
    const named = reactions({ userNames: ["Ann"], overflowCount: 5 });
    expect(store.turnPage("slot_0", "p_0_0", chunk(named))).toBe("applied");
    const slot = store.get("slot_0");
    if (slot?.kind !== "ready") throw new Error("missing slot");
    expect(slot.partsCursor).toBeUndefined();
    expect(slot.messages.map(({ id }) => id)).toEqual(["older", "message_0"]);
  });

  test("a page copies the turn a fixed number of times, and changes neither input", () => {
    const part = (index: number) => ({ type: "text" as const, text: `part ${index}` });
    const copiedPerItem = (count: number) => {
      const store = new NativeThreadStore();
      const held = {
        id: "held",
        role: "assistant" as const,
        metadata: { position: 0 },
        parts: [part(0)],
      };
      const page = {
        turnId: "turn_0",
        historyGeneration: 0,
        projectionRevision: 1,
        messages: Array.from({ length: count }, (_, index) => ({
          id: `added_${index}`,
          role: "assistant" as const,
          metadata: { position: index + 1 },
          parts: [],
        })),
        chunks: Array.from({ length: count }, (_, index) => ({
          messageId: "held",
          partIndex: index + 1,
          part: part(index + 1),
        })),
      };
      store.replay({
        kind: "window",
        checkpoint: checkpoint(),
        slots: [{ ...ready(0), messages: [held], partsCursor: "p_0_1" }],
      });
      let copied = 0;
      const iterate = Array.prototype[Symbol.iterator];
      const spy = spyOn(Array.prototype, Symbol.iterator).mockImplementation(function (
        this: unknown[],
      ) {
        copied += this.length;
        return iterate.call(this);
      });
      const outcome = store.turnPage("slot_0", "p_0_1", page);
      spy.mockRestore();
      expect(outcome).toBe("applied");
      const slot = store.get("slot_0");
      expect(slot?.kind === "ready" && slot.messages.length).toBe(count + 1);
      expect(slot?.kind === "ready" && slot.messages[0]?.parts).toEqual(
        Array.from({ length: count + 1 }, (_, index) => part(index)),
      );
      expect(held.parts).toHaveLength(1);
      expect(page.messages).toHaveLength(count);
      return copied / count;
    };
    expect(copiedPerItem(100)).toBeLessThanOrEqual(copiedPerItem(10));
  });

  test("a new message joins a turn that is loaded in part, and pages still fill the gap", () => {
    const store = new NativeThreadStore();
    const message = (position: number) => ({
      id: `message_${position}`,
      role: "assistant" as const,
      metadata: { createdAt: position, position },
      parts: [{ type: "text" as const, text: `text ${position}` }],
    });
    store.replay({
      kind: "window",
      checkpoint: checkpoint(),
      slots: [{ ...ready(0), messages: [message(0), message(2)], partsCursor: "p_0_0" }],
    });
    expect(
      store.update({
        checkpoint: checkpoint(2),
        changes: [
          {
            kind: "append-message",
            turnId: "turn_0",
            position: 0,
            message: { ...message(3), metadata: { createdAt: 3 } },
          },
        ],
      }),
    ).toBe("applied");
    expect(
      store.turnPage("slot_0", "p_0_0", {
        turnId: "turn_0",
        historyGeneration: 0,
        projectionRevision: 2,
        messages: [0, 1, 2, 3].map((position) => ({
          ...message(position),
          // The order of the keys differs from the order in the stored messages.
          metadata: { position, createdAt: position },
          parts: [],
        })),
        chunks: [0, 1, 2, 3].map((position) => ({
          messageId: `message_${position}`,
          partIndex: 0,
          part: message(position).parts[0]!,
        })),
      }),
    ).toBe("applied");
    const slot = store.get("slot_0");
    if (slot?.kind !== "ready") throw new Error("The turn is not loaded");
    expect(slot.messages).toEqual([0, 1, 2, 3].map(message));
    expect(slot.partsCursor).toBeUndefined();
  });

  test("a message that goes before another one reloads a turn that is loaded in part", () => {
    const store = new NativeThreadStore();
    store.replay({
      kind: "window",
      checkpoint: checkpoint(),
      slots: [{ ...ready(0), partsCursor: "p_0_0" }],
    });
    expect(
      store.update({
        checkpoint: checkpoint(2),
        changes: [
          {
            kind: "append-message",
            turnId: "turn_0",
            position: 0,
            message: { id: "earlier", role: "assistant", parts: [] },
            beforeMessageId: "message_0",
          },
        ],
      }),
    ).toBe("resync");
  });

  test("a missing text part outside a known unloaded suffix still requests a sync", () => {
    for (const partsCursor of [undefined, "p_1_1", "p_0_0", "p_0_1_128"]) {
      const store = new NativeThreadStore();
      const slot = ready(0);
      slot.messages[0]!.metadata = { position: 0 };
      store.replay({ kind: "window", checkpoint: checkpoint(), slots: [{ ...slot, partsCursor }] });
      expect(
        store.update({
          checkpoint: checkpoint(2),
          changes: [
            {
              kind: "append-text",
              turnId: slot.turnId,
              position: 0,
              messageId: "message_0",
              partIndex: 2,
              text: "new",
            },
          ],
        }),
      ).toBe("resync");
    }
  });

  test("late page cannot overwrite live updated turn", () => {
    const store = new NativeThreadStore();
    store.replay({
      kind: "window",
      checkpoint: checkpoint(),
      slots: [{ ...ready(0), partsCursor: "page_1" }],
    });
    store.update({
      checkpoint: checkpoint(2),
      changes: [
        {
          kind: "append-text",
          turnId: "turn_0",
          position: 0,
          messageId: "message_0",
          partIndex: 0,
          text: "new",
        },
      ],
    });
    expect(
      store.turnPage("slot_0", "page_1", {
        turnId: "turn_0",
        historyGeneration: 0,
        projectionRevision: 1,
        messages: [],
      }),
    ).toBe("ignored");
  });
});

describe("cache and catalog", () => {
  test("atomic patches retain unresolved slots on a current checkpoint", async () => {
    const cache = new MemoryNativeCache();
    const store = new NativeThreadStore();
    const writes: Promise<unknown>[] = [];
    store.subscribe(({ patch }) => {
      if (patch) writes.push(cache.commit(scope, "thread", patch));
    });
    store.replay({
      kind: "window",
      checkpoint: checkpoint(),
      slots: [{ kind: "deferred", slotId: "old", position: 0, endPosition: 2 }, ready(2)],
    });
    store.replay({ kind: "unchanged", checkpoint: { ...checkpoint(), cursor: "renewed" } });
    await Promise.all(writes);
    const restored = new NativeThreadStore();
    const value = await cache.read(scope, "thread");
    expect(value).toBeDefined();
    if (value) restored.restore(value);
    expect(restored.checkpoint?.cursor).toBe("renewed");
    expect(restored.get("old")?.kind).toBe("deferred");
    expect(await cache.read({ ...scope, principalId: "other" }, "thread")).toBeUndefined();
    await cache.purge(scope);
    expect(await cache.read(scope, "thread")).toBeUndefined();
    expect(await new NoNativeCache().read()).toBeUndefined();
  });

  test("a restore lets a history range that failed earlier load again", () => {
    const range = { slotId: "old", position: 0, endPosition: 2 };
    const store = new NativeThreadStore();
    store.restore({
      checkpoint: checkpoint(),
      slots: [
        { revision: 1, slot: { kind: "failed", ...range, retryable: true, message: "No" } },
        { revision: 1, slot: ready(2) },
      ],
    });
    expect(store.get("old")).toEqual({ kind: "deferred", ...range });
  });

  test("static catalog autocomplete filters locally within authorized scope", () => {
    const catalogs = new DisplayCatalogCache();
    catalogs.put(scope, {
      revision: "v1",
      models: [],
      skills: [{ id: "review", name: "Code review", description: "Review code", source: "Repo" }],
      commands: [{ id: "model", name: "model", description: "Choose model", kind: "builtin" }],
    });
    expect(catalogs.complete(scope, "$", "")).toHaveLength(1);
    expect(catalogs.complete(scope, "/", "model")[0]?.insertText).toBe("/model");
    expect(catalogs.complete(scope, "/", "review")[0]?.insertText).toBe("/skill:Code review");
    expect(catalogs.complete({ ...scope, principalId: "other" }, "/", "")).toEqual([]);
  });

  test("slash completions order builtins, custom commands, then skills before applying the limit", () => {
    const catalogs = new DisplayCatalogCache();
    catalogs.put(scope, {
      revision: "v1",
      models: [],
      skills: [{ id: "skill", name: "aaa", description: "find", source: "Repo" }],
      commands: [
        { id: "custom", name: "bbb", description: "find", kind: "custom" },
        { id: "builtin", name: "zzz", description: "find", kind: "builtin" },
        { id: "prefix", name: "find", description: "", kind: "builtin" },
      ],
    });
    expect(catalogs.complete(scope, "/", "").map((item) => item.id)).toEqual([
      "prefix",
      "builtin",
      "custom",
      "skill",
    ]);
    expect(catalogs.complete(scope, "/", "find", 3).map((item) => item.id)).toEqual([
      "prefix",
      "builtin",
      "custom",
    ]);
    expect(catalogs.complete(scope, "$", "").map((item) => item.id)).toEqual(["skill"]);
    expect(catalogs.complete(scope, "/", "skill:aaa").map((item) => item.id)).toEqual(["skill"]);
  });
});

test("projection keys discard earlier projection records while scope keys stay stable", () => {
  expect(JSON.parse(cacheProjectionKey(scope))).toEqual(["install", "owner", 1, 4]);
  expect(JSON.parse(cacheScopeKey(scope))).toEqual(["install", "owner", 1, 1]);
});
test("an invalid fragment publishes a restart cursor", () => {
  const store = new NativeThreadStore();
  const slot = { ...ready(0), partsCursor: "p_0_1" };
  store.replay({ kind: "window", checkpoint: checkpoint(), slots: [slot] });
  let published: string | undefined;
  store.subscribe((change) => {
    const put = change.patch?.put[0]?.slot;
    if (put?.kind === "ready") published = put.partsCursor;
  });
  expect(
    store.turnPage(slot.slotId, "p_0_1", {
      turnId: slot.turnId,
      historyGeneration: 0,
      projectionRevision: 1,
      messages: [],
      chunks: [
        {
          messageId: "message_0",
          partIndex: 1,
          part: { type: "text", text: "" },
          fragment: { offset: 0, total: 1, json: "!" },
        },
      ],
      nextCursor: "p_1_0",
    }),
  ).toBe("applied");
  expect(store.get(slot.slotId)).toMatchObject({ partsCursor: "p_0_1" });
  expect(published).toBe("p_0_1");
});
