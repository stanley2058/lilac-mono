import { ProviderIcon } from "./ProviderIcon";
import { SkeletonRows } from "./ui/skeleton";
import { AgentAvatar } from "./AgentAvatar";
import { LoadingSpinner } from "./ui/loading-spinner";
import { defaultRightPanel } from "../panel-store";
import {
  memo,
  useContext,
  useMemo,
  useEffect,
  useCallback,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useStore } from "zustand";
import type { NativeClient, NativeThreadStore } from "@stanley2058/lilac-client";
import { Bot, CircleAlert, CircleCheck, PanelRightClose, PanelRightOpen } from "lucide-react";
import type {
  DisplayMessage,
  ReadyTurnSlot,
  SubagentSummary,
  DisplayStreamTarget,
} from "@stanley2058/lilac-client-protocol";
import { useWorkspace } from "../workspace-context";
import { isSavedThread, subagentsOptions, useNativeOnline } from "../queries";
import {
  agentTabTarget,
  SubagentContext,
  subagentContextValue,
  latestAgents,
  latestRuns,
  subagentProfileName,
  subagentRelations,
  useSubagents,
  type SubagentRelations,
} from "./subagent-context";
import {
  activeNestedAgents,
  NestedAgentStack,
  nestedAgentsLabel,
  subagentTitle,
} from "./NestedAgents";
import { MessageIdentityContext } from "./message-identity";
import type { ActorIdentity } from "./ActorAvatar";
import { Turn, useSlot, useSlotIds } from "./Timeline";
import { loadTurnGap } from "../turn-gap";
import {
  DisplayStreamContext,
  MessageServicesContext,
  type MessageServices,
} from "./message-services";
import { Button } from "./ui/button";
import { WorkingText } from "./ui/working-text";
import { PanelToggleButton } from "./PanelToggleButton";
import "./subagent-panel.css";

const transcriptServices: MessageServices = {
  canEdit: false,
  resourceUrl: () => "",
  onAction: () => {},
  onReaction: () => {},
};
const ignoreTurnAction = () => {};

export function NativeSubagentProvider({
  threadId,
  running,
  foreground,
  children,
}: {
  threadId: string;
  running: boolean;
  foreground: boolean;
  children: ReactNode;
}) {
  const { client, panels } = useWorkspace();
  const online = useNativeOnline(client);
  const query = useInfiniteQuery({
    ...subagentsOptions(client, threadId),
    enabled: online && foreground,
    refetchInterval: (query) =>
      foreground &&
      (running ||
        query.state.data?.pages.some((page) =>
          page.items.some((agent) => agent.state === "running"),
        ))
        ? 2000
        : false,
  });
  const value = useMemo(
    () =>
      subagentContextValue(
        query.data?.pages.flatMap((page) => page.items) ?? [],
        (agent, aliasId) => panels.getState().openAgent(threadId, agent, aliasId),
      ),
    [query.data, panels, threadId],
  );
  // Agent tabs opened before their summary loaded are keyed by activity ID, and a hidden tab
  // does not watch the list, so the always-mounted provider merges them into the run's tab.
  const tabAgentIds = useStore(panels, (state) =>
    (state.tabs.get(threadId)?.items ?? [])
      .flatMap((tab) => (tab.type === "agent" ? [tab.agentId] : []))
      .join("\n"),
  );
  useEffect(() => {
    for (const aliasId of tabAgentIds.split("\n")) {
      const run = value.agents.get(aliasId)?.id ?? aliasId;
      const agent = value.latest.get(run);
      if (agent && agent.id !== aliasId)
        panels.getState().resolveAgent(threadId, aliasId, agentTabTarget(agent));
    }
  }, [tabAgentIds, value.agents, value.latest, panels, threadId]);
  return <SubagentContext value={value}>{children}</SubagentContext>;
}

