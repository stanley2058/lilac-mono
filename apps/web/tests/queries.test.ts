import { expect, test } from "bun:test";
import { InfiniteQueryObserver, QueryObserver, QueryClient } from "@tanstack/react-query";
import { NativeClient, type CacheScope } from "@stanley2058/lilac-client";
import type { NativeRpcOutputs } from "@stanley2058/lilac-client-protocol";
import {
  MODEL_CATALOG_KEY,
  refreshModelCatalog,
  participantOptions,
  threadOptions,
  configOptions,
  externalListOptions,
  externalReadOptions,
  profileOptions,
  subagentsOptions,
  composerDraftOptions,
  draftedThreadsOptions,
  removeComposerDrafts,
  updateComposerDraft,
  loadComposerDraft,
  searchOptions,
  userOptions,
  queueOptions,
  refreshQueue,
} from "../src/queries";

import { WebNativeCache } from "../src/cache";
import { questionDraftKey } from "../src/question-reply";
import {
  createSidebarListener,
  sidebarOptions,
  settledCountOptions,
  refreshSidebar,
} from "../src/sidebar-queries";
import { createThreadMetadataStore } from "../src/thread-metadata-store";

type Rpc = NonNullable<NativeClient["rpc"]>;
type QueryRPC = Partial<{ [K in keyof Rpc]: Partial<Rpc[K]> }>;
function clientWith(rpc: QueryRPC | (() => QueryRPC | undefined)) {
  const client = new NativeClient({
    scope: {
      installationId: "fixture",
      principalId: "owner",
      protocolVersion: 1,
      projectionVersion: 1,
    },
    openSocket: () => {
      throw new Error("No socket needed for query fixtures");
    },
    bootstrap: async () => {
      throw new Error("No bootstrap needed for query fixtures");
    },
  });
  Object.defineProperty(client, "rpc", { get: () => (typeof rpc === "function" ? rpc() : rpc) });
  return client;
}
function cache() {
  return new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: false } } });
}

test("switching and clearing searches aborts obsolete requests and keeps late results out of the active view", async () => {
  const first = Promise.withResolvers<NativeRpcOutputs["search"]["query"]>();
  const second = Promise.withResolvers<NativeRpcOutputs["search"]["query"]>();
  const signals: AbortSignal[] = [];
  const client = clientWith({
    search: {
      query: async ({ query }, options) => {
        if (options?.signal) signals.push(options.signal);
        return query === "first" ? first.promise : second.promise;
      },
    },
  });
  const queries = cache();
  const observer = new InfiniteQueryObserver(queries, searchOptions(client, "first"));
  const stop = observer.subscribe(() => {});
  observer.setOptions(searchOptions(client, "second"));
  expect(signals[0]?.aborted).toBe(true);
  second.resolve({ items: [], nextCursor: "second-page" });
  await queries.fetchInfiniteQuery(searchOptions(client, "second"));
  first.resolve({ items: [], nextCursor: "obsolete-page" });
  await first.promise;
  expect(observer.getCurrentResult().data?.pages[0]?.nextCursor).toBe("second-page");
  observer.setOptions({ ...searchOptions(client, ""), enabled: false });
  expect(observer.getCurrentResult().data).toBeUndefined();
  stop();
  queries.clear();
});

test("infinite people queries deduplicate concurrent page requests and carry the returned cursor", async () => {
  const cursors: (string | undefined)[] = [];
  const next = Promise.withResolvers<NativeRpcOutputs["users"]["list"]>();
  const client = clientWith({
    users: {
      list: async ({ cursor }) => {
        cursors.push(cursor);
        return cursor ? next.promise : { items: [], nextCursor: "more" };
      },
    },
  });
  const queries = cache();
  const options = userOptions(client);
  await queries.fetchInfiniteQuery(options);
  const observer = new InfiniteQueryObserver(queries, options);
  const stop = observer.subscribe(() => {});
  const first = observer.fetchNextPage({ cancelRefetch: false });
  const duplicate = observer.fetchNextPage({ cancelRefetch: false });
  next.resolve({ items: [] });
  await Promise.all([first, duplicate]);
  expect(cursors).toEqual([undefined, "more"]);
  expect(observer.getCurrentResult().data?.pages.length).toBe(2);
  expect(observer.getCurrentResult().hasNextPage).toBe(false);
  stop();
  queries.clear();
});

