import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  IDBDatabase,
  IDBFactory,
  IDBIndex,
  IDBKeyRange,
  IDBObjectStore,
  IDBTransaction,
  IDBOpenDBRequest,
  IDBVersionChangeEvent,
} from "fake-indexeddb";
import { NativeClient, type CachePatch, type CacheScope } from "@stanley2058/lilac-client";
import type { BootstrapReply } from "@stanley2058/lilac-client-protocol";
import { mergeCachePatches, WebNativeCache } from "../src/cache";
import { questionDraftKey } from "../src/question-reply";

globalThis.IDBKeyRange = IDBKeyRange;

const scope: CacheScope = {
  installationId: "install",
  principalId: "owner",
  protocolVersion: 1,
  projectionVersion: 1,
};
const emptyDraft = { text: "", skillIds: [] };
const caches: WebNativeCache[] = [];
afterEach(() => {
  mock.restore();
  for (const cache of caches.splice(0)) cache.close();
});
function cache(
  factory: IDBFactory | null = new IDBFactory(),
  options: {
    maxThreads?: number;
    maxDrafts?: number;
    maxBytes?: number;
    draftWriteDelayMs?: number;
  } = {},
) {
  const instance = new WebNativeCache({ indexedDB: factory, draftWriteDelayMs: 0, ...options });
  caches.push(instance);
  return instance;
}
function patch(revision = 1, text = "hello"): CachePatch {
  return {
    checkpoint: {
      protocolVersion: 1,
      historyGeneration: 0,
      projectionRevision: revision,
      cursor: `cursor_${revision}`,
    },
    replace: revision === 1,
    put: [
      {
        revision,
        slot: {
          kind: "ready",
          slotId: "latest",
          turnId: "turn",
          position: 1,
          messages: [{ id: "msg", role: "assistant", parts: [{ type: "text", text }] }],
        },
      },
    ],
    remove: [],
  };
}
const bootstrap: BootstrapReply = {
  installationId: "install",
  viewer: { id: "owner", displayName: "Owner", role: "owner", toolMode: "full" },
  threads: { items: [] },
  catalogCursor: "catalog",
  catalog: {
    kind: "catalog",
    catalog: { revision: "catalog", models: [], commands: [], skills: [] },
  },
};