/** Lists the thread's agents, or shows one agent's transcript when `targetId` names it. */
export function NativeSubagentPanel({
  threadId,
  targetId = "",
  foreground,
  embedded,
}: {
  threadId: string;
  targetId?: string;
  foreground: boolean;
  embedded?: boolean;
}) {
  const { client, panels, resourceUrl } = useWorkspace();
  const open = useStore(panels, (state) => (state.threads.get(threadId) ?? defaultRightPanel).open);
  const online = useNativeOnline(client);
  const list = useInfiniteQuery({
    ...subagentsOptions(client, threadId),
    enabled: open && online && foreground,
    // Visited agent tabs stay mounted; hidden ones skip the running list's polls.
    subscribed: open && foreground,
  });
  const items = useMemo(() => list.data?.pages.flatMap((page) => page.items) ?? [], [list.data]);
  const latest = useMemo(() => latestRuns(items), [items]);
  const run = items.find((agent) => agent.id === targetId || agent.activityId === targetId);
  // A follow-up continues its session, whose newest run holds the whole conversation.
  const target = run && latest.get(run.id);
  const agentId = target?.id ?? "";
  // Pages run newest first, so a delegating parent can sit on a later page than its child.
  const parentMissing = !!target?.parentId && !items.some((agent) => agent.id === target.parentId);
  const unresolved = (!!targetId && !target) || parentMissing;
  const resolving = unresolved && (list.isPending || !!list.hasNextPage);
  useEffect(() => {
    if (
      open &&
      foreground &&
      online &&
      unresolved &&
      list.hasNextPage &&
      !list.isFetching &&
      !list.error
    )
      void list.fetchNextPage();
  }, [
    open,
    foreground,
    online,
    unresolved,
    list.hasNextPage,
    list.isFetching,
    list.error,
    list.fetchNextPage,
  ]);
  // The provider only sees the first page; this tab resolves aliases found on later pages.
  useEffect(() => {
    if (target && target.id !== targetId)
      panels.getState().resolveAgent(threadId, targetId, agentTabTarget(target));
  }, [panels, threadId, targetId, target]);
  const targetStream = useMemo<DisplayStreamTarget>(
    () => ({ kind: "subagent", threadId, agentId }),
    [threadId, agentId],
  );
  const store = useMemo(() => client.stream(targetStream), [client, targetStream]);
  useEffect(() => {
    if (!open || !foreground || !agentId) return;
    return client.observeStream(targetStream);
  }, [client, targetStream, open, foreground, agentId]);
  const slotIds = useSlotIds(store);
  const slot = useSlot(store, slotIds.at(-1));
  const subscribe = useCallback(
    (listener: () => void) => {
      const stopStore = store.subscribe(listener);
      const stopClient = client.subscribe((event) => {
        if (event.kind === "removed" || event.kind === "connection") listener();
      });
      return () => {
        stopStore();
        stopClient();
      };
    },
    [client, store],
  );
  const getError = useCallback(() => client.streamError(targetStream), [client, targetStream]);
  const streamError = useSyncExternalStore(subscribe, getError, getError);
  const checkpoint = useCallback(() => !!store.checkpoint, [store]);
  const ready = useSyncExternalStore(subscribe, checkpoint, checkpoint);
  const turn = slot?.kind === "ready" ? slot : undefined;
  const selected = streamAgentSummary(target, turn);
  // A draft has no list to fetch, so its query stays pending.
  const listing = list.isPending && isSavedThread(threadId);
  const loading = resolving || (agentId ? !ready && !streamError : listing);
  const missing =
    targetId && !target && !resolving ? "Subagent is no longer available." : undefined;
  const error = list.error?.message ?? streamError ?? missing;
  const stream = useMemo(
    () => (agentId ? { client, store, slotIds, target: targetStream } : undefined),
    [agentId, client, store, slotIds, targetStream],
  );
  const actions = panels.getState();
  return (
    <SubagentPanelView
      embedded={embedded}
      items={items}
      selected={selected}
      messages={turn?.messages}
      stream={stream}
      resourceUrl={resourceUrl}
      loading={loading}
      error={error}
      onSelect={(agent) => actions.openAgent(threadId, agentTabTarget(agent), agent.activityId)}
      hasMore={!agentId && list.hasNextPage}
      loadingMore={list.isFetchingNextPage}
      onMore={() => void list.fetchNextPage()}
    />
  );
}

