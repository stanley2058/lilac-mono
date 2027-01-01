import {
  infiniteQueryOptions,
  queryOptions,
  type QueryClient,
  type InfiniteData,
} from "@tanstack/react-query";
import { updateDisplayMessage, type NativeClient } from "@stanley2058/lilac-client";
import {
  referenceHref,
  type ConversationReference,
  type DisplayMessage,
  type LiveUpdate,
  type NativeRpcOutputs,
  type ReadyTurnSlot,
  type ReferenceTurn,
} from "@stanley2058/lilac-client-protocol";

import { displayedMessageId } from "./turn-segments";

export type ReferencePage = NativeRpcOutputs["references"]["read"];
export type ReferenceCursor = { cursor: string; direction: "before" | "after" } | undefined;
export type ReferencePages = InfiniteData<ReferencePage, ReferenceCursor>;
export const olderReferencePage = (page: ReferencePage): ReferenceCursor =>
  page.nextCursor ? { cursor: page.nextCursor, direction: "before" } : undefined;
export const newerReferencePage = (page: ReferencePage): ReferenceCursor =>
  page.nextAfter ? { cursor: page.nextAfter, direction: "after" } : undefined;

type ReferenceClient = Pick<NativeClient, "rpc"> | undefined;

export function referenceThreadKey(target: ConversationReference) {
  return ["reference", target.surface, target.sessionId] as const;
}

function referenceQueryKey(target: ConversationReference, kind: "badge" | "preview" | "messages") {
  return [...referenceThreadKey(target), kind, referenceHref(target)] as const;
}

export function referenceOptions(client: ReferenceClient, target: ConversationReference) {
  return queryOptions({
    queryKey: referenceQueryKey(target, "badge"),
    queryFn: ({ signal }) => client!.rpc!.references.resolve(target, { signal }),
    retry: false,
  });
}

/** Kept apart from the panel's pages, whose refetch can start past the message and miss its removal. */
export function referencePreviewOptions(client: ReferenceClient, target: ConversationReference) {
  return queryOptions({
    queryKey: referenceQueryKey(target, "preview"),
    queryFn: ({ signal }) => client!.rpc!.references.read({ target }, { signal }),
    enabled: !!client?.rpc,
  });
}

export function referenceMessagesOptions(client: ReferenceClient, target: ConversationReference) {
  return infiniteQueryOptions({
    queryKey: referenceQueryKey(target, "messages"),
    initialPageParam: undefined as ReferenceCursor,
    queryFn: ({ pageParam, signal }) =>
      client!.rpc!.references.read({ target, ...pageParam }, { signal }),
    getNextPageParam: olderReferencePage,
    getPreviousPageParam: newerReferencePage,
    enabled: !!client?.rpc,
  });
}

/** A watch reset can finish after a revocation has cleared the page it was refreshing. */
export async function resetReferencePages(
  queries: QueryClient,
  target: ConversationReference,
  read: () => Promise<ReferencePage>,
  signal: AbortSignal,
) {
  const queryKey = referenceQueryKey(target, "messages");
  const previous = queries.getQueryData<ReferencePages>(queryKey);
  if (!previous) return;
  const page = await read();
  if (signal.aborted || queries.getQueryData(queryKey) !== previous) return;
  queries.setQueryData<ReferencePages>(queryKey, { pages: [page], pageParams: [undefined] });
}

/** Oldest to newest, without the overlap between pages. */
export function referenceContent(loaded: readonly ReferencePage[] | undefined) {
  const pages = loaded?.toReversed() ?? [];
  const messages = new Map<string, DisplayMessage>();
  const turns = new Map<number, ReferenceTurn>();
  for (const page of pages) {
    for (const message of page.messages) messages.set(message.id, message);
    for (const turn of page.turns ?? []) turns.set(turn.position, turn);
  }
  return { messages: [...messages.values()], turns: [...turns.values()] };
}

export type ReferenceRow =
  | { kind: "message"; key: string; messages: [DisplayMessage] }
  | { kind: "turn"; key: string; messages: DisplayMessage[]; slot: ReadyTurnSlot };

