import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import type { DisplayMessage, ReferenceTurn } from "@stanley2058/lilac-client-protocol";
import { ArrowUpToLine, ArrowDownToLine } from "lucide-react";
import { CopyReferenceButton, useConversation } from "./ConversationReference";
import { useOptionalWorkspace } from "../workspace-context";
import { linkedMessageId, referenceRows } from "../reference-pages";
import { LinkedMessageContext, MessageServicesContext } from "./message-services";
import { messageSelector, revealMessage } from "./reveal-message";
import { Message, Turn } from "./Timeline";
import { useMessageServicesValue } from "./timeline-context";
import { Skeleton } from "./ui/skeleton";

function noop() {}

function ConversationDivider({
  messages,
  index,
}: {
  messages: readonly DisplayMessage[];
  index: number;
}) {
  const workspace = useOptionalWorkspace();
  const conversation = useConversation();
  function targetFor(message: DisplayMessage) {
    const ref = message.metadata?.reference ?? conversation;
    if (!ref) return;
    return { surface: ref.surface, sessionId: ref.sessionId, messageId: message.id };
  }
  async function rangeFor(message: DisplayMessage) {
    const target = targetFor(message);
    if (!target) return;
    if (workspace?.client.rpc) return workspace.client.rpc.references.range(target);
    const group = messages.filter(
      (item) => item.metadata?.externalRunId === message.metadata?.externalRunId,
    );
    const first = group[0];
    const last = group.at(-1);
    if (!first || !last) return;
    return {
      surface: target.surface,
      sessionId: target.sessionId,
      range: { startMessageId: first.id, endMessageId: last.id },
    };
  }
  return (
    <div
      className="mx-6 my-4 flex items-center gap-1"
      role="group"
      aria-label="Conversation divider"
    >
      <div className="h-px flex-1 bg-border" />
      <div className="flex">
        <CopyReferenceButton
          label="Copy link to thread above"
          disabled={!targetFor(messages[index - 1]!)}
          resolveTarget={() => rangeFor(messages[index - 1]!)}
        >
          <ArrowUpToLine />
        </CopyReferenceButton>
        <CopyReferenceButton
          label="Copy link to thread below"
          disabled={!targetFor(messages[index]!)}
          resolveTarget={() => rangeFor(messages[index]!)}
        >
          <ArrowDownToLine />
        </CopyReferenceButton>
      </div>
      <div className="h-px flex-1 bg-border" />
    </div>
  );
}