describe("WebNativeCache", () => {
  test("checkpoints and deferred coverage survive close and reopen atomically", async () => {
    const factory = new IDBFactory();
    const first = cache(factory);
    const initial = patch();
    initial.put.unshift({
      revision: 1,
      slot: { kind: "deferred", slotId: "old", position: 0, endPosition: 1 },
    });
    await first.commit(scope, "thread", initial);
    await first.commit(scope, "thread", patch(2, "updated"));
    first.close();
    const second = cache(factory);
    const value = await second.read(scope, "thread");
    expect(value?.checkpoint.projectionRevision).toBe(2);
    expect(value?.slots.map((value) => value.slot.kind)).toEqual(["deferred", "ready"]);
    expect(value?.slots[1]?.slot).toMatchObject({ messages: [{ parts: [{ text: "updated" }] }] });
    expect(await second.read({ ...scope, principalId: "other" }, "thread")).toBeUndefined();
  });

  test("paragraph patch writes only changed slot and checkpoint", async () => {
    const first = cache();
    const initial = patch();
    initial.put.unshift({
      revision: 1,
      slot: { kind: "deferred", slotId: "old", position: 0, endPosition: 1 },
    });
    await first.commit(scope, "thread", initial);
    const puts = spyOn(IDBObjectStore.prototype, "put");
    const reads = spyOn(IDBObjectStore.prototype, "get");
    const deletes = spyOn(IDBObjectStore.prototype, "delete");
    await first.commit(scope, "thread", patch(2));
    expect(puts.mock.calls).toHaveLength(2);
    // Only the thread version is read. IndexedDB replaces the old slot in place.
    expect(reads.mock.calls).toHaveLength(1);
    expect(deletes).not.toHaveBeenCalled();
  });

  test("streamed patches that arrive during a write share the next transaction", async () => {
    const factory = new IDBFactory();
    const first = cache(factory);
    await first.commit(scope, "thread", patch());
    const transactions = spyOn(IDBDatabase.prototype, "transaction");
    const writes = [2, 3, 4, 5].map((revision) =>
      first.commit(scope, "thread", patch(revision, `delta ${revision}`)),
    );
    await Promise.all(writes);
    // The first delta writes at once; the other three wait and land together.
    expect(transactions).toHaveBeenCalledTimes(2);
    transactions.mockRestore();
    first.close();
    const reopened = await cache(factory).read(scope, "thread");
    expect(reopened?.checkpoint.projectionRevision).toBe(5);
    expect(reopened?.slots[0]?.slot).toMatchObject({
      messages: [{ parts: [{ text: "delta 5" }] }],
    });
  });

  test("names the threads of its user, stored or not", async () => {
    const factory = new IDBFactory();
    const first = cache(factory);
    await first.commit(scope, "stored", patch());
    await first.commit({ ...scope, principalId: "other" }, "of-another", patch());
    first.close();
    expect(await cache(factory).threads(scope)).toEqual(["stored"]);
    const memory = cache(null);
    await memory.commit(scope, "resident", patch());
    expect(await memory.threads(scope)).toEqual(["resident"]);
  });

  test("names a thread that has only a draft", async () => {
    const factory = new IDBFactory();
    const first = cache(factory);
    await first.saveDraft(scope, "drafted", { text: "Offline", skillIds: [] });
    await first.saveDraft(scope, questionDraftKey("asked", "message", 0), {
      text: "Answer",
      skillIds: [],
    });
    await first.saveDraft({ ...scope, principalId: "other" }, "of-another", {
      text: "Theirs",
      skillIds: [],
    });
    first.close();
    expect([...(await cache(factory).threads(scope))].sort()).toEqual(["asked", "drafted"]);
    const memory = cache(null);
    await memory.saveDraft(scope, "unstored", { text: "Only here", skillIds: [] });
    expect(await memory.threads(scope)).toEqual(["unstored"]);
  });

  test("removing a thread drops its writes that have not started", async () => {
    const factory = new IDBFactory();
    const first = cache(factory);
    await first.commit(scope, "thread", patch());
    const running = first.commit(scope, "thread", patch(2));
    const queued = first.commit(scope, "thread", patch(3));
    await first.remove(scope, "thread");
    await Promise.all([running, queued]);
    first.close();
    expect(await cache(factory).read(scope, "thread")).toBeUndefined();
  });

  test("a stored copy that loads late does not replace a newer one", async () => {
    const factory = new IDBFactory();
    const seed = cache(factory);
    await seed.commit(scope, "thread", patch());
    seed.close();
    const second = cache(factory);
    const loading = second.read(scope, "thread");
    const newer = patch(1, "newer");
    newer.checkpoint = { ...newer.checkpoint, projectionRevision: 5, cursor: "cursor_5" };
    const writing = second.commit(scope, "thread", newer);
    expect((await loading)?.checkpoint.projectionRevision).toBe(5);
    await writing;
    const value = await second.read(scope, "thread");
    expect(value?.checkpoint.projectionRevision).toBe(5);
    expect(value?.slots[0]?.slot).toMatchObject({ messages: [{ parts: [{ text: "newer" }] }] });
  });

  test("a copy committed at any moment after the stored rows loaded is kept", async () => {
    const newer = patch(1, "newer");
    newer.checkpoint = { ...newer.checkpoint, projectionRevision: 5, cursor: "cursor_5" };
    const put = IDBObjectStore.prototype.put;
    for (let steps = 0; steps < 20; steps++) {
      const factory = new IDBFactory();
      const seed = cache(factory);
      await seed.commit(scope, "thread", patch());
      seed.close();
      const second = cache(factory);
      const written = Promise.withResolvers<void>();
      const loading = spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(function (
        this: IDBObjectStore,
        ...args
      ) {
        this.transaction.addEventListener("complete", async () => {
          for (let step = 0; step < steps; step++) await undefined;
          await second.commit(scope, "thread", newer);
          written.resolve();
        });
        return put.apply(this, args);
      });
      await second.read(scope, "thread");
      await written.promise;
      loading.mockRestore();
      expect((await second.read(scope, "thread"))?.checkpoint.projectionRevision).toBe(5);
    }
  });

  test.each(["remove", "purge"] as const)(
    "%s during a load leaves no copy, also not one committed meanwhile",
    async (action) => {
      const factory = new IDBFactory();
      const seed = cache(factory);
      await seed.commit(scope, "thread", patch());
      seed.close();
      const second = cache(factory);
      const loading = second.read(scope, "thread");
      const writing = second.commit(scope, "thread", patch());
      const cleared = action === "purge" ? second.purge(scope) : second.remove(scope, "thread");
      expect(await loading).toBeUndefined();
      await Promise.all([writing, cleared]);
      expect(await second.read(scope, "thread")).toBeUndefined();
    },
  );

  test("two loads of one thread count it once under the memory cap", async () => {
    const factory = new IDBFactory();
    const seed = cache(factory);
    await seed.commit(scope, "one", patch());
    await seed.commit(scope, "two", patch(1, "two"));
    seed.close();
    const second = cache(factory, { maxThreads: 2 });
    await Promise.all([second.read(scope, "one"), second.read(scope, "one")]);
    await second.read(scope, "two");
    const reads = spyOn(IDBDatabase.prototype, "transaction");
    expect(await second.read(scope, "one")).toBeDefined();
    expect(await second.read(scope, "two")).toBeDefined();
    expect(reads).not.toHaveBeenCalled();
  });

  describe("tabs that share the stored rows", () => {
    const turn = (slotId: string, position: number, text: string): CachePatch["put"][number] => ({
      revision: 1,
      slot: {
        kind: "ready",
        slotId,
        turnId: `turn_${slotId}`,
        position,
        messages: [{ id: `msg_${slotId}`, role: "assistant", parts: [{ type: "text", text }] }],
      },
    });
    const change = (
      projectionRevision: number,
      put: CachePatch["put"],
      options: { historyGeneration?: number; replace?: boolean; remove?: string[] } = {},
    ): CachePatch => ({
      checkpoint: {
        protocolVersion: 1,
        historyGeneration: options.historyGeneration ?? 0,
        projectionRevision,
        cursor: `cursor_${projectionRevision}`,
      },
      replace: options.replace ?? false,
      put,
      remove: options.remove ?? [],
    });
    async function twoTabs() {
      const factory = new IDBFactory();
      const ahead = cache(factory);
      const behind = cache(factory);
      await ahead.commit(scope, "thread", change(1, [turn("a", 0, "a1")], { replace: true }));
      await behind.read(scope, "thread");
      const stored = async () => {
        const value = await cache(factory).read(scope, "thread");
        return {
          revision: value?.checkpoint.projectionRevision,
          texts: value?.slots.map(({ slot }) =>
            slot.kind === "ready"
              ? slot.messages.flatMap(({ parts }) =>
                  parts.map((part) => (part.type === "text" ? part.text : part.type)),
                )[0]
              : slot.kind,
          ),
        };
      };
      return { factory, ahead, behind, stored };
    }

    test("a replacement deletes only slots absent from the new window", async () => {
      const { ahead, stored } = await twoTabs();
      await ahead.commit(scope, "thread", change(2, [turn("b", 1, "b2")]));
      const deletes = spyOn(IDBObjectStore.prototype, "delete");
      const next = change(3, [turn("b", 1, "b3"), turn("c", 2, "c3")], { replace: true });
      await ahead.commit(scope, "thread", next);
      expect(deletes.mock.calls).toHaveLength(1);
      expect(await stored()).toEqual({ revision: 3, texts: ["b3", "c3"] });
    });

    test("repeated writes count only the latest bytes of each turn towards eviction", async () => {
      const factory = new IDBFactory();
      const writer = cache(factory, { maxBytes: 1024 });
      const a = turn("a", 0, "first");
      const b = turn("b", 1, "b".repeat(450));
      await writer.commit(scope, "thread", change(1, [a, b], { replace: true }));
      await writer.commit(scope, "thread", change(2, [turn("b", 1, "c".repeat(450))]));
      await writer.commit(scope, "thread", change(3, [turn("b", 1, "d".repeat(450)), a]));
      expect((await cache(factory).read(scope, "thread"))?.checkpoint.projectionRevision).toBe(3);
      await writer.commit(scope, "thread", change(4, [turn("a", 0, "界".repeat(180))]));
      expect(await cache(factory).read(scope, "thread")).toBeUndefined();
    });

    test.each([true, false])("a tab that lags keeps newer turns (replace: %p)", async (replace) => {
      const { ahead, behind, stored } = await twoTabs();
      await ahead.commit(scope, "thread", change(5, [turn("a", 0, "a5"), turn("b", 1, "b5")]));
      await behind.commit(scope, "thread", change(3, [turn("a", 0, "a3")], { replace }));
      expect(await stored()).toEqual({ revision: 5, texts: ["a5", "b5"] });
      expect((await behind.read(scope, "thread"))?.checkpoint.projectionRevision).toBe(3);
    });

    test("a tab that has not seen a rewind does not bring its turns back", async () => {
      const { ahead, behind, stored } = await twoTabs();
      const rewound = change(6, [turn("c", 0, "c6")], { historyGeneration: 1, replace: true });
      await ahead.commit(scope, "thread", rewound);
      await behind.commit(scope, "thread", change(9, [turn("a", 0, "a9")]));
      expect(await stored()).toEqual({ revision: 6, texts: ["c6"] });
    });

    test("a tab stores all its turns over the older ones of another tab", async () => {
      const { ahead, behind, factory, stored } = await twoTabs();
      await ahead.commit(scope, "thread", change(2, [turn("b", 1, "b2")]));
      await cache(factory, { maxThreads: 1 }).commit(scope, "other", patch());
      await behind.commit(scope, "thread", change(1, [turn("a", 0, "a1")], { replace: true }));
      await ahead.commit(scope, "thread", change(3, [turn("a", 0, "a3")]));
      expect(await stored()).toEqual({ revision: 3, texts: ["a3", "b2"] });
      await ahead.commit(scope, "thread", change(4, [turn("b", 1, "b4")]));
      expect(await stored()).toEqual({ revision: 4, texts: ["a3", "b4"] });
    });

    test("ranges that two tabs loaded at one revision do not mix", async () => {
      const { ahead, behind, stored } = await twoTabs();
      const range = (slotId: string, position: number, endPosition: number) => ({
        revision: 2,
        slot: { kind: "deferred" as const, slotId, position, endPosition },
      });
      const start = change(2, [range("old", 0, 4), turn("e", 4, "e")], { replace: true });
      await ahead.commit(scope, "thread", start);
      await behind.commit(scope, "thread", start);
      await behind.commit(scope, "thread", change(2, [range("old", 0, 3), turn("d", 3, "d")]));
      await ahead.commit(scope, "thread", change(2, [turn("a", 0, "a")], { remove: ["old"] }));
      expect(await stored()).toEqual({ revision: 2, texts: ["deferred", "d", "e"] });
    });
  });

  test("LRU eviction never stores an incomplete incremental checkpoint", async () => {
    const factory = new IDBFactory();
    const first = cache(factory, { maxThreads: 1 });
    await first.commit(scope, "one", patch());
    await first.commit(scope, "two", patch());
    expect(await first.commit(scope, "one", patch(2))).toBe("missing");
    first.close();
    const second = cache(factory, { maxThreads: 1 });
    expect(await second.read(scope, "one")).toBeUndefined();
    expect(await second.read(scope, "two")).toBeDefined();
  });

  test("a thread evicted from IndexedDB caches again on its next update", async () => {
    const factory = new IDBFactory();
    const first = cache(factory, { maxThreads: 1 });
    const client = new NativeClient({
      scope,
      cache: first,
      openSocket: () => new WebSocket("ws://unused.invalid"),
      bootstrap: async () => bootstrap,
    });
    const one = client.thread("one");
    one.replay({ kind: "window", checkpoint: patch().checkpoint, slots: [patch().put[0]!.slot] });
    await client.loadCached("one");
    const two = client.thread("two");
    two.replay({ kind: "window", checkpoint: patch().checkpoint, slots: [patch().put[0]!.slot] });
    await client.loadCached("two");
    one.update({
      checkpoint: patch(2).checkpoint,
      changes: [
        {
          kind: "append-text",
          turnId: "turn",
          position: 1,
          messageId: "msg",
          partIndex: 0,
          text: " again",
        },
      ],
    });
    await client.loadCached("one");
    await client.dispose();
    first.close();
    const reopened = await cache(factory, { maxThreads: 1 }).read(scope, "one");
    expect(reopened?.checkpoint.projectionRevision).toBe(2);
    expect(reopened?.slots[0]?.slot).toMatchObject({
      messages: [{ parts: [{ text: "hello again" }] }],
    });
  });

  test("retains the newest write when eviction timestamps share a millisecond", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const factory = new IDBFactory();
      const first = cache(factory, { maxThreads: 1 });
      await first.commit(scope, "one", patch());
      await first.commit(scope, "two", patch());
      await first.commit(scope, "one", { ...patch(2, "cached again"), replace: true });
      first.close();
      const reopened = cache(factory, { maxThreads: 1 });
      expect((await reopened.read(scope, "one"))?.checkpoint.projectionRevision).toBe(2);
      expect(await reopened.read(scope, "two")).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  test("unsupported IndexedDB uses isolated memory cache", async () => {
    const first = cache(null);
    await first.commit(scope, "thread", patch());
    expect(first.persistent).toBe(false);
    expect(await first.read(scope, "thread")).toBeDefined();
    await first.purge(scope);
    expect(await first.read(scope, "thread")).toBeUndefined();
  });

  test("quota failure falls back without losing accepted in-memory state", async () => {
    const factory = new IDBFactory();
    const first = cache(factory);
    await first.commit(scope, "thread", patch());
    await first.saveDraft(scope, "draft:before", { text: "Before", skillIds: [] });
    const put = spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(() => {
      throw new DOMException("Quota full", "QuotaExceededError");
    });
    await first.commit(scope, "thread", patch(2, "accepted"));
    put.mockRestore();
    expect(first.persistent).toBe(false);
    expect((await first.read(scope, "thread"))?.checkpoint.projectionRevision).toBe(2);
    await first.saveDraft(scope, "draft:after", { text: "After", skillIds: [] });
    first.close();
    const reopened = cache(factory);
    expect(await reopened.read(scope, "thread")).toBeUndefined();
    expect((await reopened.readDraft(scope, "draft:before")).text).toBe("Before");
    expect((await reopened.readDraft(scope, "draft:after")).text).toBe("After");
    await first.purge(scope);
    expect(await first.read(scope, "thread")).toBeUndefined();
    expect(await draftRowKeys(factory)).toEqual([]);
  });

  test("bootstrap and drafts persist by principal and purge on logout", async () => {
    const factory = new IDBFactory();
    const first = cache(factory);
    await first.saveBootstrap(scope, bootstrap);
    await first.saveDraft(scope, "thread", { text: "unfinished", skillIds: [] });
    first.close();
    const second = cache(factory);
    expect((await second.readLatestBootstrap())?.scope).toEqual(scope);
    expect(await second.readDraft(scope, "thread")).toMatchObject({
      text: "unfinished",
      skillIds: [],
    });
    expect(await second.readDraft({ ...scope, principalId: "other" }, "thread")).toMatchObject({
      text: "",
      skillIds: [],
    });
    await second.purge(scope);
    expect(await second.readLatestBootstrap()).toBeUndefined();
    expect(await second.readDraft(scope, "thread")).toMatchObject({ text: "", skillIds: [] });
  });

  test("unchanged bootstrap retains catalog data without caching selected transcript twice", async () => {
    const first = cache();
    await first.saveBootstrap(scope, bootstrap);
    await first.saveBootstrap(scope, {
      ...bootstrap,
      catalog: { kind: "unchanged", revision: "catalog" },
      selectedThread: { kind: "window", checkpoint: patch().checkpoint, slots: [] },
    });
    const saved = await first.readLatestBootstrap();
    expect(saved?.bootstrap.catalog.kind).toBe("catalog");
    expect(saved?.bootstrap.selectedThread).toBeUndefined();
  });
});

async function openRaw(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open("lilac-native-v1", 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

test("malformed persisted slot is a cache miss instead of trusted display state", async () => {
  const factory = new IDBFactory();
  const first = cache(factory);
  await first.commit(scope, "thread", patch());
  first.close();
  const raw = await openRaw(factory);
  const tx = raw.transaction("slots", "readwrite");
  const complete = new Promise<void>((resolve) => {
    tx.oncomplete = () => resolve();
  });
  const request = tx.objectStore("slots").openCursor();
  request.onsuccess = () => {
    const cursor = request.result;
    if (cursor)
      cursor.update({ ...cursor.value, data: { revision: 2, slot: { kind: "invented" } } });
  };
  await complete;
  raw.close();
  expect(await cache(factory).read(scope, "thread")).toBeUndefined();
});

test("an aborted transaction never exposes its new checkpoint from persistent cache", async () => {
  const factory = new IDBFactory();
  const first = cache(factory);
  await first.commit(scope, "thread", patch());
  const original = IDBObjectStore.prototype.put;
  const putting = spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    const request = original.apply(this, args);
    if (this.name === "threads") this.transaction.abort();
    return request;
  });
  await first.commit(scope, "thread", patch(2));
  putting.mockRestore();
  expect(first.persistent).toBe(false);
  first.close();
  expect(await cache(factory).read(scope, "thread")).toBeUndefined();
});

test("structured composer identities survive cache reload", async () => {
  const factory = new IDBFactory();
  const first = cache(factory);
  const draft = {
    text: "/review current change",
    skillIds: ["repo_review"],
    commandId: "review",
    savedText: "/review current change",
  };
  await first.saveDraft(scope, "thread", draft);
  first.close();
  expect(await cache(factory).readDraft(scope, "thread")).toEqual(draft);
});

test.each([
  { modelId: "openai/gpt-5.1", commandId: "custom:review" },
  { modelId: "", commandId: "" },
])("a draft keeps its text with model $modelId and command $commandId", async (choice) => {
  const factory = new IDBFactory();
  const first = cache(factory);
  await first.saveDraft(scope, "draft:new", { text: "Unsent", skillIds: [], ...choice });
  first.close();
  const [saved] = await cache(factory).listLocalDrafts(scope);
  expect(saved?.draft.text).toBe("Unsent");
  expect(saved?.draft.modelId).toBe(choice.modelId || undefined);
  expect(saved?.draft.commandId).toBe(choice.commandId || undefined);
});

test("ready attachment references survive draft reload and are cleared with the draft", async () => {
  const factory = new IDBFactory();
  const first = cache(factory);
  const attachmentReferences = Array.from({ length: 33 }, (_, index) => ({
    key: `chip-${index}`,
    resourceId: `upload-${index}`,
    name: "notes.txt",
    type: "text/plain",
    size: 6,
  }));
  await first.saveDraft(scope, "thread", {
    text: attachmentReferences.map((item) => `[notes.txt](attachment:${item.key})`).join(" "),
    skillIds: [],
    attachmentReferences,
  });
  first.close();
  const reloaded = cache(factory);
  expect((await reloaded.readDraft(scope, "thread")).attachmentReferences).toEqual(
    attachmentReferences,
  );
  await reloaded.saveDraft(scope, "thread", { text: "", skillIds: [] });
  reloaded.close();
  expect((await cache(factory).readDraft(scope, "thread")).attachmentReferences).toBeUndefined();
});

test("legacy text-only draft rows retain text with empty selected skills", async () => {
  const factory = new IDBFactory();
  const first = cache(factory);
  await first.saveDraft(scope, "thread", { text: "existing draft", skillIds: ["skill"] });
  first.close();
  const raw = await openRaw(factory);
  const tx = raw.transaction("drafts", "readwrite");
  const complete = new Promise<void>((resolve) => {
    tx.oncomplete = () => resolve();
  });
  const request = tx.objectStore("drafts").openCursor();
  request.onsuccess = () => {
    const cursor = request.result;
    if (cursor)
      cursor.update({
        key: cursor.primaryKey,
        scopeKey: JSON.stringify(["install", "owner", 1, 1]),
        text: "existing draft",
        updatedAt: 1,
      });
  };
  await complete;
  raw.close();
  expect(await cache(factory).readDraft(scope, "thread")).toMatchObject({
    text: "existing draft",
    skillIds: [],
  });
});

test("local draft discovery survives reload and excludes server drafts and other principals", async () => {
  const factory = new IDBFactory();
  const first = cache(factory);
  const draft = {
    text: "**Unsent review**",
    skillIds: ["repo_review"],
    commandId: "review",
    savedText: "**Unsent review**",
    title: "Review notes",
    modelId: "fast-model",
  };
  await first.saveDraft(scope, "draft:local", draft);
  await first.saveDraft(scope, "server-thread", { text: "Existing chat draft", skillIds: [] });
  await first.saveDraft(scope, "draft:empty", { text: "  ", skillIds: [], title: "Empty draft" });
  await first.saveDraft({ ...scope, principalId: "other" }, "draft:private", {
    text: "Other person's draft",
    skillIds: [],
  });
  first.close();
  const second = cache(factory);
  expect(await second.listLocalDrafts(scope)).toEqual([{ threadId: "draft:local", draft }]);
  expect(await second.readDraft(scope, "draft:local")).toEqual(draft);
  await second.deleteDraft(scope, "draft:local");
  second.close();
  const third = cache(factory);
  expect(await third.listLocalDrafts(scope)).toEqual([]);
  expect((await third.readDraft(scope, "server-thread")).text).toBe("Existing chat draft");
  expect(await third.listLocalDrafts({ ...scope, principalId: "other" })).toHaveLength(1);
});

test("deleting a draft leaves other drafts intact in a read already in progress", async () => {
  const factory = new IDBFactory();
  const writer = cache(factory);
  await writer.saveDraft(scope, "draft:kept", { text: "kept", skillIds: [] });
  await writer.saveDraft(scope, "draft:deleted", { text: "deleted", skillIds: [] });
  const reader = cache(factory);
  const kept = reader.readDraft(scope, "draft:kept");
  const deleted = reader.readDraft(scope, "draft:deleted");
  const listed = reader.listLocalDrafts(scope);
  await reader.deleteDraft(scope, "draft:deleted");
  expect((await kept).text).toBe("kept");
  expect((await deleted).text).toBe("");
  expect((await listed).map(({ threadId }) => threadId)).toEqual(["draft:kept"]);
});

test("removing a conversation deletes its stored question drafts and no others", async () => {
  const factory = new IDBFactory();
  const removed = questionDraftKey("thread", "question", 0);
  const kept = ["thread2", questionDraftKey("thread2", "question", 0)];
  const writer = cache(factory);
  for (const key of [removed, ...kept])
    await writer.saveDraft(scope, key, { text: "Unsent", skillIds: [] });
  await cache(factory).remove(scope, "thread");
  expect(await cache(factory).listDraftedThreads(scope)).toEqual(new Set(kept));
  await writer.remove(scope, "thread");
  expect((await writer.readDraft(scope, removed)).text).toBe("");
});

test("a draft list read in progress omits a conversation removed meanwhile", async () => {
  const drafts = cache();
  await drafts.saveDraft(scope, "kept", { text: "kept", skillIds: [] });
  await drafts.saveDraft(scope, "removed", { text: "removed", skillIds: [] });
  const listed = drafts.listDraftedThreads(scope);
  const removal = drafts.remove(scope, "removed");
  expect(await listed).toEqual(new Set(["kept"]));
  await removal;
});

test("local drafts remain scoped and cloned when IndexedDB is unavailable", async () => {
  const first = cache(null);
  await first.saveDraft(scope, "draft:local", { text: "Unsent", skillIds: ["skill"] });
  await first.saveDraft(scope, "server-thread", { text: "Existing chat draft", skillIds: [] });
  const discovered = await first.listLocalDrafts(scope);
  discovered[0]!.draft.skillIds.push("mutated");
  expect((await first.listLocalDrafts(scope))[0]?.draft.skillIds).toEqual(["skill"]);
  expect(await first.listLocalDrafts({ ...scope, principalId: "other" })).toEqual([]);
  await first.deleteDraft(scope, "draft:local");
  expect(await first.listLocalDrafts(scope)).toEqual([]);
});

test("logout purges persisted local drafts and fences a discovery already in flight", async () => {
  const factory = new IDBFactory();
  const first = cache(factory);
  await first.saveDraft(scope, "draft:local", { text: "Unsent", skillIds: [] });
  first.close();
  const second = cache(factory);
  const discovery = second.listLocalDrafts(scope);
  await second.purge(scope);
  expect(await discovery).toEqual([]);
  second.close();
  expect(await cache(factory).listLocalDrafts(scope)).toEqual([]);
});

test("local draft discovery ignores malformed keys and forged scope indexes", async () => {
  const factory = new IDBFactory();
  const first = cache(factory);
  await first.saveDraft(scope, "draft:valid", { text: "Valid", skillIds: [] });
  first.close();
  const raw = await openRaw(factory);
  const tx = raw.transaction("drafts", "readwrite");
  const complete = new Promise<void>((resolve) => {
    tx.oncomplete = () => resolve();
  });
  const store = tx.objectStore("drafts");
  const scopeKey = JSON.stringify(["install", "owner", 1, 1]);
  const row = { scopeKey, text: "Unexpected draft", skillIds: [], updatedAt: 1 };
  store.put({ ...row, key: "malformed" });
  store.put({
    ...row,
    key: JSON.stringify([JSON.stringify(["install", "other", 1, 1]), "draft:private"]),
  });
  store.put({ ...row, key: JSON.stringify([scopeKey, "draft:corrupt"]), title: 42 });
  await complete;
  raw.close();
  expect((await cache(factory).listLocalDrafts(scope)).map((entry) => entry.threadId)).toEqual([
    "draft:valid",
  ]);
});

test("draft writes avoid reading all draft bodies until the storage cap requires eviction", async () => {
  const factory = new IDBFactory();
  const first = cache(factory, { maxDrafts: 2 });
  const getAll = spyOn(IDBIndex.prototype, "getAll");
  await first.saveDraft(scope, "draft:first", { text: "First", skillIds: [] });
  await first.saveDraft(scope, "draft:second", { text: "Second", skillIds: [] });
  await first.saveDraft(scope, "draft:first", { text: "First edited", skillIds: [] });
  expect(getAll).not.toHaveBeenCalled();
  await first.saveDraft(scope, "draft:third", { text: "Third", skillIds: [] });
  expect(getAll).toHaveBeenCalledTimes(1);
  getAll.mockRestore();
  first.close();
  const reopened = cache(factory, { maxDrafts: 2 });
  expect((await reopened.listLocalDrafts(scope)).length).toBe(2);
});

test("revoking a parent removes persisted child streams across cache instances and preserves other scopes", async () => {
  const factory = new IDBFactory();
  const first = cache(factory);
  const child = "subagent:thread:wfrun:child";
  const otherScope = { ...scope, principalId: "other" };
  await first.commit(scope, "thread", patch());
  await first.commit(scope, child, patch(1, "Child transcript"));
  await first.commit(otherScope, child, patch(1, "Other principal"));
  first.close();
  const second = cache(factory);
  await second.remove(scope, "thread");
  expect(await second.read(scope, "thread")).toBeUndefined();
  expect(await second.read(scope, child)).toBeUndefined();
  expect(await second.read(otherScope, child)).toBeDefined();
});

async function draftRowKeys(factory: IDBFactory): Promise<string[]> {
  const raw = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open("lilac-native-v1", 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
    const request = raw.transaction("drafts", "readonly").objectStore("drafts").getAllKeys();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  raw.close();
  return keys.map((key) => JSON.parse(String(key))[1] as string).sort();
}

test("clearing a draft deletes its row so empty drafts never evict real ones", async () => {
  const factory = new IDBFactory();
  const first = cache(factory, { maxDrafts: 2 });
  await first.saveDraft(scope, "kept", { text: "Keep me", skillIds: [] });
  await first.saveDraft(scope, "question", { text: "Typed answer", skillIds: [] });
  await first.saveDraft(scope, "question", { text: "", skillIds: [] });
  await first.saveDraft(scope, "cleared", { text: "  ", skillIds: [] });
  await first.saveDraft(scope, "newer", { text: "Newer", skillIds: [] });
  first.close();
  expect(await draftRowKeys(factory)).toEqual(["kept", "newer"]);
  const reopened = cache(factory, { maxDrafts: 2 });
  expect((await reopened.readDraft(scope, "kept")).text).toBe("Keep me");
  expect((await reopened.readDraft(scope, "question")).text).toBe("");
});

test("draft eviction counts each principal separately", async () => {
  const factory = new IDBFactory();
  const first = cache(factory, { maxDrafts: 2 });
  const other = { ...scope, principalId: "other" };
  await first.saveDraft(scope, "draft:mine-1", { text: "Mine 1", skillIds: [] });
  await first.saveDraft(scope, "draft:mine-2", { text: "Mine 2", skillIds: [] });
  await first.saveDraft(other, "draft:theirs-1", { text: "Theirs 1", skillIds: [] });
  await first.saveDraft(other, "draft:theirs-2", { text: "Theirs 2", skillIds: [] });
  first.close();
  const reopened = cache(factory, { maxDrafts: 2 });
  expect((await reopened.listLocalDrafts(scope)).map((entry) => entry.threadId).sort()).toEqual([
    "draft:mine-1",
    "draft:mine-2",
  ]);
});

test("in-memory drafts are capped per principal when IndexedDB is unavailable", async () => {
  const first = cache(null, { maxDrafts: 1 });
  const other = { ...scope, principalId: "other" };
  await first.saveDraft(scope, "draft:mine", { text: "Mine", skillIds: [] });
  await first.saveDraft(other, "draft:theirs", { text: "Theirs", skillIds: [] });
  expect((await first.readDraft(scope, "draft:mine")).text).toBe("Mine");
});

test("typing writes one draft row after the pause, and reads see every keystroke before it", async () => {
  const factory = new IDBFactory();
  const first = cache(factory, { draftWriteDelayMs: 60_000 });
  const put = spyOn(IDBObjectStore.prototype, "put");
  const saved: Promise<void>[] = [];
  for (const text of ["H", "He", "Hel", "Hello"])
    saved.push(first.saveDraft(scope, "thread", { text, skillIds: [] }));
  expect((await first.readDraft(scope, "thread")).text).toBe("Hello");
  expect(put).not.toHaveBeenCalled();
  await first.flushDrafts();
  await Promise.all(saved);
  expect(
    put.mock.calls.filter(([row]) => (row as { text?: string }).text !== undefined),
  ).toHaveLength(1);
  put.mockRestore();
  first.close();
  expect((await cache(factory).readDraft(scope, "thread")).text).toBe("Hello");
});

test("clearing a draft before its write lands leaves no row behind", async () => {
  const factory = new IDBFactory();
  const first = cache(factory, { draftWriteDelayMs: 60_000 });
  void first.saveDraft(scope, "draft:local", { text: "Unsent", skillIds: [] });
  expect((await first.listLocalDrafts(scope)).map((entry) => entry.threadId)).toEqual([
    "draft:local",
  ]);
  void first.saveDraft(scope, "draft:local", { text: "", skillIds: [] });
  expect(await first.listLocalDrafts(scope)).toEqual([]);
  await first.flushDrafts();
  expect(await draftRowKeys(factory)).toEqual([]);
});

test("merged patches match applying both in order", () => {
  const slot = (slotId: string, revision: number) => ({
    revision,
    slot: { kind: "deferred" as const, slotId, position: revision, endPosition: revision + 1 },
  });
  const checkpoint = (projectionRevision: number) => ({
    protocolVersion: 1 as const,
    historyGeneration: 0,
    projectionRevision,
    cursor: `cursor_${projectionRevision}`,
  });
  const first = { checkpoint: checkpoint(1), replace: false, put: [slot("a", 1)], remove: ["b"] };
  const next = {
    checkpoint: checkpoint(2),
    replace: false,
    put: [slot("b", 2)],
    remove: ["a", "c"],
  };
  expect(mergeCachePatches(first, next)).toEqual({
    checkpoint: checkpoint(2),
    replace: false,
    put: [slot("b", 2)],
    remove: ["a", "c"],
  });
  const replaced = { ...first, replace: true };
  expect(mergeCachePatches(replaced, next)).toEqual({
    checkpoint: checkpoint(2),
    replace: true,
    put: [slot("b", 2)],
    remove: [],
  });
  const reset = { ...next, replace: true };
  expect(mergeCachePatches(first, reset)).toBe(reset);
});

test("the sidebar reads every conversation with an unsent reply in one transaction", async () => {
  const factory = new IDBFactory();
  const first = cache(factory);
  await first.saveDraft(scope, "thread-a", { text: "Reply", skillIds: [] });
  await first.saveDraft(scope, "thread-b", { text: "", skillIds: ["skill"] });
  await first.saveDraft(scope, "draft:local", { text: "New conversation", skillIds: [] });
  await first.saveDraft({ ...scope, principalId: "other" }, "thread-c", {
    text: "x",
    skillIds: [],
  });
  first.close();
  const second = cache(factory, { draftWriteDelayMs: 60_000 });
  void second.saveDraft(scope, "thread-b", { text: "", skillIds: [] });
  const transactions = spyOn(IDBDatabase.prototype, "transaction");
  expect([...(await second.listDraftedThreads(scope))]).toEqual(["thread-a"]);
  expect(transactions).toHaveBeenCalledTimes(1);
  transactions.mockRestore();
});

async function withPage(
  run: (page: { hide: () => void; leave: () => void }) => Promise<void>,
): Promise<void> {
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const window = new EventTarget();
  Object.defineProperty(globalThis, "document", { value: document, configurable: true });
  Object.defineProperty(globalThis, "window", { value: window, configurable: true });
  try {
    await run({
      hide: () => {
        document.visibilityState = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
      },
      leave: () => window.dispatchEvent(new Event("pagehide")),
    });
  } finally {
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "window");
  }
}

for (const event of ["hide", "leave"] as const)
  test(`drafts typed just before the page ${event === "hide" ? "hides" : "unloads"} are saved`, async () => {
    const factory = new IDBFactory();
    await withPage(async (page) => {
      const first = cache(factory, { draftWriteDelayMs: 60_000 });
      const stored = first.saveDraft(scope, "cleared", { text: "Old", skillIds: [] });
      await first.flushDrafts();
      await stored;
      void first.saveDraft(scope, "thread", { text: "Typed before leaving", skillIds: [] });
      void first.saveDraft(scope, "cleared", { text: "", skillIds: [] });
      const commit = spyOn(IDBTransaction.prototype, "commit");
      page[event]();
      // A frozen or unloaded page runs no more script, so the handler must commit the writes itself.
      expect(commit).toHaveBeenCalledTimes(1);
      commit.mockRestore();
      first.close();
    });
    expect((await cache(factory).readDraft(scope, "thread")).text).toBe("Typed before leaving");
    expect(await draftRowKeys(factory)).toEqual(["thread"]);
  });

/** Resolves once the cache has begun to write the copy of a thread. */
function copyWriteBegins(): Promise<void> {
  const begun = Promise.withResolvers<void>();
  const { transaction } = IDBDatabase.prototype;
  spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
    this: IDBDatabase,
    ...options
  ) {
    const tx = transaction.apply(this, options);
    if (tx.objectStoreNames.contains("slots")) begun.resolve();
    return tx;
  });
  return begun.promise;
}