function streamAgentSummary(agent: SubagentSummary | undefined, turn: ReadyTurnSlot | undefined) {
  if (!agent || !turn) return agent;
  const state = turn.state === "pending" || !turn.state ? "running" : turn.state;
  const titles = {
    complete: "Completed",
    failed: "Failed",
    canceled: "Canceled",
    running: agent.title,
  };
  return { ...agent, state, title: titles[state] };
}

/** A nested subagent's prompts come from the subagent that delegated it, even before it loads. */
function promptingIdentity(
  selected: SubagentSummary | undefined,
  parent: SubagentSummary | undefined,
  relations: SubagentRelations,
): ActorIdentity | undefined {
  if (parent)
    return {
      displayName: subagentProfileName(parent.profile),
      agentProfile: parent.profile,
      agentColor: relations.colors.get(parent.id),
    };
  if (selected?.parentId) return { displayName: "Parent agent", agentProfile: "full" };
  return undefined;
}

export function SubagentPanelView({
  embedded,
  items,
  selected,
  messages = [],
  stream,
  resourceUrl = transcriptServices.resourceUrl,
  loading,
  error,
  unavailable,
  onSelect,
  hasMore,
  loadingMore,
  onMore,
}: {
  embedded?: boolean;
  items: readonly SubagentSummary[];
  selected?: SubagentSummary;
  messages?: readonly DisplayMessage[];
  /** The agent's display stream, whose turns replace `messages` once it opens. */
  stream?: AgentStream;
  resourceUrl?: MessageServices["resourceUrl"];
  loading?: boolean;
  error?: string;
  unavailable?: boolean;
  onSelect: (agent: SubagentSummary) => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  onMore?: () => void;
}) {
  const services = useMemo(() => ({ ...transcriptServices, resourceUrl }), [resourceUrl]);
  const identity = useContext(MessageIdentityContext);
  const relations = useMemo(() => subagentRelations(items), [items]);
  const listed = useMemo(() => latestAgents(items, relations.latest), [items, relations]);
  const parent = selected?.parentId ? relations.latest.get(selected.parentId) : undefined;
  const transcriptIdentity = useMemo(
    () => ({
      ...identity,
      viewerId: undefined,
      promptingAgent: promptingIdentity(selected, parent, relations) ?? identity.agent,
      agent: {
        displayName: selected ? subagentProfileName(selected.profile) : "Agent",
        agentProfile: selected?.profile,
        agentColor: selected ? relations.colors.get(selected.id) : undefined,
      },
    }),
    [identity, parent, relations, selected?.id, selected?.parentId, selected?.profile],
  );
  const turn = useMemo<ReadyTurnSlot | undefined>(() => {
    if (!selected || stream) return undefined;
    // The transcript splits long prompts into consecutive user messages.
    const firstResponse = messages.findIndex((message) => message.role !== "user");
    const promptChunks = messages.slice(0, firstResponse < 0 ? messages.length : firstResponse);
    const transcript =
      promptChunks.length > 1
        ? [
            { ...promptChunks[0]!, parts: promptChunks.flatMap((message) => message.parts) },
            ...messages.slice(promptChunks.length),
          ]
        : messages;
    // Transcript projection has no final-phase metadata. The completed reply follows the last activity or prompt.
    const lastWork = transcript.findLastIndex(
      (message) =>
        message.role !== "assistant" || message.parts.some((part) => part.type !== "text"),
    );
    return {
      kind: "ready",
      slotId: selected.id,
      turnId: selected.id,
      position: 0,
      state: selected.state,
      startedAt: selected.startedAt,
      messages: transcript.map((message, index) =>
        selected.state === "complete" && index > lastWork
          ? { ...message, metadata: { ...message.metadata, phase: "final" } }
          : message,
      ),
    };
  }, [selected, messages, stream]);
  const more =
    hasMore && !stream ? (
      <Button variant="ghost" disabled={loadingMore} onClick={onMore}>
        {selected ? "Load older messages" : "Load more agents"}
      </Button>
    ) : null;
  return (
    <aside
      className="subagent-panel flex flex-col min-w-0 h-full bg-sidebar text-sidebar-foreground"
      aria-label="Subagents"
    >
      {selected || !embedded ? (
        <header className="subagent-panel-header flex items-center gap-2 h-[var(--ui-header-height)] flex-none px-2 pr-[calc(calc(var(--ui-space-unit)*3)_+_var(--ui-control-compact)_+_calc(var(--ui-space-unit)*2))]">
          {selected ? null : <Bot />}
          <h2 title={selected?.name}>
            {selected ? (selected.taskTitle ?? subagentProfileName(selected.profile)) : "Agents"}
          </h2>
          {selected ? (
            <span className="subagent-status flex flex-1 gap-1.5 items-center min-w-0 text-muted-foreground text-xs">
              <AgentStatus agent={selected} />
              <StatusTitle agent={selected} relations={relations} />
            </span>
          ) : null}
        </header>
      ) : null}
      {error ? (
        <p className="subagent-notice p-3 text-muted-foreground text-sm" role="alert">
          {error}
        </p>
      ) : null}
      {loading ? <SkeletonRows label="Loading agents" rows={4} avatar /> : null}
      {selected ? (
        <div
          className="subagent-transcript flex-1 flex flex-col-reverse overflow-y-auto overflow-x-hidden min-h-0 bg-background"
          role="region"
          aria-label="Subagent transcript"
          tabIndex={0}
        >
          <div className="subagent-transcript-content shrink-0 flex flex-col gap-4 p-3 min-w-0">
            {more}
            {unavailable ? (
              <p className="subagent-notice p-3 text-muted-foreground text-sm">
                Transcript unavailable.
              </p>
            ) : null}
            {!loading &&
            !unavailable &&
            messages.length === 0 &&
            (stream?.slotIds.length ?? 0) <= 1 ? (
              <p className="subagent-notice p-3 text-muted-foreground text-sm">
                Waiting for the first message…
              </p>
            ) : null}
            <DisplayStreamContext value={stream?.target}>
              <MessageIdentityContext value={transcriptIdentity}>
                <MessageServicesContext value={services}>
                  {stream
                    ? stream.slotIds.map((slotId) => (
                        <StreamSlot key={slotId} stream={stream} slotId={slotId} />
                      ))
                    : null}
                  {!stream && turn && messages.length > 0 ? (
                    <Turn
                      key={turn.turnId}
                      slot={turn}
                      animateArrivals={false}
                      onRewind={ignoreTurnAction}
                      onLoadMore={onMore ?? ignoreTurnAction}
                    />
                  ) : null}
                </MessageServicesContext>
              </MessageIdentityContext>
            </DisplayStreamContext>
          </div>
        </div>
      ) : (
        <div className="subagent-list overflow-auto min-h-0 flex-1 p-2">
          {!loading && !error && listed.length === 0 ? (
            <div className="subagent-empty flex items-center flex-col justify-center text-center gap-3 min-h-56 text-muted-foreground p-4">
              <Bot />
              <p>No subagents yet</p>
              <span>Spawned agents appear here.</span>
            </div>
          ) : null}
          {listed.map((agent) => (
            <Button
              key={agent.id}
              variant="ghost"
              className="subagent-card flex items-start justify-start w-full h-auto p-3 text-left gap-3"
              onClick={() => onSelect(agent)}
            >
              <AgentAvatar
                decorative
                profile={agent.profile}
                displayName={subagentProfileName(agent.profile)}
                color={relations.colors.get(agent.id)}
                size="sm"
              />
              <span className="min-w-0 flex-1">
                <strong className="block truncate">
                  {agent.taskTitle ?? subagentProfileName(agent.profile)}
                </strong>
                <span className="subagent-name overflow-hidden text-ellipsis whitespace-nowrap">
                  {agent.model ? (
                    <span
                      className="flex items-center gap-1"
                      title={`${agent.model} · ${agent.profile}`}
                    >
                      <ProviderIcon provider={agent.model.split("/")[0] ?? ""} />
                      {agent.model.split("/").slice(1).join("/")} · {agent.profile}
                    </span>
                  ) : (
                    agent.name
                  )}
                </span>
                <span className="subagent-status flex gap-2 items-center min-w-0 text-muted-foreground text-sm">
                  <AgentStatus agent={agent} />
                  <StatusTitle agent={agent} relations={relations} />
                </span>
              </span>
            </Button>
          ))}
          {more}
        </div>
      )}
    </aside>
  );
}

