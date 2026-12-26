import { createContext, useContext, useEffect, type ReactNode } from "react";
import { queryOptions, skipToken, useQuery } from "@tanstack/react-query";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { ListStart } from "lucide-react";
import type { NativeClient } from "@stanley2058/lilac-client";
import type { NativeRpcOutputs, NativeThread } from "@stanley2058/lilac-client-protocol";
import { useOptionalWorkspace, useWorkspace } from "../workspace-context";
import { useNativeOnline } from "../queries";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

const RecentContext = createContext<ReturnType<typeof timelineContext> | undefined>(undefined);
export const useRecentContext = () => useContext(RecentContext);

export function recentContextOptions(
  client: NativeClient | undefined,
  threadId: string | undefined,
) {
  return queryOptions({
    queryKey: ["recent-context", threadId],
    queryFn:
      client && threadId
        ? ({ signal }) => client.rpc!.threads.context({ threadId }, { signal })
        : skipToken,
  });
}

// Poll times and the session expiry change independently of the visible turn boundaries.
function timelineContext({
  historyGeneration,
  firstTurnPosition,
  summarizedBeforePosition,
  timestampGapMs,
}: NativeRpcOutputs["threads"]["context"]) {
  return { historyGeneration, firstTurnPosition, summarizedBeforePosition, timestampGapMs };
}

// A run fixes the context start. Poll for compaction while it streams, then refresh
// on settlement even if a fast reply skipped the running state.
export function dmContextTarget(
  thread: Pick<NativeThread, "id" | "kind" | "activeRunId" | "revision"> | undefined,
) {
  if (thread?.kind !== "dm") return;
  return {
    id: thread.id,
    activeRunId: thread.activeRunId,
    idleRevision: thread.activeRunId ? undefined : thread.revision,
  };
}

export function RecentContextProvider({
  threadId,
  fallbackThread,
  children,
}: {
  threadId: string;
  fallbackThread?: NativeThread;
  children: ReactNode;
}) {
  const { client, threadMetadata } = useWorkspace();
  const dm = useStore(
    threadMetadata,
    useShallow((state) => dmContextTarget(state.threads.get(threadId) ?? fallbackThread)),
  );
  const online = useNativeOnline(client);
  const query = useQuery({
    ...recentContextOptions(client, dm?.id),
    enabled: online && !!dm,
    refetchInterval: ({ state }) => {
      if (dm?.activeRunId) return 1000;
      return state.data?.expiresAt
        ? Math.min(30_000, Math.max(1, state.data.expiresAt - Date.now()))
        : 30_000;
    },
    select: timelineContext,
  });
  const { refetch } = query;
  useEffect(() => {
    if (online && dm) void refetch();
  }, [online, dm, refetch]);
  return <RecentContext value={query.data}>{children}</RecentContext>;
}

/**
 * A context read from before the turn settled cannot know whether the turn opened a window. A fast
 * reply can settle before the next poll, so the old "no window" answer must not mark a new context.
 */
export function contextCoversTurn(
  evaluatedAt: number | undefined,
  turn: { startedAt?: number; settledAt?: number },
): boolean {
  if (evaluatedAt === undefined) return false;
  const changedAt = turn.settledAt ?? turn.startedAt;
  return changedAt === undefined || evaluatedAt >= changedAt;
}

/**
 * Ends a DM timeline in the divider's space, so the divider appears and hides without moving the
 * turns. It shows only once a context read covers the latest turn.
 */
export function NextContextStartAfter({
  threadId,
  turn,
  show,
}: {
  threadId: string;
  turn: { startedAt?: number; settledAt?: number };
  show: boolean;
}) {
  const client = useOptionalWorkspace()?.client;
  const newContext = useQuery({
    ...recentContextOptions(client, threadId),
    enabled: false,
    select: (context) =>
      !context.active &&
      context.firstTurnPosition === null &&
      contextCoversTurn(context.evaluatedAt, turn),
  }).data;
  return <NextContextStart hidden={!show || !newContext} />;
}

export function ContextMessage({
  summarized,
  children,
}: {
  summarized?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      title={summarized ? "Represented in the context summary" : undefined}
      data-summarized={summarized || undefined}
    >
      {children}
    </div>
  );
}

function separatorTime(at: number): string {
  const date = new Date(at);
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
}

export function TimestampSeparator({ at, contextStart }: { at: number; contextStart?: boolean }) {
  return (
    <p
      data-ui="timestamp-separator"
      data-context-start={contextStart || undefined}
      className="flex items-center justify-center gap-1.5 px-6 pt-4 pb-1 text-xs text-muted-foreground"
    >
      <time dateTime={new Date(at).toISOString()}>{separatorTime(at)}</time>
      {contextStart ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className="flex p-0 border-0 bg-transparent text-inherit cursor-default"
                aria-label="Context starts here"
              />
            }
          >
            <ListStart className="size-3.5" aria-hidden />
          </TooltipTrigger>
          <TooltipContent>Context starts here</TooltipContent>
        </Tooltip>
      ) : null}
    </p>
  );
}

export function NextContextStart({ hidden }: { hidden?: boolean }) {
  return (
    <p
      data-ui="next-context-start"
      aria-hidden={hidden || undefined}
      className={`flex items-center gap-3 px-6 pt-3 pb-1 text-xs text-muted-foreground ${hidden ? "invisible" : ""}`}
    >
      <span className="flex-1 border-t border-border" aria-hidden />
      <span className="flex items-center gap-1.5">
        <ListStart className="size-3.5" aria-hidden />
        Next message starts a new context
      </span>
      <span className="flex-1 border-t border-border" aria-hidden />
    </p>
  );
}
