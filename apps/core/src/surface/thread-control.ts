import type { DisplayMessage } from "@stanley2058/lilac-client-protocol";
import type { Result } from "better-result";

import type { SurfaceOperationError } from "./adapter";

/** The authenticated user an agent run acts for, and the thread that run belongs to. */
export type ThreadControlCaller = {
  /** The user on the target surface, which may be an account linked to the run's own user. */
  readonly userId: string;
  readonly sourceThreadId: string;
  /** Set when the run is on another surface: its own user, who owns `sourceThreadId`. */
  readonly source?: { readonly platform: "native"; readonly userId: string };
  /** Set when a run on another surface reads this one thread through a relay, as its user. */
  readonly relayed?: boolean;
};

/** A thread on another surface whose run posted into this surface's thread. */
export type ThreadRelaySource = {
  readonly platform: "native";
  readonly threadId: string;
  readonly userId: string;
};

export type ThreadTimelineView = "messages" | "activity";

export type ThreadTimelineItem = {
  readonly id: string;
  readonly role: DisplayMessage["role"];
  readonly kind: "text" | "activity";
  readonly text: string;
  readonly truncated: boolean;
  /** Where `text` starts in the full item, when it is not the start. */
  readonly textOffset?: number;
  /** Pass with this item's id as `textOffset` to read the rest of a truncated item. */
  readonly nextTextOffset?: number;
  /** Who wrote a user message, on surfaces where several people share a thread. */
  readonly author?: string;
  /**
   * The state of the input this message carries, when it is not simply admitted: queued, still
   * uploading, `target-ended` for a steer whose run ended first, canceled, or failed.
   */
  readonly inputState?: string;
  readonly activity?: {
    readonly kind: "tool" | "thinking" | "workflow";
    readonly state: "running" | "complete" | "failed";
    readonly exitCode?: number;
  };
};

export type ThreadReadInput = {
  readonly view: ThreadTimelineView;
  readonly before?: string;
  readonly after?: string;
  /** Open the page around this item instead of at the newest one. */
  readonly around?: string;
  readonly limit: number;
  readonly maxCharsPerItem: number;
  /** Read only this item, starting at `textOffset`, instead of a page. */
  readonly item?: { readonly id: string; readonly textOffset: number };
};

export type ThreadReadResult = {
  readonly threadId: string;
  readonly title: string;
  readonly activeRunId: string | null;
  readonly items: readonly ThreadTimelineItem[];
  /** Older messages exist before this page. */
  readonly hasMore: boolean;
  /** Pass as `before` to read older messages. */
  readonly before?: string;
  /** Pass as `after` to read messages newer than this page, including ones yet to be written. */
  readonly after?: string;
};

export type ThreadSendMode = "auto" | "queue" | "steer";

export const THREAD_SEND_DISPOSITIONS = ["posted", "started", "queued", "steered"] as const;

export type ThreadSendResult = {
  /** `posted` means the message was delivered without running the thread's agent. */
  readonly disposition: (typeof THREAD_SEND_DISPOSITIONS)[number];
  readonly messageId: string;
  readonly runId?: string;
};

export type ThreadInterruptResult = {
  /** `ended` means the requested run had already finished; nothing was cancelled. */
  readonly status: "cancelled" | "idle" | "ended";
  readonly runId?: string;
};

/**
 * Lets an agent read, message, and stop another thread on the surface that started its run.
 * A surface without this port does not support cross-thread control. A surface may support
 * reads only and reject `send` and `interrupt`.
 */
export type SurfaceThreadControlPort = {
  /**
   * A read without a caller has no user's access behind it. Discord applies its channel allowlist,
   * as it does to every read. Native reads as agent memory: any retained thread, messages only.
   */
  read(
    caller: ThreadControlCaller | null,
    threadId: string,
    input: ThreadReadInput,
  ): Promise<Result<ThreadReadResult, SurfaceOperationError>>;
  send(
    caller: ThreadControlCaller,
    threadId: string,
    input: { readonly text: string; readonly mode: ThreadSendMode; readonly commandId?: string },
  ): Promise<Result<ThreadSendResult, SurfaceOperationError>>;
  interrupt(
    caller: ThreadControlCaller,
    threadId: string,
    input: { readonly runId?: string },
  ): Promise<Result<ThreadInterruptResult, SurfaceOperationError>>;
  /** Starts an empty thread owned by the caller. A surface without it cannot start threads. */
  create?(
    caller: ThreadControlCaller,
    input: { readonly title?: string; readonly commandId?: string },
  ): Promise<Result<{ readonly threadId: string; readonly title: string }, SurfaceOperationError>>;
  /** Threads on other surfaces that relayed into this thread, which its runs may read. */
  relaySources?(threadId: string): readonly ThreadRelaySource[];
};