for (const state of ["waits", "has begun"] as const)
  test(`leaving while the write of a draft ${state} cancels open writes of thread copies`, async () => {
    const factory = new IDBFactory();
    await withPage(async (page) => {
      const first = cache(factory, { draftWriteDelayMs: 60_000 });
      await first.commit(scope, "thread", patch());
      const begun = copyWriteBegins();
      const abort = spyOn(IDBTransaction.prototype, "abort");
      void first.saveDraft(scope, "thread", { text: "Typed", skillIds: [] });
      const copied = first.commit(scope, "thread", patch());
      await begun;
      if (state === "has begun") void first.flushDrafts();
      page.leave();
      expect(abort).toHaveBeenCalledTimes(1);
      await copied;
      first.close();
    });
    expect((await cache(factory).readDraft(scope, "thread")).text).toBe("Typed");
  });

test("leaving without an unsaved draft lets the write of a thread copy end", async () => {
  const factory = new IDBFactory();
  await withPage(async (page) => {
    const first = cache(factory);
    const begun = copyWriteBegins();
    const abort = spyOn(IDBTransaction.prototype, "abort");
    const copied = first.commit(scope, "thread", patch());
    await begun;
    page.leave();
    await copied;
    expect(abort).not.toHaveBeenCalled();
    first.close();
  });
});