test("resubmitted searches fetch current results even within the ordinary cache freshness window", async () => {
  let requests = 0;
  const client = clientWith({
    search: { query: async () => ({ items: [], nextCursor: String(++requests) }) },
  });
  const queries = cache();
  const first = await queries.fetchInfiniteQuery(searchOptions(client, "same"));
  const second = await queries.fetchInfiniteQuery(searchOptions(client, "same"));
  expect(first.pages[0]?.nextCursor).toBe("1");
  expect(second.pages[0]?.nextCursor).toBe("2");
  queries.clear();
});

test("queue events during initial loading replace the obsolete request", async () => {
  const pending = Promise.withResolvers<NativeRpcOutputs["runs"]["queue"]>();
  let requests = 0;
  let initialSignal: AbortSignal | undefined;
  const client = clientWith({
    runs: {
      queue: async (_input, options) => {
        requests++;
        if (requests === 1) {
          initialSignal = options?.signal;
          return pending.promise;
        }
        return { items: [] };
      },
    },
  });
  const queries = cache();
  const observer = new QueryObserver(queries, queueOptions(client, "thread"));
  const stop = observer.subscribe(() => {});
  await refreshQueue(queries, "thread");
  expect(initialSignal?.aborted).toBe(true);
  expect(requests).toBe(2);
  expect(observer.getCurrentResult().isSuccess).toBe(true);
  pending.resolve({ items: [] });
  await pending.promise;
  expect(requests).toBe(2);
  stop();
  queries.clear();
});

const unread = {
  id: "first",
  title: "First",
  displayStatus: "completed" as const,
  starterId: "owner",
  capabilities: { read: true, edit: true, share: true },
  revision: 1,
  updatedAt: 1,
  archived: false,
};

test("sidebar refresh cancels a stale initial read before fetching new membership", async () => {
  const pending = Promise.withResolvers<NativeRpcOutputs["sidebar"]["list"]>();
  let requests = 0;
  let initialSignal: AbortSignal | undefined;
  const client = clientWith({
    sidebar: {
      list: async (_input, options) => {
        if (++requests === 1) {
          initialSignal = options?.signal;
          return pending.promise;
        }
        return { items: [], total: 7 };
      },
    },
  });
  const queries = cache();
  const store = createThreadMetadataStore();
  const observer = new InfiniteQueryObserver(
    queries,
    sidebarOptions(client, "active", true, store),
  );
  const stop = observer.subscribe(() => {});
  await refreshSidebar(queries);
  expect(initialSignal?.aborted).toBe(true);
  expect(requests).toBe(2);
  pending.resolve({ items: [unread], total: 1 });
  await pending.promise;
  expect(observer.getCurrentResult().data?.pages[0]?.total).toBe(7);
  expect(store.getState().threads.size).toBe(0);
  stop();
  queries.clear();
});

test("duplicate thread and catalog reports share a sidebar read only while it is in flight", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const slow = Promise.withResolvers<NativeRpcOutputs["sidebar"]["list"]>();
  let requests = 0;
  const client = clientWith({
    sidebar: {
      list: async (_input, options) => {
        if (++requests !== 2) return { items: [], total: requests };
        started.resolve(options!.signal!);
        return slow.promise;
      },
    },
  });
  const queries = cache();
  const observer = new InfiniteQueryObserver(
    queries,
    sidebarOptions(client, "active", true, createThreadMetadataStore()),
  );
  const stop = observer.subscribe(() => {});
  await observer.refetch();
  const notify = createSidebarListener(queries);
  const refresh = notify({ kind: "thread", thread: unread });
  const signal = await started.promise;
  await notify({ kind: "thread", thread: { ...unread } });
  expect(requests).toBe(2);
  expect(signal.aborted).toBe(false);
  const newer = { ...unread, revision: 2, updatedAt: 2 };
  await notify({ kind: "thread", thread: newer });
  expect(signal.aborted).toBe(true);
  slow.resolve({ items: [unread], total: 99 });
  await refresh;
  expect(observer.getCurrentResult().data?.pages[0]?.total).toBe(3);
  await notify({ kind: "thread", thread: newer });
  expect(requests).toBe(4);
  await notify({ kind: "removed", threadId: unread.id });
  expect(requests).toBe(5);
  stop();
  queries.clear();
});

