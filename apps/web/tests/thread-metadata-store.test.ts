import { expect, test } from "bun:test";
import type { ClientEvent } from "@stanley2058/lilac-client";
import type { NativeThread } from "@stanley2058/lilac-client-protocol";
import { shallow } from "zustand/vanilla/shallow";
import {
  createThreadMetadataStore,
  followClientThreads,
  threadHeaderDetails,
} from "../src/thread-metadata-store";
import { queueSource, sidebarArchiveChanges, sidebarSnapshot } from "../src/sidebar-order";

function thread(revision: number, title: string, archived = false): NativeThread {
  // Only the fields the store and the sidebar order compare matter here.
  return {
    id: "thread",
    title,
    archived,
    updatedAt: revision * 1000,
    revision,
  } as unknown as NativeThread;
}

test("a stale list page never replaces newer metadata", () => {
  const store = createThreadMetadataStore([thread(1, "First")]);
  store.getState().put([thread(3, "Renamed")]);
  store.getState().put([thread(2, "Older page")]);
  expect(store.getState().threads.get("thread")?.title).toBe("Renamed");
});

test("mounted cards and drag previews use the freshest row but leave local drafts alone", () => {
  const page = thread(3, "Page");
  const live = thread(4, "Renamed");
  expect(queueSource(page, live)).toBe(live);
  expect(queueSource(live, page)).toBe(live);
  expect(queueSource(page, undefined)).toBe(page);
  expect(queueSource(undefined, live)).toBeUndefined();
  const read = { ...page, displayStatus: "idle" as const };
  expect(queueSource(page, read)).toBe(read);
});

test("duplicate events keep row identity while viewer changes at the same revision still reach the sidebar", () => {
  const item: NativeThread = {
    ...thread(2, "Shared"),
    capabilities: { read: true, edit: true, share: false },
    preview: { role: "assistant", text: "Done" },
    displayStatus: "completed",
  };
  const store = createThreadMetadataStore([item]);
  let changes = 0;
  store.subscribe(() => changes++);
  store.getState().put([structuredClone(item)]);
  expect(changes).toBe(0);
  expect(store.getState().threads.get(item.id)).toBe(item);

  const rows = () =>
    sidebarSnapshot([{ section: "active", items: [item], updatedAt: 1 }], [], (id) =>
      store.getState().threads.get(id),
    ).active;
  const read: NativeThread = { ...item, displayStatus: "idle" };
  store.getState().put([read]);
  expect(rows()[0]?.source?.displayStatus).toBe("idle");
  const restricted = { ...read, capabilities: { ...read.capabilities, edit: false } };
  store.getState().put([restricted, structuredClone(restricted)]);
  expect(changes).toBe(2);
  expect(rows()[0]?.source?.capabilities.edit).toBe(false);
  expect(rows()[0]?.source).toBe(rows()[0]?.source);
});

test("streaming previews leave the chat header and queue subscriptions unchanged", () => {
  const open = { ...thread(1, "Open"), capabilities: { read: true, edit: true, share: false } };
  const other = { ...open, id: "other" };
  const pages = [{ items: [open, other] }];
  const store = createThreadMetadataStore(pages[0]!.items);
  let headers = 0;
  let queues = 0;
  store.subscribe((next, previous) => {
    if (
      !shallow(
        threadHeaderDetails(next.threads.get(open.id)),
        threadHeaderDetails(previous.threads.get(open.id)),
      )
    )
      headers++;
    if (
      !shallow(
        sidebarArchiveChanges(pages, next.threads),
        sidebarArchiveChanges(pages, previous.threads),
      )
    )
      queues++;
  });
  const { put } = store.getState();
  for (let revision = 2; revision <= 64; revision++) {
    const preview = { role: "assistant" as const, text: String(revision) };
    put([{ ...other, revision, preview }]);
    put([{ ...open, revision, preview }]);
  }
  expect(store.getState().threads.get(other.id)?.preview?.text).toBe("64");
  expect([headers, queues]).toEqual([0, 0]);
  put([{ ...open, revision: 65, title: "Renamed" }]);
  expect([headers, queues]).toEqual([1, 0]);
  put([{ ...other, revision: 65, archived: true }]);
  expect([headers, queues]).toEqual([1, 1]);
});

test("live updates reach the store and the sidebar rows read them over their page", () => {
  const store = createThreadMetadataStore();
  let listener: ((event: ClientEvent) => void) | undefined;
  const stop = followClientThreads(store, {
    subscribe: (callback) => {
      listener = callback;
      return () => {};
    },
  });
  listener!({ kind: "thread", thread: thread(4, "Renamed live") });
  const page = [thread(2, "Page copy")];
  const queues = sidebarSnapshot([{ section: "active", items: page, updatedAt: 1 }], [], (id) =>
    store.getState().threads.get(id),
  );
  expect(queues.active[0]?.source?.title).toBe("Renamed live");
  listener!({ kind: "thread", thread: thread(5, "Archived", true) });
  expect(
    sidebarSnapshot([{ section: "active", items: page, updatedAt: 1 }], [], (id) =>
      store.getState().threads.get(id),
    ).active,
  ).toEqual([]);
  listener!({ kind: "removed", threadId: "thread" });
  expect(store.getState().threads.has("thread")).toBe(false);
  stop();
});