type AgentStream = {
  client: Pick<NativeClient, "hydrateStream" | "loadStreamTurnPage" | "subscribe">;
  store: NativeThreadStore;
  slotIds: readonly string[];
  target: DisplayStreamTarget;
};

/** One exchange of an agent's stream, or a range of earlier ones that loads once it is in view. */
// Memoized so a streamed update to the newest exchange leaves the loaded earlier ones alone.
const StreamSlot = memo(function StreamSlot({
  stream,
  slotId,
}: {
  stream: AgentStream;
  slotId: string;
}) {
  const slot = useSlot(stream.store, slotId);
  const { client, target } = stream;
  const loadPage = useCallback(
    () =>
      void loadTurnGap(
        () => client.loadStreamTurnPage(target, slotId),
        () => stream.store.get(slotId),
      ),
    [client, target, slotId, stream.store],
  );
  if (!slot) return null;
  if (slot.kind === "deferred") return <DeferredStreamSlot stream={stream} slotId={slotId} />;
  if (slot.kind === "failed")
    return (
      <div className="subagent-notice flex items-center justify-center gap-3 p-3 text-sm text-muted-foreground">
        <span>{slot.message}</span>
        <Button
          type="button"
          variant="ghost"
          onClick={() => void client.hydrateStream(target, slotId)}
        >
          Retry history
        </Button>
      </div>
    );
  if (slot.messages.length === 0) return null;
  return (
    <Turn slot={slot} animateArrivals={false} onRewind={ignoreTurnAction} onLoadMore={loadPage} />
  );
});