test("live activity follows the newest matching sidebar section after settling and reopening", async () => {
  const queries = cache();
  const notify = createSidebarListener(queries);
  const updates = { ...unread, revision: 2, updatedAt: 2 };
  const snapshot = { pages: [{ items: [unread], total: 1 }], pageParams: [undefined] };
  const active = ["sidebar", "active"];
  const settled = ["sidebar", "settled"];
  queries.setQueryData(settled, snapshot, { updatedAt: 1 });
  queries.setQueryData(active, snapshot, { updatedAt: 2 });
  await notify({ kind: "thread", thread: updates });
  expect(queries.getQueryState(active)?.isInvalidated).toBe(false);
  queries.setQueryData(settled, snapshot, { updatedAt: 3 });
  await notify({ kind: "thread", thread: updates });
  expect(queries.getQueryState(active)?.isInvalidated).toBe(true);
  queries.setQueryData(active, snapshot, { updatedAt: 4 });
  await notify({ kind: "thread", thread: { ...updates, archived: true } });
  expect(queries.getQueryState(active)?.isInvalidated).toBe(true);
  queries.clear();
});

test("a pending sidebar read preserves live receipts and removals but accepts higher revisions", async () => {
  const pending = Promise.withResolvers<NativeRpcOutputs["sidebar"]["list"]>();
  const client = clientWith({ sidebar: { list: () => pending.promise } });
  const newer = { ...unread, id: "newer" };
  const removed = { ...unread, id: "removed" };
  const store = createThreadMetadataStore([unread, newer, removed]);
  const queries = cache();
  const loading = queries.fetchInfiniteQuery(sidebarOptions(client, "active", true, store));
  store.getState().put([
    { ...unread, displayStatus: "idle" },
    { ...newer, displayStatus: "idle" },
  ]);
  store.getState().remove(removed.id);
  pending.resolve({ items: [unread, removed, { ...newer, revision: 2 }], total: 3 });
  await loading;
  const { threads } = store.getState();
  expect(threads.get(unread.id)?.displayStatus).toBe("idle");
  expect(threads.has(removed.id)).toBe(false);
  expect(threads.get(newer.id)?.revision).toBe(2);
  queries.clear();
});

test("loading another sidebar page preserves a read receipt for the first page", async () => {
  const client = clientWith({
    sidebar: {
      list: async ({ cursor }) =>
        cursor
          ? { items: [{ ...unread, id: "second" }], total: 2 }
          : { items: [unread], total: 2, nextCursor: "more" },
    },
  });
  const store = createThreadMetadataStore();
  const queries = cache();
  const options = sidebarOptions(client, "active", true, store);
  const observer = new InfiniteQueryObserver(queries, options);
  const stop = observer.subscribe(() => {});
  await queries.fetchInfiniteQuery(options);
  expect(store.getState().threads.get("first")?.displayStatus).toBe("completed");
  store.getState().put([{ ...unread, displayStatus: "idle" }]);
  await observer.fetchNextPage();
  expect(store.getState().threads.get("first")?.displayStatus).toBe("idle");
  expect(store.getState().threads.get("second")?.displayStatus).toBe("completed");
  stop();
  queries.clear();
});

test("late draft hydration cannot overwrite a newer edit or another thread's draft", async () => {
  const queries = cache();
  const pending = Promise.withResolvers<{ text: string; skillIds: string[] }>();
  const scope: CacheScope = {
    installationId: "fixture",
    principalId: "owner",
    protocolVersion: 1,
    projectionVersion: 1,
  };
  const storage = {
    readDraft: () => pending.promise,
    saveDraft: async () => {},
    listLocalDrafts: async () => [],
    deleteDraft: async () => {},
  };
  const a = composerDraftOptions(scope, "a", storage);
  const b = composerDraftOptions(scope, "b", storage);
  const hydration = queries.prefetchQuery(a);
  updateComposerDraft(queries, "b", { text: "Other thread", skillIds: [], attachments: [] });
  updateComposerDraft(queries, "a", { text: "Rewound input", skillIds: [], attachments: [] });
  pending.resolve({ text: "Old persisted draft", skillIds: [] });
  await hydration;
  expect(queries.getQueryData(a.queryKey)?.text).toBe("Rewound input");
  expect(queries.getQueryData(b.queryKey)?.text).toBe("Other thread");
  queries.clear();
});