export function boundTimelineText(
  text: string,
  maxChars: number,
  textOffset = 0,
): { text: string; truncated: boolean; textOffset?: number; nextTextOffset?: number } {
  const end = textOffset + maxChars;
  const offset = textOffset > 0 ? { textOffset } : {};
  if (text.length <= end) return { text: text.slice(textOffset), truncated: false, ...offset };
  return { text: text.slice(textOffset, end), truncated: true, ...offset, nextTextOffset: end };
}

/** The message id of a timeline item; activity items append the part id after a colon. */
export function timelineItemMessageId(itemId: string): string {
  const colon = itemId.indexOf(":");
  return colon < 0 ? itemId : itemId.slice(0, colon);
}

/** The position of an item, or of the first item its message id names. */
function timelineIndexOf(items: readonly ThreadTimelineItem[], id: string): number {
  const exact = items.findIndex((item) => item.id === id);
  if (exact >= 0) return exact;
  const messageId = timelineItemMessageId(id);
  return items.findIndex(
    (item) => item.id.startsWith(`${messageId}.`) || timelineItemMessageId(item.id) === messageId,
  );
}

function cursorPosition(cursor: string | undefined): number | undefined | null {
  if (cursor === undefined) return undefined;
  const value = Number(cursor);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Resolves a page of positions in a list of `total` items, or null for a cursor from another
 * list. Cursors are positions, so they stay valid while the list grows. Without a cursor the page
 * holds the newest items.
 */
export function timelineWindow(
  total: number,
  input: { readonly before?: string; readonly after?: string; readonly limit: number },
): { readonly start: number; readonly end: number } | null {
  const before = cursorPosition(input.before);
  const after = cursorPosition(input.after);
  if (before === null || after === null) return null;
  if (before !== undefined) {
    const end = Math.min(before, total);
    return { start: Math.max(0, end - input.limit), end };
  }
  if (after !== undefined) {
    const start = Math.min(after, total);
    return { start, end: Math.min(total, start + input.limit) };
  }
  return { start: Math.max(0, total - input.limit), end: total };
}

export function timelineCursors(window: { readonly start: number; readonly end: number }) {
  return {
    /** Older items exist before this page. */
    hasMore: window.start > 0,
    ...(window.start > 0 ? { before: String(window.start) } : {}),
    after: String(window.end),
  };
}

/** One page of a whole timeline, or null when its cursor or `around` item is not in it. */
export function pageTimeline(
  items: readonly ThreadTimelineItem[],
  input: Pick<ThreadReadInput, "before" | "after" | "around" | "limit">,
) {
  const window =
    input.around === undefined
      ? timelineWindow(items.length, input)
      : windowAround(items, input.around, input.limit);
  if (!window) return null;
  return { items: items.slice(window.start, window.end), ...timelineCursors(window) };
}

function windowAround(items: readonly ThreadTimelineItem[], id: string, limit: number) {
  const index = timelineIndexOf(items, id);
  if (index < 0) return null;
  const start = Math.max(0, index - Math.floor((limit - 1) / 2));
  return { start, end: Math.min(items.length, start + limit) };
}

/** Re-bounds one item of a full-text timeline from `textOffset`, for an item read. */
export function sliceTimelineItem(
  items: readonly ThreadTimelineItem[],
  item: NonNullable<ThreadReadInput["item"]>,
  maxChars: number,
): ThreadTimelineItem[] {
  const found = items.find((candidate) => candidate.id === item.id);
  if (!found) return [];
  return [{ ...found, ...boundTimelineText(found.text, maxChars, item.textOffset) }];
}

/**
 * Projects display messages into agent-readable items. `messages` keeps only text, and `activity`
 * also keeps tool calls, thinking, and workflow cards with their output.
 */
export function projectThreadTimeline(
  messages: readonly DisplayMessage[],
  view: ThreadTimelineView,
  maxCharsPerItem: number,
  inputState: (message: DisplayMessage) => string | undefined = () => undefined,
): ThreadTimelineItem[] {
  const items: ThreadTimelineItem[] = [];
  for (const message of messages) {
    const text = message.parts
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("");
    const state = inputState(message);
    if (text.trim())
      items.push({
        id: message.id,
        role: message.role,
        kind: "text",
        ...boundTimelineText(text, maxCharsPerItem),
        ...(state ? { inputState: state } : {}),
      });
    if (view !== "activity") continue;
    for (const part of message.parts) {
      if (part.type !== "data-activity") continue;
      const body = [part.data.label, part.data.detail, part.data.output]
        .filter((value): value is string => Boolean(value?.trim()))
        .join("\n");
      items.push({
        id: `${message.id}:${part.id}`,
        role: message.role,
        kind: "activity",
        ...boundTimelineText(body, maxCharsPerItem),
        activity: {
          kind: part.data.kind,
          state: part.data.state,
          ...(part.data.exitCode === undefined ? {} : { exitCode: part.data.exitCode }),
        },
      });
    }
  }
  return items;
}