function DeferredStreamSlot({ stream, slotId }: { stream: AgentStream; slotId: string }) {
  const { client, target } = stream;
  const placeholder = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = placeholder.current;
    if (!element) return;
    let visible = false;
    const load = () => {
      if (visible) void client.hydrateStream(target, slotId);
    };
    const observer = new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      load();
    });
    observer.observe(element);
    // A range that came into view offline loads once the connection returns.
    const stop = client.subscribe((event) => {
      if (event.kind === "bootstrap") load();
    });
    return () => {
      observer.disconnect();
      stop();
    };
  }, [client, target, slotId]);
  return (
    <div ref={placeholder}>
      <SkeletonRows label="Loading earlier messages" rows={2} avatar />
    </div>
  );
}

/** Parents before their delegated agents, so the sidebar reads as a tree. */
function agentTree(
  items: readonly SubagentSummary[],
  relations: SubagentRelations,
): { agent: SubagentSummary; depth: number }[] {
  const rows: { agent: SubagentSummary; depth: number }[] = [];
  const seen = new Set<string>();
  const visit = (agent: SubagentSummary, depth: number) => {
    if (seen.has(agent.id)) return;
    seen.add(agent.id);
    rows.push({ agent, depth });
    for (const child of relations.children.get(agent.id) ?? []) visit(child, depth + 1);
  };
  for (const agent of latestAgents(items, relations.latest))
    if (!agent.parentId || !relations.latest.has(agent.parentId)) visit(agent, 0);
  return rows;
}