export function referenceRows(
  messages: readonly DisplayMessage[],
  turns: readonly ReferenceTurn[] = [],
): ReferenceRow[] {
  const byPosition = new Map(turns.map((turn) => [turn.position, turn]));
  const rows: ReferenceRow[] = [];
  for (const message of messages) {
    const turn = byPosition.get(message.metadata?.position ?? -1);
    if (!turn) {
      rows.push({ kind: "message", key: message.id, messages: [message] });
      continue;
    }
    const previous = rows.at(-1);
    if (previous?.kind === "turn" && previous.slot.turnId === turn.turnId) {
      previous.messages.push(message);
      continue;
    }
    const turnMessages = [message];
    rows.push({
      kind: "turn",
      key: turn.turnId,
      messages: turnMessages,
      slot: { kind: "ready", slotId: turn.turnId, ...turn, messages: turnMessages },
    });
  }
  return rows;
}

export function linkedMessageId(rows: readonly ReferenceRow[], targetMessageId: string) {
  for (const row of rows) {
    const message = row.messages.find(
      (item) =>
        item.id === targetMessageId || item.metadata?.reference?.messageId === targetMessageId,
    );
    if (!message) continue;
    if (row.kind === "message") return message.id;
    return displayedMessageId(row.messages, row.slot.state === "complete", message) ?? message.id;
  }
  return undefined;
}

function changeTurns(
  turns: readonly ReferenceTurn[],
  change: LiveUpdate["changes"][number],
  newest: boolean,
): readonly ReferenceTurn[] {
  if (change.kind === "remove") return turns.filter((turn) => turn.position !== change.position);
  if (change.kind === "insert") {
    if (!newest) return turns;
    const { turnId, position, state, startedAt, settledAt } = change.slot;
    return [...turns, { turnId, position, state, startedAt, settledAt }];
  }
  if (change.kind !== "turn-state") return turns;
  return turns.map((turn) =>
    turn.position === change.position
      ? {
          ...turn,
          state: change.state,
          startedAt: change.startedAt ?? turn.startedAt,
          settledAt: change.state === "running" ? undefined : (change.settledAt ?? turn.settledAt),
        }
      : turn,
  );
}

function positioned(message: DisplayMessage, position: number): DisplayMessage {
  return { ...message, metadata: { ...message.metadata, position } };
}

function changePage(
  page: ReferencePage,
  changes: LiveUpdate["changes"],
): ReferencePage | undefined {
  let messages = page.messages;
  let turns: readonly ReferenceTurn[] | undefined = page.turns;
  for (const change of changes) {
    turns = turns && changeTurns(turns, change, !page.nextAfter);
    if (change.kind === "turn-state") continue;
    if (change.kind === "remove") {
      messages = messages.filter((message) => message.metadata?.position !== change.position);
      continue;
    }
    if (change.kind === "remove-message") {
      messages = messages.filter((message) => message.id !== change.messageId);
      continue;
    }
    if (change.kind === "insert") {
      if (!page.nextAfter)
        messages = [
          ...messages,
          ...change.slot.messages.map((message) => positioned(message, change.slot.position)),
        ];
      continue;
    }
    if (change.kind === "append-message") {
      if (messages.some((message) => message.id === change.message.id)) continue;
      const before = messages.findIndex((message) => message.id === change.beforeMessageId);
      if (before >= 0) {
        messages = messages.toSpliced(before, 0, positioned(change.message, change.position));
        continue;
      }
      const firstPosition = messages[0]?.metadata?.position ?? change.position;
      if (!page.nextAfter && !change.beforeMessageId && change.position >= firstPosition) {
        const nextTurn = messages.findIndex(
          (message) => (message.metadata?.position ?? 0) > change.position,
        );
        const index = nextTurn < 0 ? messages.length : nextTurn;
        messages = messages.toSpliced(index, 0, positioned(change.message, change.position));
      }
      continue;
    }
    const index = messages.findIndex((message) => message.id === change.messageId);
    if (index < 0) continue;
    const updated = updateDisplayMessage(messages[index]!, change);
    if (!updated) return;
    messages = messages.with(index, updated);
  }
  return { ...page, messages, ...(turns ? { turns: [...turns] } : {}) };
}

export function updateReferencePages(
  data: ReferencePages,
  update: LiveUpdate,
  fromRevision: number,
): ReferencePages | undefined {
  const pages: ReferencePage[] = [];
  for (const page of data.pages) {
    const checkpoint = page.checkpoint;
    if (!checkpoint || checkpoint.historyGeneration !== update.checkpoint.historyGeneration) return;
    if (checkpoint.projectionRevision >= update.checkpoint.projectionRevision) {
      pages.push(page);
      continue;
    }
    if (checkpoint.projectionRevision !== fromRevision) return;
    const next = changePage(page, update.changes);
    if (!next) return;
    pages.push({ ...next, checkpoint: update.checkpoint });
  }
  return { ...data, pages };
}