test("a saved answer loads before the reply is assembled and keeps edits made while it loads", async () => {
  const scope: CacheScope = {
    installationId: "fixture",
    principalId: "owner",
    protocolVersion: 1,
    projectionVersion: 1,
  };
  const saved = Promise.withResolvers<{ text: string; skillIds: string[] }>();
  const storage = {
    readDraft: () => saved.promise,
    saveDraft: async () => {},
    listLocalDrafts: async () => [],
    deleteDraft: async () => {},
  };
  const queries = cache();
  const reply = composerDraftOptions(scope, "thread:question:call:1", storage);
  const loading = loadComposerDraft(queries, reply);
  saved.resolve({ text: "Use the EU region", skillIds: ["deploy"] });
  const loaded = (await loading).unwrap();
  expect(loaded).toEqual({ text: "Use the EU region", skillIds: ["deploy"], attachments: [] });

  const other = Promise.withResolvers<{ text: string; skillIds: string[] }>();
  const edited = composerDraftOptions(scope, "thread:question:other:1", {
    ...storage,
    readDraft: () => other.promise,
  });
  const pending = loadComposerDraft(queries, edited);
  const typed = { text: "Typed while loading", skillIds: [], attachments: [] };
  updateComposerDraft(queries, "thread:question:other:1", typed);
  other.resolve({ text: "Older saved reply", skillIds: [] });
  expect((await pending).unwrap()).toEqual(typed);

  const failure = new Error("IndexedDB is unavailable");
  const broken = composerDraftOptions(scope, "thread:question:broken", {
    ...storage,
    readDraft: () => Promise.reject(failure),
  });
  const failed = await loadComposerDraft(queries, broken);
  expect(failed.isErr() && failed.error).toBe("IndexedDB is unavailable");
  queries.clear();
});

test("empty drafts stay cached when revisiting a thread", async () => {
  const queries = cache();
  let reads = 0;
  const options = composerDraftOptions(
    { installationId: "fixture", principalId: "owner", protocolVersion: 1, projectionVersion: 1 },
    "empty",
    {
      readDraft: async () => {
        reads++;
        return { text: "", skillIds: [] };
      },
      saveDraft: async () => {},
      listLocalDrafts: async () => [],
      deleteDraft: async () => {},
    },
  );
  await queries.ensureQueryData(options);
  await queries.ensureQueryData(options);
  expect(reads).toBe(1);
  expect(queries.getQueryData(options.queryKey)?.text).toBe("");
  queries.clear();
});

test("the drafts of a removed conversation do not come back with the conversation", async () => {
  const queries = cache();
  const scope: CacheScope = {
    installationId: "fixture",
    principalId: "owner",
    protocolVersion: 1,
    projectionVersion: 1,
  };
  const storage = new WebNativeCache({ indexedDB: null });
  const removed = ["shared", questionDraftKey("shared", "question", 0)];
  const kept = ["other", questionDraftKey("other", "question", 0)];
  const drafted = draftedThreadsOptions(scope, storage);
  const readText = async (key: string) =>
    (await queries.ensureQueryData(composerDraftOptions(scope, key, storage))).text;
  for (const key of [...removed, ...kept]) {
    await storage.saveDraft(scope, key, { text: "Unsent", skillIds: [] });
    expect(await readText(key)).toBe("Unsent");
  }
  await queries.ensureQueryData(drafted);

  await storage.remove(scope, "shared");
  removeComposerDrafts(queries, "shared");

  for (const key of removed) expect(await readText(key)).toBe("");
  for (const key of kept) expect(await readText(key)).toBe("Unsent");
  expect(queries.getQueryData(drafted.queryKey)).toEqual(new Set(kept));
  queries.clear();
});

test("draft handoff replaces sidebar hydration and retains live attachments when reopening", async () => {
  const queries = cache();
  const options = composerDraftOptions(
    { installationId: "fixture", principalId: "owner", protocolVersion: 1, projectionVersion: 1 },
    "created",
    {
      readDraft: async () => ({ text: "", skillIds: [] }),
      saveDraft: async () => {},
      listLocalDrafts: async () => [],
      deleteDraft: async () => {},
    },
  );
  await queries.ensureQueryData(options);
  const followUp = { text: "Also check this file", skillIds: [], attachments: ["live-upload"] };
  updateComposerDraft(queries, "created", followUp);
  const composer = new QueryObserver(queries, options);
  const stop = composer.subscribe(() => {});
  expect(composer.getCurrentResult().data).toEqual(followUp);
  stop();
  const reopened = new QueryObserver(queries, options);
  const stopReopened = reopened.subscribe(() => {});
  expect(reopened.getCurrentResult().data).toEqual(followUp);
  stopReopened();
  queries.clear();
});

