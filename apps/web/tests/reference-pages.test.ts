import { ORPCError } from "@orpc/client";
import {
  previewErrorMessage,
  referenceDenied,
  revokeReferenceThread,
  workspaceQueryCache,
} from "../src/connection-lifecycle";
import { expect, test } from "bun:test";
import { QueryClient, InfiniteQueryObserver } from "@tanstack/react-query";
import type { DisplayMessage } from "@stanley2058/lilac-client-protocol";
import {
  linkedMessageId,
  newerReferencePage,
  olderReferencePage,
  referenceContent,
  referenceThreadKey,
  resetReferencePages,
  referenceOptions,
  referenceMessagesOptions,
  referencePreviewOptions,
  referenceRows,
  updateReferencePages,
  type ReferencePages,
  type ReferencePage,
  type ReferenceCursor,
} from "../src/reference-pages";

const checkpoint = {
  protocolVersion: 1 as const,
  historyGeneration: 0,
  projectionRevision: 1,
  cursor: "revision1",
};
const message = (id: string, position = 0) => ({
  id,
  role: "assistant" as const,
  metadata: { position },
  parts: [{ type: "text" as const, text: id }],
});

test("loading newer reference messages retains the anchor and older history on query refetch", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = (ids: string[], nextCursor?: string, nextAfter?: string): ReferencePage => ({
    title: "Thread",
    messages: ids.map((id) => message(id)),
    messageFound: true,
    nextCursor,
    nextAfter,
    checkpoint,
  });
  const observer = new InfiniteQueryObserver(client, {
    queryKey: ["reference"],
    initialPageParam: undefined as ReferenceCursor,
    queryFn: async ({ pageParam }) => {
      if (!pageParam) return page(["anchor"], "older", "newer");
      if (pageParam.direction === "after") return page(["newer"], "anchor");
      return pageParam.cursor === "anchor"
        ? page(["anchor"], "older", "newer")
        : page(["older"], undefined, "anchor");
    },
    getNextPageParam: olderReferencePage,
    getPreviousPageParam: newerReferencePage,
  });
  const stop = observer.subscribe(() => {});
  await observer.refetch();
  await observer.fetchNextPage();
  await observer.fetchPreviousPage();
  await observer.refetch();
  expect(
    observer
      .getCurrentResult()
      .data?.pages.flatMap((page) => page.messages.map((message) => message.id)),
  ).toEqual(["newer", "anchor", "older"]);
  stop();
  client.clear();
});

test("streaming patches cached reference messages without refetching or replaying text twice", () => {
  const data: ReferencePages = {
    pageParams: [undefined, { cursor: "before", direction: "before" }],
    pages: [
      { title: "Thread", messages: [message("current", 2)], messageFound: true, checkpoint },
      {
        title: "Thread",
        messages: [message("older", 1)],
        nextAfter: "current",
        messageFound: true,
        checkpoint,
      },
    ],
  };
  const update = {
    checkpoint: { ...checkpoint, projectionRevision: 2, cursor: "revision2" },
    changes: [
      {
        kind: "append-text" as const,
        turnId: "turn",
        position: 2,
        messageId: "current",
        partIndex: 0,
        text: " token",
      },
    ],
  };
  const next = updateReferencePages(data, update, 1)!;
  expect(next.pages[0]?.messages[0]?.parts[0]).toEqual({ type: "text", text: "current token" });
  expect(next.pages[1]?.messages[0]).toBe(data.pages[1]?.messages[0]);
  expect(updateReferencePages(next, update, 1)?.pages[0]?.messages[0]?.parts[0]).toEqual({
    type: "text",
    text: "current token",
  });
  expect(
    updateReferencePages(
      data,
      { ...update, checkpoint: { ...update.checkpoint, historyGeneration: 1 } },
      1,
    ),
  ).toBeUndefined();
});

const turn = (position: number, state: "running" | "complete" = "complete") => ({
  turnId: `turn-${position}`,
  position,
  state,
  startedAt: 1_000,
  ...(state === "complete" ? { settledAt: 5_000 } : {}),
});

test("a turn split across pages becomes one row and keeps its timing", () => {
  const page = (ids: [string, number][], positions: number[]): ReferencePage => ({
    title: "Thread",
    messages: ids.map(([id, position]) => message(id, position)),
    turns: positions.map((position) => turn(position)),
    messageFound: true,
    checkpoint,
  });
  const { messages, turns } = referenceContent([
    page(
      [
        ["answer", 1],
        ["next", 2],
      ],
      [1, 2],
    ),
    page(
      [
        ["older", 0],
        ["question", 1],
      ],
      [0, 1],
    ),
  ]);
  const rows = referenceRows(messages, turns);
  expect(rows.map((row) => row.messages.map((item) => item.id))).toEqual([
    ["older"],
    ["question", "answer"],
    ["next"],
  ]);
  expect(rows[1]).toMatchObject({
    kind: "turn",
    key: "turn-1",
    slot: { turnId: "turn-1", state: "complete", startedAt: 1_000, settledAt: 5_000 },
  });
});

test("messages without a known turn keep separate rows", () => {
  const external = { ...message("external"), metadata: { externalRunId: "run" } };
  expect(referenceRows([external, message("first", 1), message("second", 1)])).toMatchObject([
    { kind: "message", key: "external" },
    { kind: "message", key: "first" },
    { kind: "message", key: "second" },
  ]);
});

