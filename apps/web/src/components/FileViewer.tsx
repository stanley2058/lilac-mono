import { lazy, Suspense } from "react";
import { isNarrowWorkspace, subscribeNarrowWorkspace } from "../workspace-breakpoint";
import { SkeletonRows } from "./ui/skeleton";
import { fileDraftKey } from "../file-editors";
import { FileDocumentEditor } from "./FileDocumentEditor";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
const WorkspaceTree = lazy(() => import("./WorkspaceTree"));
import { ThreadReferenceView } from "./ThreadReferenceView";
import { ConversationIcon } from "./ConversationReference";
import { FileIcon } from "./FileIcon";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { defaultPanelTabs, defaultRightPanel, type PanelTabs, type PanelTab } from "../panel-store";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "./ui/tabs";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "./ui/dropdown-menu";
import { IconButton } from "./ui";
import { useStore } from "zustand";
import { Bot, Plus, X, Files, Maximize2, Minimize2, Pencil, Eye, Download } from "lucide-react";
import { useOptionalWorkspace, useWorkspace } from "../workspace-context";
import type { FileTarget } from "../file-target";
import { useFileResolution, useFileViewer } from "./file-viewer-context";
import {
  AttachmentPreviewBody,
  ResourcePreview,
  attachmentKind,
  useResourcePreviewText,
} from "./ResourcePreview";
import { FileSource } from "./FileSource";
import { AgentTabIcon, NativeAgentSidebar, NativeSubagentPanel } from "./SubagentPanel";
import { Button } from "./ui/button";
import { Tooltip, TooltipTrigger, TooltipContent } from "./ui/tooltip";
import { RightPanelWatermark } from "./PanelArtwork";
import "./file-viewer.css";

export function FileTargetPreview({
  target,
  onClose,
}: {
  target: FileTarget;
  onClose: () => void;
}) {
  const { file, error } = useFileResolution(target);
  const unresolved = error
    ? { status: "error" as const, message: error }
    : { status: "loading" as const };
  return (
    <ResourcePreview
      name={file?.name ?? target.name}
      href={file?.href ?? ""}
      kind={file ? attachmentKind(file.mediaType, file.name, file.href) : "text"}
      line={target.line}
      endLine={target.endLine}
      target={file ?? target}
      textState={file ? undefined : unresolved}
      onClose={onClose}
    />
  );
}

export function FilePanelContent({
  target,
  tabId,
  active = true,
}: {
  target: FileTarget;
  tabId?: string;
  active?: boolean;
}) {
  const workspace = useOptionalWorkspace();
  const viewer = useFileViewer();
  const [editing, setEditing] = useState(false);
  const { file, error } = useFileResolution(target, active);
  useEffect(() => {
    if (file && tabId && viewer)
      workspace?.panels.getState().resolveFile(viewer.threadId, tabId, file);
  }, [file, tabId, viewer, workspace]);
  const kind = file ? attachmentKind(file.mediaType, file.name, file.href) : "text";
  const loaded = useResourcePreviewText(file?.href ?? "", kind, active);
  const unresolved = error
    ? { status: "error" as const, message: error }
    : { status: "loading" as const };
  const text = file ? loaded : unresolved;
  const path = target.type === "path" ? target.path : (target.path ?? target.name);
  const media = file ? (
    <AttachmentPreviewBody
      key={file.href}
      name={file.name}
      mediaType={file.mediaType}
      href={file.href}
      kind={kind}
      fill
    />
  ) : null;
  const heading = (
    <Tooltip>
      <TooltipTrigger
        render={<div className="file-panel-heading flex items-center min-w-0 py-2 px-3 text-sm" />}
      >
        <span>
          <bdi>{file?.path ?? path}</bdi>
        </span>
      </TooltipTrigger>
      <TooltipContent>{file?.path ?? path}</TooltipContent>
    </Tooltip>
  );
  let editablePath: string | undefined;
  if (target.type === "path") editablePath = target.path;
  if (
    target.type === "resource" &&
    tabId?.startsWith("path:") &&
    target.href.startsWith("/api/files/")
  )
    editablePath = target.path;
  const canEdit = !!(editablePath && workspace && viewer);
  const actions = (
    <>
      <FileDownload name={file?.name ?? target.name} href={file?.href} />
      {canEdit ? (
        <IconButton
          label={editing ? "View file" : "Edit file"}
          aria-pressed={editing}
          onClick={() => setEditing(!editing)}
        >
          {editing ? <Eye /> : <Pencil />}
        </IconButton>
      ) : null}
    </>
  );
  if (kind === "text" && editing && editablePath && viewer)
    return (
      <FileDocumentEditor
        threadId={viewer.threadId}
        path={editablePath}
        target={target}
        active={active}
        heading={heading}
        actions={actions}
      />
    );
  if (kind === "text")
    return (
      <FileSource
        href={file?.href}
        name={file?.name ?? target.name}
        text={text}
        line={target.line}
        endLine={target.endLine}
        navigation={target}
        heading={heading}
        actions={actions}
      />
    );
  return (
    <>
      {heading}
      {media}
    </>
  );
}