export function ExternalMessages({
  messages,
  turns,
  resourceUrl,
  loadDirection,
  hasMore,
  loading,
  onLoadMore,
  hasNewer = false,
  targetMessageId,
  padded = true,
}: {
  messages: readonly DisplayMessage[];
  /** Turns the messages belong to, which group them and fold their finished work. */
  turns?: readonly ReferenceTurn[];
  resourceUrl: (id: string) => string;
  loadDirection: "start" | "end";
  hasMore: boolean;
  loading: boolean;
  onLoadMore: () => void;
  /** Newer messages exist past the last one shown, so appended pages must not move the reader. */
  hasNewer?: boolean;
  targetMessageId?: string;
  padded?: boolean;
}) {
  const navigated = useRef<string>(undefined);
  const parent = useRef<HTMLDivElement>(null);
  const [positioning, setPositioning] = useState(0);
  const rows = useMemo(() => referenceRows(messages, turns), [messages, turns]);
  const services = useMessageServicesValue({
    canEdit: false,
    resourceUrl,
    onAction: noop,
    onReaction: noop,
  });
  const linked = useMemo(
    () => (targetMessageId ? linkedMessageId(rows, targetMessageId) : undefined),
    [rows, targetMessageId],
  );
  const getItemKey = useCallback((index: number) => rows[index]!.key, [rows]);
  const virtual = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: rows.length,
    getItemKey,
    getScrollElement: () => parent.current,
    estimateSize: () => 160,
    overscan: 3,
    anchorTo: "end",
    followOnAppend: !hasNewer,
    // Measure the tail before positioning the normal virtual window at the bottom.
    rangeExtractor: (range) => {
      if (positioning > 0) return defaultRangeExtractor(range);
      const tail: number[] = [];
      for (let index = Math.max(0, range.count - 5); index < range.count; index++) tail.push(index);
      return tail;
    },
  });
  useLayoutEffect(() => {
    if (positioning >= 2) return;
    virtual.scrollToEnd();
    setPositioning((value) => value + 1);
  });
  const seek = useEffectEvent(() => {
    const index = rows.findIndex((row) => row.messages.some((message) => message.id === linked));
    if (index >= 0) virtual.scrollToIndex(index, { align: "start" });
  });
  // The virtualizer keeps correcting toward its last target for seconds, which would pull back a
  // reader who scrolls away, so a finished reveal hands it the position already on screen.
  const release = useEffectEvent(() => {
    if (parent.current) virtual.scrollToOffset(parent.current.scrollTop);
  });
  const positioned = positioning >= 2;
  useLayoutEffect(() => {
    const viewport = parent.current;
    if (!linked || !positioned || !viewport || navigated.current === targetMessageId) return;
    let replaced = false;
    seek();
    const stop = revealMessage({
      viewport,
      selector: messageSelector(linked),
      topInset: 0,
      seek: () => seek(),
      onStop: () => {
        if (!replaced) navigated.current = targetMessageId;
        release();
      },
    });
    return () => {
      // A load can fold the linked message into another one mid-reveal, which then takes over.
      replaced = true;
      stop();
    };
  }, [linked, targetMessageId, positioned]);
  const total = virtual.getTotalSize();
  const offset = virtual.scrollOffset ?? 0;
  const remaining = total - offset - (virtual.scrollRect?.height ?? 0);
  const nearEdge = loadDirection === "start" ? offset < 160 : remaining < 160;
  const loadMore = useEffectEvent(onLoadMore);
  useEffect(() => {
    if (positioning < 2 || !nearEdge || !hasMore || loading) return;
    const viewport = parent.current;
    if (!viewport) return;
    const distance =
      loadDirection === "start"
        ? viewport.scrollTop
        : viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
    if (distance < 160) loadMore();
  }, [positioning, nearEdge, hasMore, loading, messages.length, loadDirection]);
  return (
    <div className="relative flex flex-1 min-h-0 flex-col">
      <div
        ref={parent}
        className="external-messages overflow-auto min-h-0 flex-1 relative [overflow-anchor:none]"
        role="log"
        aria-label="External conversation"
        data-compact={!padded || undefined}
        aria-busy={loading || undefined}
      >
        <div className="relative w-full" style={{ height: total }}>
          <MessageServicesContext value={services}>
            <LinkedMessageContext value={linked ?? null}>
              {virtual.getVirtualItems().map((item) => {
                const row = rows[item.index]!;
                return (
                  <div
                    key={item.key}
                    ref={virtual.measureElement}
                    data-index={item.index}
                    className="virtual-row absolute top-0 left-0 w-full"
                    style={{ transform: `translateY(${item.start}px)` }}
                  >
                    {row.kind === "turn" ? (
                      <div className="mx-auto max-w-[var(--ui-chat-width)]">
                        <Turn
                          slot={row.slot}
                          animateArrivals={false}
                          onRewind={noop}
                          onLoadMore={noop}
                        />
                      </div>
                    ) : (
                      <>
                        {item.index > 0 &&
                        row.messages[0].metadata?.externalRunId !==
                          rows[item.index - 1]!.messages.at(-1)!.metadata?.externalRunId ? (
                          <ConversationDivider
                            messages={messages}
                            index={messages.indexOf(row.messages[0])}
                          />
                        ) : null}
                        <div
                          className={`mx-auto max-w-[var(--ui-chat-width)] ${padded ? "px-6 max-workspace:px-4" : "px-3"}`}
                        >
                          <Message
                            message={row.messages[0]}
                            canEdit={false}
                            resourceUrl={resourceUrl}
                            onAction={noop}
                            onReaction={noop}
                          />
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </LinkedMessageContext>
          </MessageServicesContext>
        </div>
      </div>
      {loading ? (
        <div
          className="absolute top-0 inset-x-0 px-6 py-1 pointer-events-none"
          role="status"
          aria-label="Loading messages"
        >
          <Skeleton className="h-2 w-full" />
        </div>
      ) : null}
    </div>
  );
}