test("the write of a draft is committed in the same step that begins it", async () => {
  const first = cache(new IDBFactory(), { draftWriteDelayMs: 60_000 });
  await first.readDraft(scope, "thread");
  const steps: string[] = [];
  const { put } = IDBObjectStore.prototype;
  const { commit } = IDBTransaction.prototype;
  spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...options
  ) {
    steps.push("put");
    queueMicrotask(() => steps.push("next step"));
    return put.apply(this, options);
  });
  spyOn(IDBTransaction.prototype, "commit").mockImplementation(function (this: IDBTransaction) {
    steps.push("commit");
    commit.apply(this);
  });
  void first.saveDraft(scope, "thread", { text: "Typed", skillIds: [] });
  await first.flushDrafts();
  expect(steps).toEqual(["put", "commit", "next step"]);
  first.close();
});

function oversizedPatch(parts: number): CachePatch {
  const value = patch();
  const slot = value.put[0]!.slot;
  if (slot.kind !== "ready") throw new Error("expected a ready slot");
  slot.messages[0]!.parts = Array.from({ length: parts }, (_, index) => ({
    type: "text" as const,
    text: `part ${index}`,
  }));
  return value;
}

test("a stored slot past the wire part cap still reads back from the cache", async () => {
  const factory = new IDBFactory();
  const first = cache(factory);
  await first.commit(scope, "thread", oversizedPatch(129));
  first.close();
  const value = await cache(factory).read(scope, "thread");
  const slot = value?.slots[0]?.slot;
  expect(slot?.kind === "ready" ? slot.messages[0]?.parts.length : undefined).toBe(129);
});