export function FileDownload({ name, href }: { name: string; href?: string }) {
  if (!href)
    return (
      <IconButton label={`Download ${name}`} tooltip="Download" disabled>
        <Download />
      </IconButton>
    );
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            nativeButton={false}
            variant="ghost"
            size="icon"
            className="icon-button rounded-sm text-muted-foreground"
            aria-label={`Download ${name}`}
            render={<a href={href} download={name} />}
          />
        }
      >
        <Download />
      </TooltipTrigger>
      <TooltipContent>Download</TooltipContent>
    </Tooltip>
  );
}

export function RightPanel({ threadId, foreground }: { threadId: string; foreground: boolean }) {
  const { panels, fileEditors } = useWorkspace();
  const dirty = useStore(fileEditors, (state) => state.dirty);
  const [closing, setClosing] = useState<string>();
  const tabs = useStore(panels, (state) => state.tabs.get(threadId) ?? defaultPanelTabs);
  const open = useStore(panels, (state) => (state.threads.get(threadId) ?? defaultRightPanel).open);
  const visible = foreground && open;
  const actions = panels.getState();
  const activeTab = tabs.items.find((tab) => tab.id === tabs.activeId);
  const activePath = activeTab?.type === "file" ? activeTab.target.path : undefined;
  function draftKey(id: string) {
    const tab = tabs.items.find((item) => item.id === id);
    return tab?.type === "file" && tab.target.path
      ? fileDraftKey(threadId, tab.target.path)
      : undefined;
  }
  function closeTab(id: string) {
    const key = draftKey(id);
    if (key) fileEditors.getState().discard(key);
    actions.closeTab(threadId, id);
    setClosing(undefined);
  }
  return (
    <>
      <RightPanelTabs
        key={threadId}
        visible={visible}
        tabs={tabs}
        dirtyIds={
          new Set(
            tabs.items
              .filter((tab) => {
                const key = draftKey(tab.id);
                return key && dirty.has(key);
              })
              .map((tab) => tab.id),
          )
        }
        onFocus={(id) => actions.focusTab(threadId, id)}
        onClose={(id) => {
          const key = draftKey(id);
          if (key && dirty.has(key)) {
            setClosing(id);
            return;
          }
          closeTab(id);
        }}
        onAgents={() => actions.openAgents(threadId)}
        onFiles={() => actions.openFiles(threadId)}
        expandedSidebar={(tab) => {
          if (tab.type === "files" || tab.type === "agents") return null;
          if (tab.type === "agent")
            return <NativeAgentSidebar threadId={threadId} activeId={tab.agentId} />;
          return (
            <Suspense fallback={<SkeletonRows label="Loading files" rows={8} />}>
              <WorkspaceTree threadId={threadId} active={visible} activePath={activePath} />
            </Suspense>
          );
        }}
        renderTab={(tab, active) => {
          if (tab.type === "agents")
            return (
              <NativeSubagentPanel threadId={threadId} foreground={foreground && active} embedded />
            );
          if (tab.type === "agent")
            return (
              <NativeSubagentPanel
                threadId={threadId}
                targetId={tab.agentId}
                foreground={foreground && active}
                embedded
              />
            );
          if (tab.type === "thread")
            return <ThreadReferenceView target={tab.target} active={visible && active} panel />;
          if (tab.type === "files")
            return (
              <Suspense fallback={<SkeletonRows label="Loading files" rows={8} />}>
                <WorkspaceTree threadId={threadId} active={visible && active} />
              </Suspense>
            );
          return <FilePanelContent target={tab.target} tabId={tab.id} active={visible && active} />;
        }}
      />
      <Dialog
        open={!!closing}
        onOpenChange={(open) => {
          if (!open) setClosing(undefined);
        }}
      >
        <DialogContent>
          <DialogTitle>Discard unsaved edits?</DialogTitle>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setClosing(undefined)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (closing) closeTab(closing);
              }}
            >
              Discard and close
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function RightPanelTabs({
  tabs,
  onFocus,
  onClose,
  onAgents,
  onFiles,
  renderTab,
  visible = true,
  dirtyIds,
  expandedSidebar,
}: {
  tabs: PanelTabs;
  onFocus: (id: string) => void;
  onClose: (id: string) => void;
  onAgents: () => void;
  onFiles?: () => void;
  renderTab: (tab: PanelTab, active: boolean) => ReactNode;
  visible?: boolean;
  dirtyIds?: ReadonlySet<string>;
  /** The expanded panel's sidebar for the active tab; null hides it. */
  expandedSidebar?: (tab: PanelTab) => ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  if (expanded && !visible) setExpanded(false);
  function tabName(tab: PanelTab) {
    if (tab.type === "agents") return "Agents";
    if (tab.type === "files") return "Files";
    if (tab.type === "agent" || tab.type === "thread") return tab.title;
    return tab.target.name;
  }
  useLayoutEffect(() => {
    const viewport = list.current;
    const active = viewport?.querySelector<HTMLElement>('[role="tab"][data-active]');
    if (!viewport || !active) return;
    const bounds = viewport.getBoundingClientRect();
    const target = active.getBoundingClientRect();
    if (target.right > bounds.right) viewport.scrollLeft += target.right - bounds.right;
    else if (target.left < bounds.left) viewport.scrollLeft += target.left - bounds.left;
  }, [tabs.activeId, tabs.items.length]);
  useEffect(() => {
    if (!expanded) return;
    const collapse = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setExpanded(false);
    };
    const collapseWhenNarrow = () => {
      if (isNarrowWorkspace()) setExpanded(false);
    };
    collapseWhenNarrow();
    window.addEventListener("keydown", collapse);
    const stopWatching = subscribeNarrowWorkspace(collapseWhenNarrow);
    return () => {
      window.removeEventListener("keydown", collapse);
      stopWatching();
    };
  }, [expanded]);
  const activeTab = tabs.items.find((tab) => tab.id === tabs.activeId);
  const showWatermark = !activeTab || activeTab.type === "agents" || activeTab.type === "files";
  const sidebar = expanded && activeTab ? expandedSidebar?.(activeTab) : null;
  const tools = [
    { label: "Agents", icon: Bot, open: onAgents },
    ...(onFiles ? [{ label: "Files", icon: Files, open: onFiles }] : []),
  ];
  return (
    <>
      {expanded ? (
        <div
          className="file-panel-backdrop fixed inset-0 z-50 bg-overlay"
          aria-hidden
          onClick={() => setExpanded(false)}
        />
      ) : null}
      <aside
        className={`file-panel flex flex-col min-w-0 min-h-0 bg-sidebar text-sidebar-foreground ${expanded ? "fixed inset-4 z-50 rounded-lg shadow-lg overflow-hidden" : "h-full"}`}
        aria-label="Right panel"
        data-expanded={expanded}
      >
        <Tabs
          value={tabs.activeId ?? null}
          onValueChange={(value) => {
            if (typeof value === "string") onFocus(value);
          }}
          className="file-panel-tabs-root"
        >
          <div
            className={`file-panel-tab-bar flex items-center gap-1 flex-none pl-2 ${expanded ? "h-10 pr-2" : "h-[var(--ui-header-height)] pr-[calc(calc(var(--ui-space-unit)*3)_+_var(--ui-control-compact)_+_calc(var(--ui-space-unit)*2))]"}`}
          >
            <TabsList
              ref={list}
              className="file-panel-tabs flex justify-start overflow-x-auto overflow-y-hidden [flex:0_1_auto] w-auto min-w-0 p-0 gap-1 bg-transparent [scrollbar-width:none]"
              aria-label="Right panel tabs"
            >
              {tabs.items.map((tab) => (
                <div
                  className="file-panel-tab relative flex flex-none max-w-48"
                  role="presentation"
                  key={tab.id}
                >
                  <TabsTrigger
                    value={tab.id}
                    aria-keyshortcuts="Delete"
                    onKeyDown={(event) => {
                      if (event.key !== "Delete" && event.key !== "Backspace") return;
                      event.preventDefault();
                      onClose(tab.id);
                    }}
                  >
                    {tab.type === "agents" ? <Bot /> : null}
                    {tab.type === "agent" ? (
                      <AgentTabIcon agentId={tab.agentId} profile={tab.profile} />
                    ) : null}
                    {tab.type === "files" ? <Files /> : null}
                    {tab.type === "thread" ? (
                      <ConversationIcon surface={tab.target.surface} />
                    ) : null}
                    {tab.type === "file" ? (
                      <FileIcon
                        name={tab.target.name}
                        mediaType={
                          tab.target.type === "resource" ? tab.target.mediaType : undefined
                        }
                      />
                    ) : null}
                    <span>
                      {tabName(tab)}
                      {dirtyIds?.has(tab.id) ? (
                        <span role="img" aria-label="Unsaved edits">
                          {" "}
                          •
                        </span>
                      ) : null}
                    </span>
                  </TabsTrigger>
                  {/* A tab list holds only tabs; keyboard users close a tab with Delete. */}
                  <IconButton
                    className="file-tab-close"
                    label={`Close ${tabName(tab)}`}
                    tabIndex={-1}
                    aria-hidden
                    onClick={() => onClose(tab.id)}
                  >
                    <X />
                  </IconButton>
                </div>
              ))}
            </TabsList>
            <DropdownMenu>
              <DropdownMenuTrigger render={<IconButton label="Add tab" />}>
                <Plus />
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                {tools.map(({ label, icon: Icon, open }) => (
                  <DropdownMenuItem key={label} onClick={open}>
                    <Icon />
                    {label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <span className="flex-1" />
            <IconButton
              className="max-workspace:hidden"
              label={expanded ? "Restore panel" : "Expand panel"}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? <Minimize2 /> : <Maximize2 />}
            </IconButton>
          </div>
          <div className="flex flex-1 min-h-0 min-w-0">
            {sidebar ? (
              <div
                className={`file-panel-tree flex flex-none min-h-0 border-r border-border ${activeTab?.type === "agent" ? "w-56" : "w-64"}`}
              >
                {sidebar}
              </div>
            ) : null}
            <div className="file-panel-tab-content">
              {showWatermark ? <RightPanelWatermark /> : null}
              {tabs.items.map((tab) => (
                <TabsContent
                  key={tab.id}
                  value={tab.id}
                  keepMounted
                  className="file-panel-tab-page"
                  data-inactive={tabs.activeId !== tab.id || undefined}
                >
                  <VisitedTabContent active={visible && tabs.activeId === tab.id}>
                    {renderTab(tab, tabs.activeId === tab.id)}
                  </VisitedTabContent>
                </TabsContent>
              ))}
              {!tabs.items.length ? (
                <div className="flex h-full flex-col items-center justify-center gap-3 p-4">
                  <h2 className="text-sm font-medium">Open a tab</h2>
                  <div className="flex flex-col gap-1">
                    {tools.map(({ label, icon: Icon, open }) => (
                      <Button
                        key={label}
                        variant="ghost"
                        className="justify-start gap-2 px-3"
                        onClick={open}
                      >
                        <Icon />
                        {label}
                      </Button>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </Tabs>
      </aside>
    </>
  );
}

function VisitedTabContent({ active, children }: { active: boolean; children: ReactNode }) {
  const [visited, setVisited] = useState(active);
  if (active && !visited) setVisited(true);
  return active || visited ? children : null;
}