/** The compact agent list beside an expanded agent tab. */
export function AgentSidebarView({
  items,
  activeId,
  onSelect,
}: {
  items: readonly SubagentSummary[];
  activeId?: string;
  onSelect: (agent: SubagentSummary) => void;
}) {
  const relations = useMemo(() => subagentRelations(items), [items]);
  const rows = useMemo(() => agentTree(items, relations), [items, relations]);
  return (
    <nav
      className="agent-sidebar flex flex-col gap-0.5 w-full min-h-0 overflow-y-auto p-2"
      aria-label="Agents"
    >
      {rows.map(({ agent, depth }) => {
        const active = agent.id === activeId || agent.activityId === activeId;
        const title = agent.taskTitle ?? subagentProfileName(agent.profile);
        return (
          <Button
            key={agent.id}
            variant="ghost"
            data-selected={active || undefined}
            aria-current={active ? "page" : undefined}
            title={title}
            className="h-8 w-full min-w-0 justify-start gap-2 pr-2 text-left text-sm font-normal data-[selected]:bg-selection data-[selected]:text-selection-foreground"
            style={{ paddingInlineStart: `calc(var(--ui-space-unit) * ${2 + depth * 4})` }}
            onClick={() => onSelect(agent)}
          >
            <span aria-hidden="true" className="flex shrink-0 [&>[data-slot=avatar]]:size-5">
              <AgentAvatar
                decorative
                profile={agent.profile}
                displayName={subagentProfileName(agent.profile)}
                color={relations.colors.get(agent.id)}
                size="sm"
              />
            </span>
            <span className="min-w-0 flex-1 truncate">{title}</span>
            <span className="flex shrink-0 text-muted-foreground [&_svg]:size-3.5">
              <AgentStatus agent={agent} />
            </span>
          </Button>
        );
      })}
    </nav>
  );
}

export function NativeAgentSidebar({ threadId, activeId }: { threadId: string; activeId: string }) {
  const { panels } = useWorkspace();
  const { agents } = useSubagents();
  const items = useMemo(() => [...agents.values()], [agents]);
  return (
    <AgentSidebarView
      items={items}
      activeId={activeId}
      onSelect={(agent) =>
        panels.getState().openAgent(threadId, agentTabTarget(agent), agent.activityId)
      }
    />
  );
}

/** Tab icon; the color resolves once the agent list loads. */
export function AgentTabIcon({ agentId, profile }: { agentId: string; profile: string }) {
  const { colors } = useSubagents();
  return (
    <span aria-hidden="true" className="flex shrink-0 [&>[data-slot=avatar]]:size-4">
      <AgentAvatar
        decorative
        profile={profile}
        displayName={subagentProfileName(profile)}
        color={colors.get(agentId)}
        size="sm"
      />
    </span>
  );
}

function StatusTitle({
  agent,
  relations,
}: {
  agent: SubagentSummary;
  relations: SubagentRelations;
}) {
  const nested = activeNestedAgents(agent, relations.children);
  if (nested)
    return (
      <>
        <NestedAgentStack nested={nested} colors={relations.colors} />
        <WorkingText>{nestedAgentsLabel(nested)}</WorkingText>
      </>
    );
  if (agent.state === "running") return <WorkingText>{subagentTitle(agent.title)}</WorkingText>;
  return <span>{agent.title}</span>;
}

function AgentStatus({ agent }: { agent: SubagentSummary }) {
  if (agent.state === "running") return <LoadingSpinner />;
  if (agent.state === "complete") return <CircleCheck />;
  return <CircleAlert />;
}

export function RightPanelToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <div className="right-panel-toggle">
      <PanelToggleButton
        shortcut="rightPanel"
        label={open ? "Hide right panel" : "Show right panel"}
        open={open}
        onToggle={onToggle}
      >
        {open ? <PanelRightClose /> : <PanelRightOpen />}
      </PanelToggleButton>
    </div>
  );
}