test("collapsed settled queues fetch only counts across refreshes and load rows on expansion", async () => {
  const limits: number[] = [];
  const client = clientWith({
    sidebar: {
      list: async ({ limit }) => {
        limits.push(limit ?? 30);
        return { items: [], total: 42 };
      },
    },
  });
  const queries = cache();
  const store = createThreadMetadataStore();
  const list = new InfiniteQueryObserver(queries, sidebarOptions(client, "settled", false, store));
  const count = new QueryObserver(queries, settledCountOptions(client, true));
  const stopList = list.subscribe(() => {});
  const stopCount = count.subscribe(() => {});
  await queries.fetchQuery(settledCountOptions(client, true));
  expect(limits).toEqual([0]);
  await refreshSidebar(queries);
  expect(limits).toEqual([0, 0]);
  expect(count.getCurrentResult().data?.total).toBe(42);
  list.setOptions(sidebarOptions(client, "settled", true, store));
  await queries.fetchInfiniteQuery(sidebarOptions(client, "settled", true, store));
  expect(limits).toEqual([0, 0, 100]);
  list.setOptions(sidebarOptions(client, "settled", false, store));
  await refreshSidebar(queries);
  expect(limits).toEqual([0, 0, 100, 0]);
  stopList();
  stopCount();
  queries.clear();
});

test("cached query options use the replacement RPC and recover when created offline", async () => {
  let current: QueryRPC | undefined;
  let calls = 0;
  const connection = (name: string): QueryRPC => {
    const request = async () => {
      calls++;
      throw new Error(name);
    };
    return {
      participants: { list: request },
      threads: { get: request },
      users: { list: request },
      search: { query: request },
      config: { read: request },
      external: { list: request, read: request },
      runs: { queue: request },
      profile: { get: request },
      subagents: { list: request },
    };
  };
  const client = clientWith(() => current);
  const queries = cache();
  const participants = participantOptions(client, "thread");
  const thread = threadOptions(client, "thread");
  const users = userOptions(client);
  const search = searchOptions(client, "query");
  const config = configOptions(client, "core");
  const externalList = externalListOptions(client);
  const externalRead = externalReadOptions(client, "thread");
  const queue = queueOptions(client, "thread");
  const profile = profileOptions(client);
  const agents = subagentsOptions(client, "thread");
  const readAll = () =>
    Promise.allSettled([
      queries.fetchQuery(participants),
      queries.fetchQuery(thread),
      queries.fetchInfiniteQuery(users),
      queries.fetchInfiniteQuery(search),
      queries.fetchQuery(config),
      queries.fetchInfiniteQuery(externalList),
      queries.fetchInfiniteQuery(externalRead),
      queries.fetchQuery(queue),
      queries.fetchQuery(profile),
      queries.fetchInfiniteQuery(agents),
    ]);
  for (const name of [undefined, "first connection", undefined, "replacement connection"]) {
    current = name ? connection(name) : undefined;
    const previousCalls = calls;
    const results = await readAll();
    for (const result of results) {
      expect(result.status).toBe("rejected");
      if (result.status === "rejected")
        expect(result.reason.message).toBe(
          name ?? "Connection unavailable. Please retry when connected.",
        );
    }
    expect(calls - previousCalls).toBe(name ? 10 : 0);
  }
  queries.clear();
});

test("a catalog refresh during a picker's first load replaces the obsolete response", async () => {
  const queries = cache();
  const pending = Promise.withResolvers<string>();
  let requests = 0;
  let closed = 0;
  await queries.fetchQuery({
    queryKey: [MODEL_CATALOG_KEY, "config", ""],
    queryFn: () => ++closed,
  });
  const picker = new QueryObserver(queries, {
    queryKey: [MODEL_CATALOG_KEY, "list", "", "6.3", null],
    queryFn: () => (++requests === 1 ? pending.promise : "new"),
  });
  const stop = picker.subscribe(() => {});
  const refreshed = refreshModelCatalog(queries);
  pending.resolve("old");
  await refreshed;
  expect(requests).toBe(2);
  expect(picker.getCurrentResult().data).toBe("new");
  expect(closed).toBe(1);
  expect(queries.getQueryState([MODEL_CATALOG_KEY, "config", ""])?.isInvalidated).toBe(true);
  stop();
  queries.clear();
});
