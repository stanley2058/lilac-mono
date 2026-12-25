import "./styles.css";
import { ThemeSync } from "./theme-sync";
import { CopySessionIdMenuItem } from "./components/CopySessionIdMenuItem";
import { SkeletonRows } from "./components/ui/skeleton";
import { DirectThreadCard, DirectThreadTitle } from "./components/DirectThreadCard";
import { currentPushDeviceId } from "./push-device";
import { NativeComputerViewer } from "./components/ComputerViewer";
import { FloatingChatMenu } from "./components/FloatingChatMenu";
import { useWorkspaceViewport } from "./use-workspace-viewport";
import {
  useAppShortcuts,
  useShortcut,
  ThreadShortcutTargets,
  focusMainComposer,
  blurForThreadNavigation,
} from "./shortcuts";
import { watchNotifications, holdNotificationLock, notificationScope } from "./notifications";
import { isConnectionFailure, reconnectAttempt } from "./connection-lifecycle";
import { useConnectionNotice } from "./use-connection-notice";
import { parseReferenceHref } from "@stanley2058/lilac-client-protocol";
import { ThreadReferenceView } from "./components/ThreadReferenceView";
import { SidebarEmptyState } from "./components/SidebarEmptyState";
import type { WorkspaceSearch } from "./router";
import { chooseThemeMode, useThemeMode } from "./theme/theme";
import { FileViewerProvider } from "./components/file-viewer-context";
import { RightPanel } from "./components/FileViewer";
import { hasFileEdits } from "./file-editors";
import { useEventCallback } from "./use-event-callback";
import { ActorAvatar } from "./components/ActorAvatar";
import { AvatarConnectionContext } from "./components/ui/avatar";
import { defaultRightPanel } from "./panel-store";
import { WorkspacePanels, WorkspaceSidePanel } from "./components/WorkspacePanels";
import { PanelToggleButton } from "./components/PanelToggleButton";
import { Wordmark } from "./components/LilacMark";
import { ChatBotanicalArt, SidebarAmbientArt } from "./components/PanelArtwork";
import { NativeSubagentProvider, RightPanelToggle } from "./components/SubagentPanel";
import { useLocation, useNavigate, useMatch, useRouter } from "@tanstack/react-router";
import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  refreshModelCatalog,
  removeComposerDrafts,
  updateComposerDraft,
  profileOptions,
  searchOptions,
  threadOptions,
  useDeviceOnline,
  useNativeOnline,
} from "./queries";
import { useStore } from "zustand";
import { WorkspaceProvider, useWorkspace } from "./workspace-context";
import { Activity, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Tooltip } from "@base-ui/react/tooltip";
import {
  Plus,
  Settings as SettingsIcon,
  LogOut,
  Archive,
  MessageCirclePlus,
  ArchiveRestore,
  Pencil,
  Trash2,
  Users,
  PanelLeftClose,
  PanelLeftOpen,
  MoreHorizontal,
  Palette,
} from "lucide-react";
import type {
  DisplayCatalog,
  NativeThread,
  SearchHit,
  SkillChoice,
} from "@stanley2058/lilac-client-protocol";
import type { WebDraft } from "./cache";
import type { AppProps, ComposerSubmission } from "./types";
import { resolveAttachmentIds } from "./uploads";
import { readyUploadReference, referencedAttachment } from "./attachment-reference";
import { Chat, type Draft, type PendingInput } from "./components/Chat";
import { patchPendingInputs, UNCERTAIN_SEND_ERROR } from "./pending-input";
import {
  restoredCreation,
  restoredInput,
  storedSend,
  storePendingChange,
  type ThreadSend,
} from "./stored-send";
import { isNarrowWorkspace, useNarrowWorkspace } from "./workspace-breakpoint";
import { useModalSidebar } from "./modal-sidebar";
import { Settings } from "./components/Settings";
import { SidebarSearch } from "./components/SidebarSearch";
import { attempt, IconButton, Modal, VirtualList } from "./components/ui";
import { MessageIdentityContext } from "./components/message-identity";
import { WorkingIndicatorsContext } from "./components/WorkVerb";
import { FALLBACK_WORKING_INDICATORS } from "./working-indicators";
import { SkillCatalogContext } from "./components/skill-mentions";
import { toast } from "./components/ui/toast";
import { refreshSidebar } from "./sidebar-queries";
import { ExternalSidebar, ExternalSkeleton } from "./components/ExternalSidebar";
import { ViewSwitcher, type OtherView } from "./components/ViewSwitcher";
import { WorkflowSidebar } from "./components/WorkflowSidebar";
import { focusWorkflowCard } from "./workflow-board-store";
import {
  clearMessageTarget,
  messageTargetStore,
  openThreadAtMessage,
  openThreadAtWorkflowCard,
  type MessageLocation,
} from "./message-target-store";
import { SidebarQueue } from "./components/SidebarQueue";
import { SidebarThread } from "./components/SidebarThread";
import {
  newDraftThread,
  restoreDraftThread,
  hasDraftContent,
  prepareDraftSend,
  applyDraftTitleChanges,
  releaseDraftAttachments,
  type DraftThread,
} from "./draft-thread";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "./components/ui/dropdown-menu";
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
} from "./components/ui/context-menu";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { keyedSearchHits, SearchThreadButton } from "./components/SearchThreadButton";
const Sharing = lazy(() =>
  import("./components/Sharing").then((module) => ({ default: module.Sharing })),
);
// The compiler cannot memoize a component that contains `import()`.
const loadComposerEditor = () => import("./components/composer-editor");
const WorkflowBoard = lazy(() =>
  import("./components/WorkflowBoard").then((module) => ({ default: module.WorkflowBoard })),
);
const External = lazy(() =>
  import("./components/External").then((module) => ({ default: module.External })),
);