test("replacing an oversized stored slot subtracts its bytes from the thread total", async () => {
  const factory = new IDBFactory();
  const first = cache(factory);
  await first.commit(scope, "thread", oversizedPatch(129));
  await first.commit(scope, "thread", patch(2, "short"));
  first.close();
  const raw = await openRaw(factory);
  const [thread, slots] = await Promise.all(
    (["threads", "slots"] as const).map(
      (store) =>
        new Promise<{ bytes: number }[]>((resolve, reject) => {
          const request = raw.transaction(store, "readonly").objectStore(store).getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        }),
    ),
  );
  raw.close();
  expect(thread?.[0]?.bytes).toBe(slots?.reduce((sum, row) => sum + row.bytes, 0));
});

describe("projection version changes", () => {
  function openRaw(factory: IDBFactory): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = factory.open("lilac-native-v1", 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  test("keep drafts and discard replay rows written before the bump", async () => {
    const factory = new IDBFactory();
    const seed = cache(factory);
    await seed.saveDraft(scope, "seed", { text: "seed", skillIds: [] });
    seed.close();
    // Rows as an older bundle wrote them, under the projection version 1 scope key.
    const v1Scope = JSON.stringify(["install", "owner", 1, 1]);
    const db = await openRaw(factory);
    const tx = db.transaction(["threads", "slots", "drafts"], "readwrite");
    const drafts = tx.objectStore("drafts");
    for (const [threadId, text] of [
      ["thread", "unsent reply"],
      ["draft:new", "new conversation"],
    ]) {
      drafts.put({
        key: JSON.stringify([v1Scope, threadId]),
        scopeKey: v1Scope,
        text,
        skillIds: [],
        updatedAt: Date.now(),
      });
    }
    const threadKey = JSON.stringify([v1Scope, "old"]);
    tx.objectStore("threads").put({
      key: threadKey,
      scopeKey: v1Scope,
      threadId: "old",
      checkpoint: patch().checkpoint,
      updatedAt: 1,
      bytes: 10,
    });
    await new Promise((resolve) => (tx.oncomplete = resolve));
    db.close();

    const reopened = cache(factory);
    expect((await reopened.readDraft(scope, "thread")).text).toBe("unsent reply");
    expect((await reopened.listLocalDrafts(scope)).map((entry) => entry.draft.text)).toEqual([
      "new conversation",
    ]);
    expect(await reopened.read(scope, "old")).toBeUndefined();
  });

  async function seedVersion3(factory: IDBFactory): Promise<void> {
    const seed = cache(factory);
    await seed.commit(scope, "current", patch());
    seed.close();
    const db = await openRaw(factory);
    const tx = db.transaction(["threads", "slots"], "readwrite");
    for (const principal of ["owner", "other"]) {
      const scopeKey = JSON.stringify(["install", principal, 1, 3]);
      for (const threadId of ["old", "kept"]) {
        const key = JSON.stringify([scopeKey, threadId]);
        const { checkpoint, put } = patch();
        tx.objectStore("threads").put({
          key,
          scopeKey,
          threadId,
          checkpoint,
          updatedAt: 1,
          bytes: 10,
        });
        tx.objectStore("slots").put({
          key: JSON.stringify([key, "latest"]),
          threadKey: key,
          scopeKey,
          data: put[0],
          bytes: 10,
        });
      }
    }
    await new Promise((resolve) => (tx.oncomplete = resolve));
    db.close();
  }
  async function storedThreads(factory: IDBFactory, store: "threads" | "slots") {
    const db = await openRaw(factory);
    const request = db.transaction(store).objectStore(store).getAll();
    await new Promise((resolve) => (request.onsuccess = resolve));
    db.close();
    return request.result
      .map((row) => {
        const [scopeKey, threadId] = JSON.parse(store === "threads" ? row.key : row.threadKey);
        return [JSON.parse(scopeKey)[1], threadId].join(":");
      })
      .sort();
  }

  test("removing a conversation removes the copy of an earlier version", async () => {
    const factory = new IDBFactory();
    await seedVersion3(factory);
    const first = cache(factory);
    await first.remove(scope, "old");
    first.close();
    const kept = ["other:kept", "other:old", "owner:current", "owner:kept"];
    expect(await storedThreads(factory, "threads")).toEqual(kept);
    expect(await storedThreads(factory, "slots")).toEqual(kept);
  });

  test("signing out removes the copies of earlier versions", async () => {
    const factory = new IDBFactory();
    await seedVersion3(factory);
    const first = cache(factory);
    await first.purge(scope);
    first.close();
    expect(await storedThreads(factory, "threads")).toEqual(["other:kept", "other:old"]);
    expect(await storedThreads(factory, "slots")).toEqual(["other:kept", "other:old"]);
  });
});

describe("failed draft storage", () => {
  function failDraftWrites(times: number) {
    const original = IDBObjectStore.prototype.put;
    let failures = 0;
    return spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      ...args
    ) {
      if (this.name === "drafts" && failures++ < times)
        throw new DOMException("Quota full", "QuotaExceededError");
      return original.apply(this, args);
    });
  }

  function failDeletes(times: number) {
    const original = IDBObjectStore.prototype.delete;
    let failures = 0;
    return spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (
      this: IDBObjectStore,
      ...args
    ) {
      if (failures++ < times) throw new DOMException("Read failed", "UnknownError");
      return original.apply(this, args);
    });
  }

  test("a conversation leaves the device although its first removal fails", async () => {
    const factory = new IDBFactory();
    const first = cache(factory);
    await first.commit(scope, "thread", patch());
    await first.saveDraft(scope, "thread", { text: "Private", skillIds: [] });
    await first.saveDraft(scope, "other", { text: "Kept", skillIds: [] });
    const remove = failDeletes(1);
    await first.remove(scope, "thread");
    remove.mockRestore();
    first.close();
    expect(await cache(factory).read(scope, "thread")).toBeUndefined();
    expect(await draftRowKeys(factory)).toEqual(["other"]);
  });

  test("the user learns that a conversation stays when its removal fails again", async () => {
    const factory = new IDBFactory();
    const first = cache(factory);
    await first.saveDraft(scope, "thread", { text: "Private", skillIds: [] });
    const failing = failDeletes(2);
    await expect(first.remove(scope, "thread")).rejects.toThrow("could not delete its copy");
    failing.mockRestore();
    expect(await draftRowKeys(factory)).toEqual(["thread"]);
    expect((await first.readDraft(scope, "thread")).text).toBe("Private");
  });

  test("a conversation leaves a browser without storage", async () => {
    await cache(null).remove(scope, "thread");
  });

  test.each([
    ["cleared", (drafts: WebNativeCache) => drafts.saveDraft(scope, "sent", emptyDraft)],
    ["deleted", (drafts: WebNativeCache) => drafts.deleteDraft(scope, "sent")],
  ])("a draft that is %s goes, or the user learns that it stays", async (_, drop) => {
    const factory = new IDBFactory();
    const first = cache(factory);
    await first.saveDraft(scope, "sent", { text: "Sent", skillIds: [] });
    const failing = failDeletes(4);
    await expect(drop(first)).rejects.toThrow("could not delete your draft");
    await expect(drop(first)).rejects.toThrow("could not delete your draft");
    expect(await draftRowKeys(factory)).toEqual(["sent"]);
    failing.mockRestore();
    const failingOnce = failDeletes(1);
    await drop(first);
    failingOnce.mockRestore();
    expect(await draftRowKeys(factory)).toEqual([]);
  });

  test("the user learns that a draft stays when the database does not open again", async () => {
    const factory = new IDBFactory();
    const first = cache(factory);
    await first.saveDraft(scope, "sent", { text: "Sent", skillIds: [] });
    first.close();
    const open = spyOn(factory, "open").mockImplementation(() => {
      throw new DOMException("Internal error", "UnknownError");
    });
    await expect(first.deleteDraft(scope, "sent")).rejects.toThrow("could not delete your draft");
    await cache(factory).deleteDraft(scope, "sent");
    open.mockRestore();
    expect(await draftRowKeys(factory)).toEqual(["sent"]);
  });

  test("a draft that was never stored goes without a warning", async () => {
    const factory = new IDBFactory();
    const first = cache(factory);
    const put = failDraftWrites(2);
    const saved = first.saveDraft(scope, "sent", { text: "Sent", skillIds: [] });
    await expect(saved).rejects.toThrow("could not save your draft");
    put.mockRestore();
    const failing = failDeletes(2);
    await first.deleteDraft(scope, "sent");
    failing.mockRestore();
    expect(await draftRowKeys(factory)).toEqual([]);
  });

  test("a draft that does not fit takes the space of cached threads", async () => {
    const factory = new IDBFactory();
    const first = cache(factory);
    await first.commit(scope, "thread", patch());
    const put = failDraftWrites(1);
    await first.saveDraft(scope, "thread", { text: "Unsent", skillIds: [] });
    put.mockRestore();
    first.close();
    const reopened = cache(factory);
    expect((await reopened.readDraft(scope, "thread")).text).toBe("Unsent");
    expect(await reopened.read(scope, "thread")).toBeUndefined();
  });

  test("a draft that cannot be stored is reported once and keeps the stored ones", async () => {
    const factory = new IDBFactory();
    const first = cache(factory);
    await first.saveDraft(scope, "draft:kept", { text: "Kept", skillIds: [] });
    const put = failDraftWrites(4);
    const save = (text: string) => first.saveDraft(scope, "draft:new", { text, skillIds: [] });
    await expect(save("A")).rejects.toThrow("could not save your draft");
    await save("AB");
    put.mockRestore();
    expect((await first.readDraft(scope, "draft:new")).text).toBe("AB");
    first.close();
    expect(await draftRowKeys(factory)).toEqual(["draft:kept"]);
  });

  test("a draft deleted while its write is retried stays deleted", async () => {
    const factory = new IDBFactory();
    const first = cache(factory);
    const put = failDraftWrites(1);
    const saved = first.saveDraft(scope, "draft:sent", { text: "Sent", skillIds: [] });
    await Promise.all([saved, first.deleteDraft(scope, "draft:sent")]);
    put.mockRestore();
    first.close();
    expect(await draftRowKeys(factory)).toEqual([]);
  });

  test("a connection that the browser closed is opened again", async () => {
    const factory = new IDBFactory();
    const first = cache(factory);
    await first.commit(scope, "thread", patch());
    const transaction = spyOn(IDBDatabase.prototype, "transaction").mockImplementationOnce(() => {
      throw new DOMException("The connection is closing", "InvalidStateError");
    });
    await first.saveDraft(scope, "thread", { text: "Unsent", skillIds: [] });
    transaction.mockRestore();
    expect(first.persistent).toBe(true);
    first.close();
    const reopened = cache(factory);
    expect((await reopened.readDraft(scope, "thread")).text).toBe("Unsent");
    expect(await reopened.read(scope, "thread")).toBeDefined();
  });

  test("the last text is stored after the browser closed the connection", async () => {
    const factory = new IDBFactory();
    await withPage(async (page) => {
      const first = cache(factory, { draftWriteDelayMs: 60_000 });
      await first.readDraft(scope, "thread");
      const db = Reflect.get(first, "database") as IDBDatabase;
      db.close();
      db.onclose?.(new Event("close"));
      await Reflect.get(first, "connection");
      void first.saveDraft(scope, "thread", { text: "Typed before leaving", skillIds: [] });
      const commit = spyOn(IDBTransaction.prototype, "commit");
      page.leave();
      expect(commit).toHaveBeenCalledTimes(1);
      commit.mockRestore();
      first.close();
    });
    expect((await cache(factory).readDraft(scope, "thread")).text).toBe("Typed before leaving");
  });

  test("a sign-out of an unknown user removes the rows of every user", async () => {
    const factory = new IDBFactory();
    const other = { ...scope, principalId: "other" };
    const first = cache(factory);
    for (const user of [scope, other]) {
      await first.commit(user, "thread", patch());
      await first.saveDraft(user, "thread", { text: "Private", skillIds: [] });
    }
    first.close();
    const second = cache(factory);
    void second.saveDraft(scope, "unsaved", { text: "Private", skillIds: [] });
    await second.purgeAll();
    for (const instance of [second, cache(factory)])
      for (const user of [scope, other]) {
        expect(await instance.read(user, "thread")).toBeUndefined();
        expect((await instance.readDraft(user, "thread")).text).toBe("");
        expect((await instance.readDraft(user, "unsaved")).text).toBe("");
      }
    expect(await draftRowKeys(factory)).toEqual([]);
  });

  test("a sign-out that cannot delete its rows deletes the database", async () => {
    const factory = new IDBFactory();
    const first = cache(factory);
    await first.saveDraft(scope, "thread", { text: "Private", skillIds: [] });
    const remove = spyOn(IDBObjectStore.prototype, "delete").mockImplementation(() => {
      throw new DOMException("Read failed", "UnknownError");
    });
    await first.purge(scope);
    remove.mockRestore();
    expect(await factory.databases()).toEqual([]);
  });

  test.each([
    ["fails is reported", "error" as const, "rejects"],
    ["waits for another tab is not reported", "blocked" as const, "resolves"],
  ])("a sign-out whose database deletion %s", async (_, event, outcome) => {
    const factory = new IDBFactory();
    const first = cache(factory);
    await first.saveDraft(scope, "thread", { text: "Private", skillIds: [] });
    const remove = failDeletes(Infinity);
    const drop = spyOn(factory, "deleteDatabase").mockImplementation(() => {
      const request = new IDBOpenDBRequest();
      queueMicrotask(() => request[`on${event}`]?.(new IDBVersionChangeEvent(event)));
      return request;
    });
    const settled = await first.purge(scope).then(
      () => "resolves",
      () => "rejects",
    );
    remove.mockRestore();
    drop.mockRestore();
    expect(settled).toBe(outcome);
  });
});