test("a turn that settles while it is shown folds its work", () => {
  const data: ReferencePages = {
    pageParams: [undefined],
    pages: [
      {
        title: "Thread",
        messages: [message("work", 1)],
        turns: [turn(1, "running")],
        messageFound: true,
        checkpoint,
      },
    ],
  };
  const next = updateReferencePages(
    data,
    {
      checkpoint: { ...checkpoint, projectionRevision: 2, cursor: "revision2" },
      changes: [
        {
          kind: "turn-state",
          turnId: "turn-1",
          position: 1,
          state: "complete",
          settledAt: 9_000,
        },
        {
          kind: "insert",
          slot: {
            kind: "ready",
            slotId: "turn-2",
            turnId: "turn-2",
            position: 2,
            state: "pending",
            messages: [message("prompt", 2)],
          },
        },
      ],
    },
    1,
  )!;
  expect(next.pages[0]?.turns).toMatchObject([
    { turnId: "turn-1", state: "complete", startedAt: 1_000, settledAt: 9_000 },
    { turnId: "turn-2", state: "pending" },
  ]);
  expect(data.pages[0]?.turns?.[0]?.state).toBe("running");
});

test("a link to a folded message points at the one that shows it", () => {
  const tool = (id: string): DisplayMessage => ({
    ...message(id, 1),
    parts: [
      {
        type: "data-activity",
        id: `${id}-part`,
        data: { kind: "tool", label: id, state: "complete" },
      },
    ],
  });
  const image: DisplayMessage = {
    ...message("image", 1),
    parts: [
      {
        type: "data-resource",
        id: "image-part",
        data: {
          resourceId: "image",
          name: "plot.png",
          mediaType: "image/png",
          size: 1,
          state: "ready",
        },
      },
    ],
  };
  const answer: DisplayMessage = {
    ...message("answer", 1),
    metadata: { position: 1, phase: "final" },
  };
  const messages = [tool("search"), tool("read"), image, answer];
  const complete = referenceRows(messages, [turn(1)]);
  expect(linkedMessageId(complete, "read")).toBe("search");
  expect(linkedMessageId(complete, "image")).toBe("answer");
  expect(linkedMessageId(complete, "answer")).toBe("answer");
  expect(linkedMessageId(complete, "missing")).toBeUndefined();

  const incoming: DisplayMessage = {
    ...message("incoming", 1),
    metadata: { position: 1, phase: "final", inputId: "input" },
  };
  const delivered = referenceRows([incoming, image], [turn(1)]);
  expect(linkedMessageId(delivered, "image")).toBe("image");
  expect(linkedMessageId(delivered, "incoming")).toBe("incoming");

  const running = referenceRows(messages, [turn(1, "running")]);
  expect(linkedMessageId(running, "read")).toBe("search");
  expect(linkedMessageId(running, "image")).toBe("image");
});

test("revoking a thread clears all its badge, hover and panel targets", async () => {
  const client = new QueryClient({ queryCache: workspaceQueryCache() });
  const target = { surface: "native", sessionId: "thread" } as const;
  const keys = [
    referenceOptions(undefined, target).queryKey,
    referencePreviewOptions(undefined, { ...target, messageId: "a" }).queryKey,
    referenceMessagesOptions(undefined, {
      ...target,
      range: { startMessageId: "a", endMessageId: "b" },
    }).queryKey,
  ];
  const other = referenceOptions(undefined, { ...target, sessionId: "thread2" }).queryKey;
  const range = [...keys[2]!];
  async function fail(code: string) {
    const error = new ORPCError(code, { defined: true });
    await expect(
      client.fetchQuery({ queryKey: range, retry: false, queryFn: () => Promise.reject(error) }),
    ).rejects.toBe(error);
  }
  client.setQueryData([...other], "cached");
  for (const source of ["watch", "read"]) {
    for (const key of keys) client.setQueryData([...key], "cached");
    await fail("NOT_READY");
    expect(client.getQueryData(range)).toBe("cached");
    await fail("NOT_FOUND");
    expect(client.getQueryData(range)).toBeUndefined();
    expect(client.getQueryData([...keys[0]!])).toBe("cached");
    if (source === "watch") {
      expect(previewErrorMessage(new ORPCError("FORBIDDEN", { defined: true }))).toBe(
        referenceDenied,
      );
      revokeReferenceThread(client.getQueryCache(), referenceThreadKey(target));
    } else await fail("FORBIDDEN");
    for (const key of keys) expect(client.getQueryData([...key])).toBeUndefined();
    expect(client.getQueryData([...other])).toBe("cached");
  }
  client.clear();
});

test("a cursor failure only affects the panel and a late watch read cannot restore revoked data", async () => {
  const client = new QueryClient({ queryCache: workspaceQueryCache() });
  const target = { surface: "native", sessionId: "thread" } as const;
  const panel = referenceMessagesOptions(undefined, target).queryKey;
  const badge = referenceOptions(undefined, target).queryKey;
  client.setQueryData(badge, { title: "Cached" });
  const missing = new ORPCError("NOT_FOUND", {
    defined: true,
    message: "Message cursor is unavailable",
  });
  await expect(
    client.fetchQuery({
      queryKey: [...panel],
      retry: false,
      queryFn: () => Promise.reject(missing),
    }),
  ).rejects.toBe(missing);
  expect(client.getQueryData(badge)?.title).toBe("Cached");
  const page: ReferencePage = { title: "Thread", messageFound: true, messages: [] };
  client.setQueryData<ReferencePages>(panel, { pages: [page], pageParams: [undefined] });
  const late = Promise.withResolvers<ReferencePage>();
  const pending = resetReferencePages(
    client,
    target,
    () => late.promise,
    new AbortController().signal,
  );
  revokeReferenceThread(client.getQueryCache(), referenceThreadKey(target));
  late.resolve(page);
  await pending;
  expect(client.getQueryData(panel)).toBeUndefined();
  expect(client.getQueryData(badge)).toBeUndefined();
  client.clear();
});