export type { AppProps } from "./types";
const noSkills: readonly SkillChoice[] = [];
export function App(props: AppProps) {
  const online = useNativeOnline(props.client);
  return (
    <WorkspaceProvider {...props}>
      <AvatarConnectionContext value={online}>
        <Workspace {...props} />
      </AvatarConnectionContext>
    </WorkspaceProvider>
  );
}
function Workspace(props: AppProps) {
  // Callbacks here read the latest selection through refs assigned during render.
  "use no memo";
  const viewport = useWorkspaceViewport();
  const navigate = useNavigate();
  const router = useRouter();
  const active = useMatch({ from: "/chat", shouldThrow: false, select: () => true }) ?? false;
  const isDmRoute = useMatch({ from: "/chat/dm", shouldThrow: false, select: () => true }) ?? false;
  const explicitThreadId = useMatch({
    from: "/chat/threads/$threadId",
    shouldThrow: false,
    select: (match) => match.params.threadId,
  });
  const routePathname = useLocation({ select: (location) => location.pathname });
  const routeDraftId = useLocation({ select: (location) => location.state.draftThreadId });
  const {
    pool,
    drafts: draftStore,
    panels,
    fileEditors,
    notifications,
    backgroundPush,
    presence,
    threadMetadata,
  } = useWorkspace();
  const draftIds = useStore(draftStore, (state) => state.ids);
  const setLocalDrafts = draftStore.getState().setLocalDrafts;
  const { client, initial } = props;
  const online = useNativeOnline(client);
  const deviceOnline = useDeviceOnline();
  const profile = useQuery({ ...profileOptions(client), enabled: online });
  const viewer = profile.data ?? initial.viewer;
  const [threads, setThreads] = useState(initial.threads.items);
  const directThread = threads.find((thread) => thread.kind === "dm");
  const routeThreadId = isDmRoute ? directThread?.id : explicitThreadId;
  const [workingIndicators, setWorkingIndicators] = useState(
    initial.workingIndicators ?? FALLBACK_WORKING_INDICATORS,
  );
  const [nextCursor, setNextCursor] = useState(initial.threads.nextCursor);
  const [loadingThreads, setLoadingThreads] = useState(false);
  const [threadListError, setThreadListError] = useState(false);
  const threadListRequest = useRef({ loading: false });
  const [firstDraft] = useState(() => draftStore.getState().localDrafts.values().next().value!);
  const removedDrafts = useRef(new Set<string>());
  const [lastSelectedId, setLastSelectedId] = useState(
    routeThreadId ?? routeDraftId ?? initial.threads.items[0]?.id ?? firstDraft.id,
  );
  // Clerk's hash navigation creates history entries without our draft selection state.
  const routeSelection = routeThreadId ?? routeDraftId ?? lastSelectedId;
  if (active && lastSelectedId !== routeSelection) setLastSelectedId(routeSelection);
  const selectedId = active ? routeSelection : lastSelectedId;
  useEffect(() => {
    if (!active || routePathname !== "/" || routeThreadId || routeDraftId) return;
    if (selectedId.startsWith("draft:")) {
      void navigate({
        to: "/",
        state: { draftThreadId: selectedId },
        search: true,
        hash: true,
        replace: true,
      });
      return;
    }
    if (selectedId === directThread?.id) {
      void navigate({ to: "/dm", search: true, hash: true, replace: true });
      return;
    }
    void navigate({
      to: "/threads/$threadId",
      params: { threadId: selectedId },
      search: true,
      hash: true,
      replace: true,
    });
  }, [active, routePathname, routeThreadId, routeDraftId, selectedId, directThread?.id, navigate]);
  const [catalog, setCatalog] = useState<DisplayCatalog | undefined>(() =>
    initial.catalog.kind === "catalog" ? initial.catalog.catalog : client.catalogs.get(props.scope),
  );
  const [error, setError] = useState<string>();
  const search: WorkspaceSearch =
    useMatch({
      from: "/chat",
      shouldThrow: false,
      select: (match) => match.search,
    }) ?? {};
  const reference = search.ref
    ? parseReferenceHref(
        `/?${new URLSearchParams({ ref: search.ref, ...(search.message ? { message: search.message } : {}), ...(search.range ? { range: search.range } : {}) })}`,
      )
    : undefined;
  const settings = search.settings;
  const viewedRouteThread = search.view === "workflows" ? undefined : routeThreadId;
  const viewedNotificationThread =
    search.view === "others" ? search.otherThread : viewedRouteThread;
  const openNotificationThread = useEventCallback((threadId: string) => {
    void navigate({ to: "/threads/$threadId", params: { threadId }, search: {} });
  });
  useEffect(
    () =>
      watchNotifications({
        client,
        initial: initial.threads.items,
        scope: props.scope,
        preferences: notifications,
        openThread: openNotificationThread,
      }),
    [client, notifications],
  );
  useEffect(() => {
    let release: (() => void) | undefined;
    const update = () => {
      release?.();
      release = undefined;
      void presence.view(
        active && !settings && document.visibilityState === "visible" && document.hasFocus()
          ? viewedNotificationThread
          : undefined,
      );
      if (
        active &&
        !settings &&
        viewedNotificationThread &&
        document.visibilityState === "visible" &&
        document.hasFocus() &&
        navigator.locks
      )
        release = holdNotificationLock(
          `${notificationScope(props.scope)}:view:${viewedNotificationThread}`,
        );
    };
    const hide = () => {
      void presence.view();
      release?.();
      release = undefined;
    };
    update();
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      void presence.view();
      release?.();
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", update);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [active, settings, viewedNotificationThread, notifications, presence]);

  const archived = search.view === "archived";
  const external = search.view === "others" && viewer.role === "owner";
  const workflowsView = search.view === "workflows";
  const externalId = search.otherThread;
  const changeView = useEventCallback((change: Partial<WorkspaceSearch>) => {
    void navigate({
      to: ".",
      search: (previous) => ({ ...previous, ...change }),
      state: true,
      hash: true,
    });
  });
  const [sharing, setSharing] = useState(false);
  const sidebarLayout = useStore(panels, (state) => state.sidebar);
  const rightLayout = useStore(
    panels,
    (state) => state.threads.get(selectedId) ?? defaultRightPanel,
  );
  const sidebar = sidebarLayout.open;
  const rightOpen = rightLayout.open;
  const narrow = useNarrowWorkspace();
  useModalSidebar(viewport, narrow && sidebar && !rightOpen, panels.getState().toggleSidebar);
  const [searchQuery, setSearchQuery] = useState("");
  const queries = useQueryClient();
  const searchResults = useInfiniteQuery({
    ...searchOptions(client, searchQuery),
    enabled: online && !!searchQuery && !workflowsView,
    placeholderData: online ? keepPreviousData : undefined,
  });
  const changeSearchQuery = useEventCallback((query: string) => {
    // Clearing ends the search, so the next query must not show these results as placeholders.
    if (!query) void queries.resetQueries({ queryKey: ["search"] });
    setSearchQuery(query);
  });
  // The workflows view searches workflow titles, so the same query filters its lists instead.
  const results =
    searchQuery && !workflowsView
      ? {
          items: keyedSearchHits(searchResults.data?.pages.flatMap((page) => page.items) ?? []),
          nextCursor: searchResults.hasNextPage,
        }
      : undefined;
  const searching = searchResults.isFetching;
  useEffect(() => {
    if (searchResults.error) setError(searchResults.error.message);
  }, [searchResults.error]);
  const [rename, setRename] = useState<{ id: string; title: string }>();
  const [confirmDelete, setConfirmDelete] = useState<string>();
  useEffect(() => {
    if (active) return;
    setSharing(false);
    setRename(undefined);
    setConfirmDelete(undefined);
  }, [active]);
  const theme = useThemeMode();
  const drafts = useRef(new Map<string, Draft>());
  useEffect(() => {
    const cache = props.draftCache;
    if (!cache) return;
    return pool.subscribeReady((threadId, attachment, originalKey) => {
      const reference = readyUploadReference(attachment);
      if (!reference) return;
      const waiting = pending.current
        .get(threadId)
        ?.find((entry) => entry.submission.attachments.some((item) => item.key === reference.key));
      if (waiting && waiting.state !== "accepted")
        void cache.updateSend?.(props.scope, threadId, storedSend(waiting, pool.get(threadId)));
      const original = queries.getQueryData<Draft>(["composer-draft", originalKey]);
      // A closed question can move its draft into the main composer before the upload finishes.
      const key = original?.attachments.includes(reference.key) ? originalKey : threadId;
      const draft =
        key === originalKey ? original : queries.getQueryData<Draft>(["composer-draft", key]);
      if (!draft?.attachments.includes(reference.key)) return;
      const next = {
        ...draft,
        attachmentReferences: [
          ...(draft.attachmentReferences?.filter((item) => item.key !== reference.key) ?? []),
          reference,
        ],
      };
      updateComposerDraft(queries, key, next);
      if (key === threadId) drafts.current.set(threadId, next);
      void attempt(() => cache.saveDraft(props.scope, key, next), setError);
    });
  }, [pool, props.draftCache, props.scope, queries, setError]);
  const [pendingInputs, setPendingInputs] = useState(new Map<string, PendingInput[]>());
  const pending = useRef(pendingInputs);
  pending.current = pendingInputs;
  const showPending = useCallback(
    (id: string, update: (entries: PendingInput[]) => PendingInput[]) => {
      const changed = patchPendingInputs(pending.current, id, update);
      pending.current = changed;
      setPendingInputs(changed);
    },
    [],
  );
  const patchPending = useCallback(
    (id: string, update: (entries: PendingInput[]) => PendingInput[]) => {
      const before = pending.current.get(id) ?? [];
      showPending(id, update);
      const cache = props.draftCache;
      if (!cache) return;
      const after = pending.current.get(id) ?? [];
      storePendingChange(cache, props.scope, id, before, after, pool.get(id));
    },
    [showPending, props.draftCache, props.scope, pool],
  );
  const showRestoredSends = useEventCallback((sends: ThreadSend[]) => {
    for (const { threadId, send } of sends) {
      const creation = restoredCreation(send);
      if (creation) {
        const localDrafts = new Map(draftStore.getState().localDrafts);
        const draft = localDrafts.get(threadId) ?? { ...newDraftThread(), id: threadId };
        if (draft.creation) continue;
        localDrafts.set(threadId, { ...draft, creation });
        setLocalDrafts(localDrafts);
        continue;
      }
      showPending(threadId, (entries) =>
        entries.some((entry) => entry.commandId === send.commandId)
          ? entries
          : [...entries, restoredInput(send)].sort((a, b) => a.createdAt - b.createdAt),
      );
    }
  });
  // Metadata comes from the shared store, so a conversation found only in a sidebar page still has it.
  const selected = useStore(threadMetadata, (state) =>
    selectedId ? state.threads.get(selectedId) : undefined,
  );
  const owner = viewer.role === "owner";
  const activeRef = useRef(active);
  activeRef.current = active;
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  // A jump for a thread left before it loaded would otherwise fire on the next ordinary visit.
  useEffect(() => {
    const target = messageTargetStore.getState().target;
    if (target && target.threadId !== selectedId) clearMessageTarget();
  }, [selectedId]);
  const archivedRef = useRef(archived);
  archivedRef.current = archived;

  const identities = useMemo(
    () => ({
      agent: catalog?.agent ?? { displayName: "Lilac" },
      viewerId: viewer.id,
      users: new Map([
        [viewer.id, { displayName: viewer.displayName, avatarUrl: viewer.avatarUrl }],
      ]),
    }),
    [catalog?.agent, viewer],
  );
  function showSavedDrafts(saved: readonly { threadId: string; draft: WebDraft }[]) {
    const changed = new Map(draftStore.getState().localDrafts);
    for (const { threadId, draft } of saved) {
      if (changed.has(threadId) || removedDrafts.current.has(threadId)) continue;
      changed.set(threadId, {
        id: threadId,
        draft: {
          ...draft,
          attachments: draft.attachmentReferences?.map((item) => item.key) ?? [],
        },
        attachments: draft.attachmentReferences?.map(referencedAttachment) ?? [],
        title: draft.title,
        modelId: draft.modelId,
        fileEdits: hasFileEdits(fileEditors.getState().dirty, threadId),
      });
    }
    setLocalDrafts(changed);
  }
  const [draftsHydrated, setDraftsHydrated] = useState(!props.draftCache);
  const routeDraftExists = useStore(
    draftStore,
    (state) => !routeDraftId || state.localDrafts.has(routeDraftId),
  );
  useEffect(() => {
    const cache = props.draftCache;
    if (!cache) return;
    let canceled = false;
    void attempt(() => cache.listLocalDrafts(props.scope), setError).then(async (saved) => {
      if (canceled) return;
      if (saved) showSavedDrafts(saved);
      await cache.restoreSends?.(props.scope, showRestoredSends);
      if (!canceled) setDraftsHydrated(true);
    });
    return () => {
      canceled = true;
    };
  }, [props.draftCache, props.scope]);
  useEffect(() => {
    if (!active || !draftsHydrated || !routeDraftId || routeDraftExists) return;
    const changed = new Map(draftStore.getState().localDrafts);
    const draft = restoreDraftThread(changed, { draftThreadId: routeDraftId });
    changed.set(draft.id, draft);
    setLocalDrafts(changed);
    void navigate({
      to: "/",
      state: { draftThreadId: draft.id },
      search: true,
      hash: true,
      replace: true,
    });
  }, [
    active,
    draftsHydrated,
    routeDraftId,
    routeDraftExists,
    draftStore,
    setLocalDrafts,
    navigate,
  ]);

  const upsert = useCallback(
    (thread: NativeThread) =>
      setThreads((current) => {
        if (current.some((entry) => entry === thread)) return current;
        const found = current.some((entry) => entry.id === thread.id);
        if (!found && thread.archived !== archivedRef.current && thread.id !== selectedRef.current)
          return current;
        return [...current.filter((entry) => entry.id !== thread.id), thread].sort(
          (a, b) => b.updatedAt - a.updatedAt,
        );
      }),
    [],
  );
  async function listThreads(showArchived: boolean, cursor?: string) {
    if (!client.rpc || (cursor && threadListRequest.current.loading)) return;
    const request = { loading: true };
    threadListRequest.current = request;
    setLoadingThreads(true);
    setThreadListError(false);
    if (!cursor) setNextCursor(undefined);
    const page = await attempt(
      () =>
        client.rpc!.threads.list({
          archived: showArchived,
          excludeSettled: !showArchived,
          limit: 100,
          cursor,
        }),
      (message) => {
        if (threadListRequest.current === request) setError(message);
      },
    );
    if (threadListRequest.current !== request) return;
    request.loading = false;
    setLoadingThreads(false);
    if (!page) {
      setThreadListError(true);
      return;
    }
    setThreads((current) => {
      if (!cursor) return [...current.filter((thread) => thread.kind === "dm"), ...page.items];
      const ids = new Set(current.map((thread) => thread.id));
      return [...current, ...page.items.filter((thread) => !ids.has(thread.id))];
    });
    setNextCursor(page.nextCursor);
  }
  const createThread = useEventCallback(function createThread() {
    blurForThreadNavigation();
    const draft = newDraftThread();
    const changed = new Map(draftStore.getState().localDrafts);
    for (const [id, existing] of changed) {
      if (hasDraftContent(existing)) continue;
      fileEditors.getState().discardThread(id);
      changed.delete(id);
    }
    changed.set(draft.id, draft);
    setLocalDrafts(changed);
    void navigate({ to: "/", state: { draftThreadId: draft.id }, search: {} });
  });
  useEffect(
    () =>
      client.subscribe((event) => {
        switch (event.kind) {
          case "bootstrap":
            queries.setQueryData(["profile"], event.bootstrap.viewer);
            void queries.invalidateQueries({ queryKey: ["participants"] });
            void queries.invalidateQueries({ queryKey: ["users"] });
            void refreshModelCatalog(queries);
            threadListRequest.current = { loading: false };
            setLoadingThreads(false);
            setThreadListError(false);
            setCatalog(client.catalogs.get(props.scope));
            setWorkingIndicators((current) =>
              sameWords(current, event.bootstrap.workingIndicators ?? FALLBACK_WORKING_INDICATORS),
            );
            if (archivedRef.current) {
              void listThreads(true);
              return;
            }
            setThreads(event.bootstrap.threads.items);
            setNextCursor(event.bootstrap.threads.nextCursor);
            return;
          case "thread":
            upsert(event.thread);
            return;
          case "removed":
            setThreads((items) => items.filter((thread) => thread.id !== event.threadId));
            queries.removeQueries({ queryKey: ["participants", event.threadId] });
            drafts.current.delete(event.threadId);
            if (pending.current.has(event.threadId)) {
              pending.current = patchPendingInputs(pending.current, event.threadId, null);
              setPendingInputs(pending.current);
            }
            if (activeRef.current && selectedRef.current === event.threadId) createThread();
            removeComposerDrafts(queries, event.threadId);
            return;
          case "catalog":
            setCatalog(client.catalogs.get(props.scope));
            void refreshModelCatalog(queries);
            return;
          case "connection":
            return;
          case "error":
            setError(event.error.message);
            return;
          case "input":
            return;
        }
      }),
    [client, props.scope, upsert],
  );
  useEffect(() => {
    void client.selectThread(selectedId?.startsWith("draft:") ? undefined : selectedId);
  }, [client, selectedId]);
  const selectedMetadata = useQuery({
    ...threadOptions(client, selectedId ?? ""),
    enabled: online && !!selectedId && !selectedId.startsWith("draft:") && !selected,
  });
  useEffect(() => {
    if (!selectedMetadata.data) return;
    threadMetadata.getState().put([selectedMetadata.data]);
    upsert(selectedMetadata.data);
  }, [selectedMetadata.data, threadMetadata, upsert]);
  function changeLocalDraft(id: string, update: (thread: DraftThread) => DraftThread) {
    const current = draftStore.getState().localDrafts.get(id);
    if (!current) return;
    const changed = new Map(draftStore.getState().localDrafts);
    const next = update(current);
    changed.set(id, next);
    setLocalDrafts(changed);
    const cache = props.draftCache;
    if (!cache) return;
    void attempt(
      () =>
        cache.saveDraft(props.scope, id, {
          ...next.draft,
          title: next.title,
          modelId: next.modelId,
        }),
      setError,
    );
  }
  function removeLocalDraft(id: string, persistence: "delete" | "clear" = "delete") {
    removedDrafts.current.add(id);
    fileEditors.getState().discardThread(id);
    const cache = props.draftCache;
    if (cache)
      void attempt(
        () =>
          persistence === "clear"
            ? cache.saveDraft(props.scope, id, { text: "", skillIds: [] })
            : cache.deleteDraft(props.scope, id),
        setError,
      );
    const current = draftStore.getState().localDrafts.get(id);
    if (!current) return;
    releaseDraftAttachments(current.attachments);
    releaseDraftAttachments(current.creation?.entry.submission.attachments ?? []);
    const changed = new Map(draftStore.getState().localDrafts);
    changed.delete(id);
    setLocalDrafts(changed);
  }
  const discardDraft = useEventCallback(function discardDraft(id: string) {
    if (id.startsWith("draft:")) {
      const draft = draftStore.getState().localDrafts.get(id);
      if (draft?.creation) return;
      if (draft?.fileEdits) {
        setConfirmDelete(id);
        return;
      }
      // Clearing avoids invalidating concurrent cache reads for other threads.
      removeLocalDraft(id, "clear");
      return;
    }
    const draft = queries.getQueryData<Draft>(["composer-draft", id]);
    const empty: Draft = { text: "", skillIds: [], attachments: [] };
    updateComposerDraft(queries, id, empty);
    drafts.current.delete(id);
    for (const key of draft?.attachments ?? []) pool.remove(id, key);
    if (props.draftCache)
      void attempt(() => props.draftCache!.saveDraft(props.scope, id, empty), setError);
  });
  const select = useEventCallback(function select(id: string) {
    blurForThreadNavigation();
    if (id === selectedRef.current) focusMainComposer();
    // Archived lists conversations, so it stays open. The workflow board would hide this one.
    const search = { view: archived ? ("archived" as const) : undefined };
    if (id.startsWith("draft:")) {
      void navigate({ to: "/", state: { draftThreadId: id }, search });
      return;
    }
    if (id === directThread?.id) {
      void navigate({ to: "/dm", search });
      return;
    }
    void navigate({ to: "/threads/$threadId", params: { threadId: id }, search });
  });

  function finishDraftNavigation(draftId: string, threadId: string) {
    if (selectedRef.current !== draftId) return;
    if (activeRef.current) {
      void navigate({
        to: "/threads/$threadId",
        params: { threadId },
        search: true,
        hash: true,
      });
      return;
    }
    const location = router.state.location;
    if (location.pathname !== "/design-system" || location.state.draftThreadId !== draftId) return;
    void navigate({ to: "/design-system", state: { chatThreadId: threadId }, replace: true });
  }
  async function submitDraft(id: string, submission: ComposerSubmission) {
    const current = draftStore.getState().localDrafts.get(id);
    const rpc = client.rpc;
    if (!current || current.sending) return;
    if (!rpc) {
      changeLocalDraft(id, (draft) => ({ ...draft, error: "Connect before sending" }));
      return;
    }
    const creation = prepareDraftSend(current, submission);
    changeLocalDraft(id, (draft) => ({
      ...draft,
      creation,
      sending: true,
      error: undefined,
      ...(draft.creation
        ? {}
        : { attachments: [], draft: { text: "", skillIds: [], attachments: [] } }),
    }));
    if (!current.creation)
      void props.draftCache?.createSend?.(
        props.scope,
        id,
        storedSend(creation.entry, [], creation),
      );
    const initialThread = await attempt(
      () =>
        rpc.threads.create({
          commandId: creation.commandId,
          title: creation.title,
          autoTitle: creation.autoTitle,
          modelId: creation.modelId,
          reasoning: creation.reasoning,
        }),
      (error) => changeLocalDraft(id, (draft) => ({ ...draft, sending: false, error })),
    );
    if (!initialThread || pool.signal.aborted) return;
    const { remapComposerAttachments, resolveComposerAttachments } = await loadComposerEditor();
    const created = await applyDraftTitleChanges({
      thread: initialThread,
      initialTitle: creation.autoTitle ? undefined : creation.title,
      getTitle: () => draftStore.getState().localDrafts.get(id)?.title,
      updateTitle: (thread, title) =>
        attempt(
          () =>
            rpc.threads.update({ threadId: thread.id, expectedRevision: thread.revision, title }),
          (error) => changeLocalDraft(id, (draft) => ({ ...draft, sending: false, error })),
        ),
    });
    if (!created || pool.signal.aborted) return;
    upsert(created);
    const latest = draftStore.getState().localDrafts.get(id);
    const moveAttachments = (files: ComposerSubmission["attachments"]) =>
      files.map((item) => {
        if (!item.file) return item;
        const key = pool.add(created.id, item.file, 0);
        return pool.get(created.id).find((item) => item.key === key)!;
      });
    const files = moveAttachments(creation.entry.submission.attachments);
    const entry: PendingInput = {
      ...creation.entry,
      state: "preparing",
      error: undefined,
      optimisticSlotIds: [],
      submission: {
        ...creation.entry.submission,
        attachmentText: creation.entry.submission.attachmentText
          ? remapComposerAttachments(
              creation.entry.submission.attachmentText,
              new Map(
                creation.entry.submission.attachments.map((attachment, index) => [
                  attachment.key,
                  files[index]!.key,
                ]),
              ),
            )
          : undefined,
        attachments: files,
      },
    };
    void props.draftCache?.updateSend?.(
      props.scope,
      created.id,
      storedSend(entry, pool.get(created.id)),
      id,
    );
    showPending(created.id, (entries) => [...entries, entry]);
    if (latest) {
      const unsent = moveAttachments(latest.attachments);
      const transferredDraft = {
        ...latest.draft,
        text: remapComposerAttachments(
          latest.draft.text,
          new Map(latest.attachments.map((item, index) => [item.key, unsent[index]!.key])),
        ),
        attachments: unsent.map((file) => file.key),
      };
      drafts.current.set(created.id, transferredDraft);
      updateComposerDraft(queries, created.id, transferredDraft);
      if (props.draftCache)
        void attempt(
          () => props.draftCache!.saveDraft(props.scope, created.id, transferredDraft),
          setError,
        );
    }
    panels.getState().moveThread(id, created.id);
    fileEditors.getState().moveThread(id, created.id);
    removeLocalDraft(id);
    finishDraftNavigation(id, created.id);
    const patch = (change: Partial<PendingInput> | null) =>
      patchPending(created.id, (entries) =>
        change
          ? entries.map((item) =>
              item.commandId === entry.commandId ? { ...item, ...change } : item,
            )
          : entries.filter((item) => item.commandId !== entry.commandId),
      );
    const prepared = await attempt(
      async () => {
        const [attachmentIds, replay] = await Promise.all([
          resolveAttachmentIds(pool, created.id, files, false),
          rpc.threads.sync({ threadId: created.id }),
        ]);
        if (attachmentIds.some((resourceId) => !resourceId)) {
          patch({
            state: "rejected",
            error: "A file could not be prepared. Retry this message to retry its upload.",
          });
          return;
        }
        return {
          threadId: created.id,
          commandId: entry.commandId,
          historyGeneration: replay.checkpoint.historyGeneration,
          deviceId: await currentPushDeviceId(),
          text: entry.submission.attachmentText
            ? resolveComposerAttachments(
                entry.submission.attachmentText,
                new Map(files.map((file, index) => [file.key, attachmentIds[index]!])),
              )
            : entry.text,
          mode: "prompt" as const,
          modelId: entry.submission.modelId,
          attachmentIds: [
            ...new Set(attachmentIds.filter((resourceId): resourceId is string => !!resourceId)),
          ],
          skillIds: entry.submission.skillIds,
          command: entry.submission.command,
        };
      },
      (error) => patch({ state: "rejected", error }),
    );
    if (!prepared || pool.signal.aborted) return;
    patch({ input: prepared });
    const outcome = await client.submit(prepared);
    if (pool.signal.aborted) return;
    if (outcome.kind === "accepted") {
      pool.markPublished(prepared.attachmentIds);
      if (outcome.receipt.turnId) {
        patch({ state: "accepted", receipt: outcome.receipt });
        return;
      }
      for (const file of files) pool.release(created.id, file.key);
      patch(null);
      return;
    }
    patch(
      outcome.kind === "uncertain"
        ? { state: "uncertain", error: UNCERTAIN_SEND_ERROR }
        : { state: "rejected", error: outcome.error.message },
    );
  }

  function discardCreation(id: string) {
    const current = draftStore.getState().localDrafts.get(id);
    if (!current?.creation || current.sending) return;
    const { entry } = current.creation;
    releaseDraftAttachments(entry.submission.attachments);
    void props.draftCache?.deleteSend?.(props.scope, id, entry.commandId);
    changeLocalDraft(id, (draft) => ({ ...draft, creation: undefined, error: undefined }));
  }

  const listedArchived = useRef(false);
  useEffect(() => {
    if (listedArchived.current === archived) return;
    listedArchived.current = archived;
    void listThreads(archived);
  }, [archived]);
  async function update(
    id: string,
    change: { title?: string; archived?: boolean; regenerateTitle?: true },
  ) {
    if (id.startsWith("draft:")) {
      changeLocalDraft(id, (draft) => ({ ...draft, title: change.title ?? draft.title }));
      setRename(undefined);
      return;
    }
    if (!client.rpc) return;
    const target =
      threadMetadata.getState().threads.get(id) ??
      (await attempt(() => client.rpc!.threads.get({ threadId: id }), setError));
    if (!target) return;
    const revision = client.thread(id).checkpoint?.projectionRevision ?? target.revision;
    const changed = await attempt(
      () => client.rpc!.threads.update({ threadId: id, expectedRevision: revision, ...change }),
      setError,
    );
    if (changed) {
      upsert(changed);
      void refreshSidebar(queries);
      setRename(undefined);
    }
  }
  async function deleteThread() {
    const id = confirmDelete;
    if (!id) return;
    if (id.startsWith("draft:")) {
      removeLocalDraft(id);
      setConfirmDelete(undefined);
      if (activeRef.current && selectedRef.current === id) createThread();
      return;
    }
    const rpc = client.rpc;
    if (!rpc) return;
    const checkpoint =
      client.thread(id).checkpoint ??
      (await attempt(() => rpc.threads.sync({ threadId: id }), setError))?.checkpoint;
    if (!checkpoint) return;
    const deleted = await attempt(
      () =>
        rpc.threads.delete({
          threadId: id,
          commandId: crypto.randomUUID(),
          historyGeneration: checkpoint.historyGeneration,
        }),
      setError,
    );
    if (!deleted) return;
    setThreads((items) => items.filter((item) => item.id !== id));
    void refreshSidebar(queries);
    drafts.current.delete(id);
    patchPending(id, () => []);
    setConfirmDelete(undefined);
    if (activeRef.current && selectedRef.current === id) createThread();
  }
  const sidebarThreads = [
    ...(!archived ? draftIds.map((id) => ({ id, source: undefined })) : []),
    ...threads
      .filter((thread) => thread.archived === archived)
      .map((thread) => ({
        id: thread.id,
        title: thread.title,
        draft: false,
        editable: thread.capabilities.edit,
        archived: thread.archived,
        source: thread,
      })),
  ];
  const dropConnectionError = useEventCallback(() => {
    setError(undefined);
    void client.checkConnection();
  });
  useEffect(() => {
    if (!error) return;
    if (isConnectionFailure(error)) return dropConnectionError();
    toast.add({ id: "app-error", title: error, type: "error", onClose: () => setError(undefined) });
  }, [error, dropConnectionError]);
  useConnectionNotice({ online, deviceOnline, retry: () => reconnectAttempt(client) });

  const renameSidebarThread = useEventCallback((id: string, title: string) =>
    setRename({ id, title }),
  );
  const regenerateSidebarTitle = useEventCallback((id: string) => {
    toast.add({ title: "Regenerating title", type: "info" });
    void update(id, { regenerateTitle: true });
  });
  const archiveSidebarThread = useEventCallback(
    (id: string, archived: boolean) => void update(id, { archived }),
  );
  const selectExternal = useEventCallback((id: string) => {
    changeView({ view: "others", otherThread: id, ref: undefined, message: undefined });
  });
  const selectSearchHit = useEventCallback((hit: SearchHit) => {
    if (hit.surface !== "native") {
      selectExternal(hit.threadId);
      return;
    }
    if (hit.messageId && hit.position !== undefined)
      openThreadAtMessage(hit.threadId, { position: hit.position, messageId: hit.messageId });
    select(hit.threadId);
  });
  const openSettings = useEventCallback(() => changeView({ settings: "account" }));
  const openDesign = useEventCallback(
    () =>
      void navigate({
        to: "/design-system",
        state: selectedId.startsWith("draft:")
          ? { draftThreadId: selectedId }
          : { chatThreadId: selectedId },
      }),
  );
  const logout = useEventCallback(
    () =>
      void attempt(async () => {
        if (
          notifications.store.getState().background &&
          !(await backgroundPush.apply({ background: false }))
        ) {
          setError(
            backgroundPush.store.getState().error ??
              "Could not disable background push before signing out.",
          );
          return;
        }
        await props.onLogout();
      }, setError),
  );
  const newThreadKeys = useShortcut("newThread");
  const settingsKeys = useShortcut("settings");
  useAppShortcuts({
    enabled: active,
    blocked: !!settings,
    newThread: createThread,
    settings: openSettings,
    sidebar: () => {
      const focused = document.activeElement?.closest("#sidebar");
      panels.getState().toggleSidebar();
      if (focused) focusMainComposer();
    },
    rightPanel: () => {
      const focused = document.activeElement?.closest("#right-panel");
      panels.getState().toggle(selectedId);
      if (focused) focusMainComposer();
    },
  });
  const showView = useEventCallback((view?: OtherView) =>
    changeView({ view, otherThread: undefined }),
  );
  const openWorkflowThread = useEventCallback((threadId: string, source?: MessageLocation) => {
    blurForThreadNavigation();
    if (source) openThreadAtWorkflowCard(threadId, source);
    if (threadId === directThread?.id) {
      void navigate({ to: "/dm", search: {} });
      return;
    }
    void navigate({ to: "/threads/$threadId", params: { threadId }, search: {} });
  });
  const selectWorkflowRun = useEventCallback((runId: string) => {
    focusWorkflowCard(runId);
    // The sidebar covers the board on narrow screens, so step aside to reveal the card.
    if (isNarrowWorkspace() && panels.getState().sidebar.open) panels.getState().toggleSidebar();
  });
  const otherView = external || archived || workflowsView ? search.view : undefined;
  const sidebarToolbar = useMemo(
    () => (
      <div className="sidebar-search-row flex items-center gap-1 min-w-0 mb-3">
        <SidebarSearch
          label={workflowsView ? "Search workflows" : "Search conversations"}
          onSearch={changeSearchQuery}
        />
        <nav
          className="sidebar-tabs flex items-center gap-0.5"
          aria-label="Conversation filters and actions"
        >
          <ViewSwitcher view={otherView} owner={owner} onChange={showView} />
          <IconButton
            label="New conversation"
            tooltip="New conversation"
            shortcut="newThread"
            className="sidebar-new"
            onClick={createThread}
          >
            <MessageCirclePlus />
          </IconButton>
        </nav>
      </div>
    ),
    [otherView, workflowsView, owner, showView, createThread],
  );
  const sidebarFooter = useMemo(
    () => (
      <footer className="sidebar-footer flex items-center gap-2 pt-3">
        <ActorAvatar displayName={viewer.displayName} avatarUrl={viewer.avatarUrl} />
        <span className="viewer-name text-sm whitespace-nowrap overflow-hidden text-ellipsis">
          {viewer.displayName}
        </span>
        <span className="toolbar-spacer flex-1" />
        <ContextMenu>
          <ContextMenuTrigger
            render={
              <IconButton label="Settings" shortcut="settings" onClick={openSettings}>
                <SettingsIcon />
              </IconButton>
            }
          />
          <ContextMenuContent side="top" align="end">
            <ContextMenuItem onClick={openSettings}>
              <SettingsIcon /> Settings{" "}
              <span className="ml-auto text-xs text-muted-foreground">{settingsKeys.label}</span>
            </ContextMenuItem>
            <ContextMenuItem onClick={openDesign}>
              <Palette /> Design
            </ContextMenuItem>
            <ContextMenuItem variant="destructive" onClick={logout}>
              <LogOut /> Logout
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      </footer>
    ),
    [viewer, openSettings, openDesign, logout, settingsKeys.label],
  );
  const actionThread =
    !external && !workflowsView && !reference ? (selected ?? selectedMetadata.data) : undefined;
  return (
    <MessageIdentityContext.Provider value={identities}>
      <ThemeSync client={client} />
      <WorkingIndicatorsContext value={workingIndicators}>
        <SkillCatalogContext value={catalog?.skills ?? noSkills}>
          <FileViewerProvider threadId={selectedId}>
            <NativeSubagentProvider
              threadId={selectedId ?? ""}
              running={selected?.displayStatus === "working"}
              foreground={active && !external && !workflowsView && !reference}
            >
              <Tooltip.Provider delay={350}>
                <main
                  ref={viewport}
                  className={`app-shell group/workspace fixed inset-x-0 top-0 flex h-dvh overflow-hidden ${sidebar ? "" : "sidebar-hidden"} ${rightOpen ? "" : "right-panel-hidden"}`}
                  aria-label="Chat workspace"
                >
                  <div className="sidebar-toggle fixed top-0 left-3 h-[var(--ui-header-height)] flex items-center z-40 [&_.icon-button]:size-8">
                    <PanelToggleButton
                      label={sidebar ? "Hide sidebar" : "Show sidebar"}
                      shortcut="sidebar"
                      open={sidebar}
                      onToggle={panels.getState().toggleSidebar}
                    >
                      {sidebar ? <PanelLeftClose /> : <PanelLeftOpen />}
                    </PanelToggleButton>
                  </div>
                  <RightPanelToggle
                    open={rightOpen}
                    onToggle={() => panels.getState().toggle(selectedId)}
                  />
                  <FloatingChatMenu
                    sidebarOpen={sidebar}
                    rightOpen={rightOpen}
                    onToggleSidebar={panels.getState().toggleSidebar}
                    onToggleRight={() => panels.getState().toggle(selectedId)}
                    onNewThread={createThread}
                    threadId={actionThread?.id}
                    archived={actionThread?.archived}
                    onShare={actionThread?.capabilities.share ? () => setSharing(true) : undefined}
                    onRename={
                      actionThread?.capabilities.edit && actionThread.kind !== "dm"
                        ? () => setRename({ id: actionThread.id, title: actionThread.title })
                        : undefined
                    }
                    onArchive={
                      actionThread?.capabilities.edit && actionThread.kind !== "dm"
                        ? () => void update(actionThread.id, { archived: !actionThread.archived })
                        : undefined
                    }
                    onDelete={
                      actionThread?.capabilities.edit && actionThread.kind !== "dm"
                        ? () => setConfirmDelete(actionThread.id)
                        : undefined
                    }
                    externalThreadId={
                      !reference && external && owner && externalId ? externalId : undefined
                    }
                  />
                  <WorkspacePanels
                    leftOpen={sidebar}
                    rightOpen={rightOpen}
                    leftWidth={sidebarLayout.width}
                    rightWidth={rightLayout.width}
                    layoutKey={selectedId}
                  >
                    {sidebar && !rightOpen ? (
                      <button
                        type="button"
                        aria-label="Close sidebar"
                        data-sidebar-scrim
                        className="absolute inset-0 z-20 hidden bg-overlay max-workspace:block"
                        onClick={panels.getState().toggleSidebar}
                      />
                    ) : null}
                    <WorkspaceSidePanel
                      side="left"
                      open={sidebar}
                      id="sidebar"
                      label="Sidebar width"
                      onWidthChange={panels.getState().resizeSidebar}
                    >
                      <aside className="sidebar flex flex-col bg-(--ui-sidebar-fill) text-sidebar-foreground p-3 pt-0 min-h-0 h-full">
                        <SidebarAmbientArt />
                        <header className="sidebar-header flex items-center gap-2 h-[var(--ui-header-height)] shrink-0 pl-[calc(var(--ui-control-compact)+var(--ui-space-unit)*3)] mb-3 [&_.brand]:leading-none">
                          <Wordmark />
                        </header>
                        {sidebarToolbar}
                        {archived && !results && !external ? (
                          <ThreadShortcutTargets
                            ids={sidebarThreads.map((thread) => thread.id)}
                            select={select}
                          />
                        ) : null}
                        {results ? (
                          <ThreadShortcutTargets
                            ids={results.items.map((hit) => hit.threadId)}
                            select={(id) => {
                              const hit = results.items.find((hit) => hit.threadId === id);
                              if (hit?.surface === "native") select(id);
                              else selectExternal(id);
                            }}
                          />
                        ) : null}
                        {external && owner && !results ? (
                          <ExternalSidebar selectedId={externalId} onSelect={selectExternal} />
                        ) : null}
                        {workflowsView && !results ? (
                          <WorkflowSidebar query={searchQuery} onSelect={selectWorkflowRun} />
                        ) : null}
                        {(results || (!external && !workflowsView)) &&
                          (results ? (
                            <>
                              <VirtualList
                                items={results.items}
                                itemKey={(hit) => hit.key}
                                label="Search results"
                                className="thread-list flex-1"
                                roving={{ selected: "[aria-current]" }}
                                estimate={92}
                                render={(hit) => (
                                  <SearchThreadButton
                                    id={hit.threadId}
                                    title={hit.title}
                                    excerpt={hit.excerpt}
                                    query={searchQuery}
                                    onSelect={() => selectSearchHit(hit)}
                                  />
                                )}
                              />
                              {results.items.length === 0 && !searching ? (
                                <p className="muted text-muted-foreground empty-list p-4 text-sm">
                                  No results
                                </p>
                              ) : null}
                              {results.nextCursor ? (
                                <Button
                                  variant="ghost"
                                  className="text-primary py-2 px-3 text-sm"
                                  disabled={searching}
                                  onClick={() => {
                                    if (!searching)
                                      void searchResults.fetchNextPage({ cancelRefetch: false });
                                  }}
                                >
                                  More results
                                </Button>
                              ) : null}
                            </>
                          ) : (
                            <>
                              {!archived ? (
                                <>
                                  {directThread ? (
                                    <div className="sidebar-direct mb-2 border-b border-border/70 pb-2">
                                      <DirectThreadCard
                                        thread={directThread}
                                        selected={selectedId === directThread.id}
                                        onSelect={select}
                                      />
                                    </div>
                                  ) : null}
                                  <SidebarQueue
                                    fallbackThreads={threads}
                                    draftIds={draftIds}
                                    viewer={viewer}
                                    external={external}
                                    models={catalog?.models}
                                    onNewThread={createThread}
                                    onSelect={select}
                                    onRename={renameSidebarThread}
                                    onRegenerateTitle={regenerateSidebarTitle}
                                    onArchive={archiveSidebarThread}
                                    onDelete={setConfirmDelete}
                                    onDiscardDraft={discardDraft}
                                  />
                                </>
                              ) : (
                                <VirtualList
                                  emptyState={
                                    !loadingThreads &&
                                    !threadListError &&
                                    sidebarThreads.length === 0 ? (
                                      <SidebarEmptyState view="archived" />
                                    ) : null
                                  }
                                  items={sidebarThreads}
                                  itemKey={(thread) => thread.id}
                                  label="Conversations"
                                  roving={{
                                    primary: ".thread-card-select",
                                    selected: "[aria-current]",
                                  }}
                                  scrollFade
                                  hasMore={!!nextCursor && !threadListError}
                                  loading={loadingThreads}
                                  onEndReached={() => {
                                    if (nextCursor) void listThreads(archived, nextCursor);
                                  }}
                                  className="thread-list flex-1"
                                  estimate={40}
                                  render={(thread) => (
                                    <SidebarThread
                                      id={thread.id}
                                      thread={thread.source}
                                      viewer={viewer}
                                      modelLabel={
                                        catalog?.models.find(
                                          (model) => model.id === thread.source?.modelId,
                                        )?.label
                                      }
                                      external={external}
                                      onSelect={select}
                                      onRename={renameSidebarThread}
                                      onRegenerateTitle={regenerateSidebarTitle}
                                      onArchive={archiveSidebarThread}
                                      onDelete={setConfirmDelete}
                                      onDiscardDraft={discardDraft}
                                    />
                                  )}
                                />
                              )}
                              {threadListError ? (
                                <Button
                                  variant="ghost"
                                  onClick={() => void listThreads(archived, nextCursor)}
                                >
                                  Retry loading conversations
                                </Button>
                              ) : null}
                            </>
                          ))}
                        {sidebarFooter}
                      </aside>
                    </WorkspaceSidePanel>
                    <div id="chat" className="chat-panel">
                      <div className="main-panel h-full relative min-w-0 min-h-0 flex flex-col">
                        <ChatBotanicalArt />
                        {reference ? (
                          <ThreadReferenceView target={reference} active={active} />
                        ) : null}
                        {!reference && external && owner ? (
                          <Suspense fallback={<ExternalSkeleton conversation />}>
                            <External threadId={externalId} />
                          </Suspense>
                        ) : null}
                        {!reference && workflowsView ? (
                          <Suspense fallback={null}>
                            <WorkflowBoard query={searchQuery} onOpen={openWorkflowThread} />
                          </Suspense>
                        ) : null}
                        {/* Hidden instead of unmounted, so switching views does not rebuild the timeline. */}
                        {!reference && selectedId && routeDraftExists ? (
                          <Activity mode={!external && !workflowsView ? "visible" : "hidden"}>
                            {(() => {
                              const thread = selected ?? selectedMetadata.data;
                              const conversationActions = thread ? (
                                <>
                                  {thread.capabilities.share ? (
                                    <IconButton
                                      label="Share conversation"
                                      tooltip="Share"
                                      onClick={() => setSharing(true)}
                                    >
                                      <Users />
                                    </IconButton>
                                  ) : null}
                                  <DropdownMenu>
                                    <DropdownMenuTrigger
                                      render={
                                        <IconButton label="Conversation actions" tooltip="Options">
                                          <MoreHorizontal />
                                        </IconButton>
                                      }
                                    />
                                    <DropdownMenuContent align="end" className="min-w-44">
                                      {thread.capabilities.edit && thread.kind !== "dm" ? (
                                        <>
                                          <DropdownMenuItem
                                            onClick={() =>
                                              setRename({ id: thread.id, title: thread.title })
                                            }
                                          >
                                            <Pencil />
                                            Rename
                                          </DropdownMenuItem>
                                          <DropdownMenuItem
                                            onClick={() =>
                                              void update(thread.id, { archived: !thread.archived })
                                            }
                                          >
                                            {thread.archived ? <ArchiveRestore /> : <Archive />}
                                            {thread.archived ? "Unarchive" : "Archive"}
                                          </DropdownMenuItem>
                                        </>
                                      ) : null}
                                      <CopySessionIdMenuItem threadId={thread.id} />
                                      {thread.capabilities.edit && thread.kind !== "dm" ? (
                                        <DropdownMenuItem
                                          variant="destructive"
                                          onClick={() => setConfirmDelete(thread.id)}
                                        >
                                          <Trash2 />
                                          Delete
                                        </DropdownMenuItem>
                                      ) : null}
                                    </DropdownMenuContent>
                                  </DropdownMenu>
                                </>
                              ) : null;
                              return (
                                <Chat
                                  threadId={selectedId}
                                  thread={thread}
                                  foreground={active}
                                  autoFocus={active && !settings && !search.ref && !search.message}
                                  catalog={catalog}
                                  onError={setError}
                                  draft={drafts.current.get(selectedId)}
                                  onDraft={(id, value) => drafts.current.set(id, value)}
                                  pending={pendingInputs.get(selectedId) ?? []}
                                  onPending={patchPending}
                                  onLocalChange={changeLocalDraft}
                                  onLocalSubmit={(id, submission) =>
                                    void submitDraft(id, submission)
                                  }
                                  onDiscardCreation={discardCreation}
                                  onRetryLoad={() => {
                                    void selectedMetadata.refetch();
                                    void client.selectThread(selectedId);
                                  }}
                                  loadError={selectedMetadata.error?.message}
                                  header={
                                    thread ? (
                                      <header className="thread-header flex items-center gap-2 h-[var(--ui-header-height)] min-h-0 px-6 py-0.5 [&_h1]:truncate [&_.icon-button]:size-8 max-workspace:gap-1 max-workspace:pl-15 group-[.sidebar-hidden]/workspace:pl-15 group-[.right-panel-hidden]/workspace:pr-[calc(var(--ui-space-unit)*5+2rem)]">
                                        {thread.kind === "dm" ? (
                                          <DirectThreadTitle />
                                        ) : (
                                          <h1>{thread.title || "Untitled"}</h1>
                                        )}
                                        {thread.archived ? (
                                          <span className="badge inline-flex items-center gap-1 bg-surface-hover text-muted-foreground rounded-sm py-1 px-2 text-xs whitespace-nowrap">
                                            Archived
                                          </span>
                                        ) : null}
                                        <span className="toolbar-spacer flex-1" />
                                        <div className="hidden workspace:flex items-center gap-2">
                                          {conversationActions}
                                        </div>
                                      </header>
                                    ) : undefined
                                  }
                                />
                              );
                            })()}
                          </Activity>
                        ) : null}
                        {!reference && !external && !workflowsView && !selectedId ? (
                          <div className="welcome">
                            <Button
                              title={
                                newThreadKeys.label
                                  ? `New conversation (${newThreadKeys.label})`
                                  : "New conversation"
                              }
                              aria-keyshortcuts={newThreadKeys.aria}
                              onClick={createThread}
                            >
                              <Plus />
                              New conversation
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    </div>
                    <WorkspaceSidePanel
                      side="right"
                      open={rightOpen}
                      id="right-panel"
                      resizeKey={selectedId}
                      onWidthChange={(width) => panels.getState().resize(selectedId, width)}
                      label="Right panel width"
                    >
                      <RightPanel threadId={selectedId ?? ""} foreground={active} />
                    </WorkspaceSidePanel>
                  </WorkspacePanels>
                  {settings ? (
                    <Settings
                      viewer={viewer}
                      onClose={() => changeView({ settings: undefined })}
                      tab={settings}
                      onTabChange={(settings) => changeView({ settings })}
                      agent={identities.agent}
                      theme={theme}
                      onTheme={chooseThemeMode}
                    />
                  ) : null}
                  {sharing && owner && selected ? (
                    <Modal title="Share conversation" onClose={() => setSharing(false)}>
                      <Suspense fallback={<SkeletonRows label="Loading people" rows={3} avatar />}>
                        <Sharing key={selected.id} thread={selected} />
                      </Suspense>
                    </Modal>
                  ) : null}
                  <Modal
                    open={!!rename}
                    title="Rename conversation"
                    onClose={() => setRename(undefined)}
                  >
                    <form
                      onSubmit={(event) => {
                        event.preventDefault();
                        if (rename) void update(rename.id, { title: rename.title });
                      }}
                    >
                      <Input
                        className="wide-input w-full"
                        autoFocus
                        aria-label="Conversation name"
                        value={rename?.title ?? ""}
                        onChange={(event) => {
                          if (rename) setRename({ ...rename, title: event.target.value });
                        }}
                        maxLength={512}
                      />
                      <div className="dialog-actions flex justify-end gap-2 mt-6">
                        <Button className="gap-2 rounded-sm px-4" type="submit">
                          Rename
                        </Button>
                      </div>
                    </form>
                  </Modal>
                  <Modal
                    open={!!confirmDelete}
                    title="Delete conversation?"
                    onClose={() => setConfirmDelete(undefined)}
                  >
                    <p>
                      {confirmDelete?.startsWith("draft:")
                        ? "This discards its message and unsaved file edits."
                        : "This removes the conversation and makes its files unavailable. Any active run will be canceled."}
                    </p>
                    <div className="dialog-actions flex justify-end gap-2 mt-6">
                      <Button
                        variant="secondary"
                        className="gap-2 rounded-sm px-4"
                        onClick={() => setConfirmDelete(undefined)}
                      >
                        Keep conversation
                      </Button>
                      <Button
                        variant="destructive"
                        className="gap-2 rounded-sm px-4"
                        onClick={() => void deleteThread()}
                      >
                        Delete
                      </Button>
                    </div>
                  </Modal>
                  {selectedId && !selectedId.startsWith("draft:") ? (
                    <NativeComputerViewer
                      key={selectedId}
                      threadId={selectedId}
                      enabled={
                        active &&
                        !external &&
                        !reference &&
                        !!actionThread?.capabilities.edit &&
                        actionThread.kind !== "dm"
                      }
                    />
                  ) : null}
                </main>
              </Tooltip.Provider>
            </NativeSubagentProvider>
          </FileViewerProvider>
        </SkillCatalogContext>
      </WorkingIndicatorsContext>
    </MessageIdentityContext.Provider>
  );
}
export default App;

// Bootstrap repeats on every reconnect; keeping the same list avoids rerendering every turn.
function sameWords(current: readonly string[], next: readonly string[]): readonly string[] {
  return current.length === next.length && current.every((word, index) => word === next[index])
    ? current
    : next;
}

// Search returns one hit per message, so a turn can match more than once.
