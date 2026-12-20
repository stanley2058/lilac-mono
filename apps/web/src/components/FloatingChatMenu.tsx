import { copySessionId } from "./CopySessionIdMenuItem";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Menu,
  MessageCirclePlus,
  PanelLeft,
  PanelRight,
  Users,
  Pencil,
  Archive,
  ArchiveRestore,
  Copy,
  Trash2,
} from "lucide-react";
import { Button } from "./ui/button";
import { DropdownMenu, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { radialDirection } from "./ui/radial-direction";
import {
  findRadialItem,
  RadialMenuContent,
  RadialMenuItem,
  type RadialAim,
} from "./ui/radial-menu";
import { ExternalRadialItems } from "./ExternalActions";

// Lets a hold anywhere on the dot slide past the radial dead zone toward the nearest edge, and stays
// outside the mobile edge-swipe back gesture zone, which the page cannot cancel.
const EDGE_GAP = 24;
const DRAG_DISTANCE = 6;
const HOLD_MS = 300;

type Press = {
  id: number;
  x: number;
  y: number;
  left: number;
  top: number;
  phase: "pressed" | "dragging" | "aiming";
  aim: RadialAim;
  hold: ReturnType<typeof setTimeout>;
};

function visibleViewport() {
  const viewport = window.visualViewport;
  return {
    left: viewport?.offsetLeft ?? 0,
    top: viewport?.offsetTop ?? 0,
    width: viewport?.width ?? window.innerWidth,
    height: viewport?.height ?? window.innerHeight,
    scale: viewport?.scale ?? 1,
  };
}

export function FloatingChatMenu({
  sidebarOpen,
  rightOpen,
  onToggleSidebar,
  onToggleRight,
  onNewThread,
  threadId,
  archived,
  onShare,
  onRename,
  onArchive,
  onDelete,
  externalThreadId,
}: {
  sidebarOpen: boolean;
  rightOpen: boolean;
  onToggleSidebar: () => void;
  onToggleRight: () => void;
  onNewThread: () => void;
  threadId?: string;
  archived?: boolean;
  onShare?: () => void;
  onRename?: () => void;
  onArchive?: () => void;
  onDelete?: () => void;
  externalThreadId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [pressed, setPressed] = useState(false);
  const [aim, setAim] = useState<RadialAim>();
  const [position, setPosition] = useState<{ x: number; y: number }>();
  const [view, setView] = useState(visibleViewport);
  const anchor = useRef<HTMLDivElement>(null);
  const ring = useRef<HTMLDivElement>(null);
  const press = useRef<Press | undefined>(undefined);
  const suppressClick = useRef(false);
  const expanded = open || pressed;

  function move(x: number, y: number) {
    const bounds = anchor.current?.getBoundingClientRect();
    if (!bounds) return;
    const view = visibleViewport();
    setPosition({
      x: Math.max(
        view.left + EDGE_GAP,
        Math.min(x, view.left + view.width - bounds.width - EDGE_GAP),
      ),
      y: Math.max(
        view.top + EDGE_GAP,
        Math.min(y, view.top + view.height - bounds.height - EDGE_GAP),
      ),
    });
  }

  function startAiming() {
    const current = press.current;
    if (!current) return;
    current.phase = "aiming";
    suppressClick.current = true;
    setAim(current.aim);
    setOpen(true);
  }

  function updateAim(current: Press, x: number, y: number) {
    const direction = radialDirection(x - current.x, y - current.y);
    const label = direction && findRadialItem(ring.current, direction)?.label;
    const next = label ? { direction, label } : {};
    if (next.direction === current.aim.direction && next.label === current.aim.label) return;
    current.aim = next;
    setAim(next);
  }

  /** Runs the highlighted item, unless the pointer left it or its action changed since. */
  function runAimedItem(current: Press, x: number, y: number) {
    const { direction, label } = current.aim;
    if (!direction || radialDirection(x - current.x, y - current.y) !== direction) return;
    const item = findRadialItem(ring.current, direction);
    if (item?.label === label) item?.element.click();
  }

  function release() {
    const current = press.current;
    if (!current) return;
    clearTimeout(current.hold);
    press.current = undefined;
    setPressed(false);
    setAim(undefined);
    if (current.phase === "aiming") setOpen(false);
  }

  useLayoutEffect(() => {
    const resize = () => {
      setView(visibleViewport());
      const bounds = anchor.current?.getBoundingClientRect();
      if (!bounds?.width) {
        // The hidden dot still gets the click of a press that began before the resize.
        suppressClick.current = true;
        release();
        setOpen(false);
        return;
      }
      move(bounds.left, bounds.top);
    };
    // The page may have been zoomed before the dot mounted, leaving it out of view.
    if (visibleViewport().scale > 1) resize();
    window.addEventListener("resize", resize);
    window.visualViewport?.addEventListener("resize", resize);
    window.visualViewport?.addEventListener("scroll", resize);
    return () => {
      clearTimeout(press.current?.hold);
      window.removeEventListener("resize", resize);
      window.visualViewport?.removeEventListener("resize", resize);
      window.visualViewport?.removeEventListener("scroll", resize);
    };
  }, []);

  // An aimed action must not run on a conversation that replaced the one it was aimed in.
  useLayoutEffect(() => release(), [threadId, externalThreadId]);

  return createPortal(
    <div
      ref={anchor}
      data-floating-chat-menu
      onContextMenu={(event) => {
        // Android's own long press would otherwise cancel the hold.
        if (press.current) event.preventDefault();
      }}
      className="fixed top-1/2 z-40 workspace:hidden"
      style={
        position
          ? { left: position.x, top: position.y, right: "auto", bottom: "auto" }
          : { right: EDGE_GAP }
      }
    >
      <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon"
              data-expanded={expanded || undefined}
              className="size-11 rounded-full touch-none hover:bg-transparent aria-expanded:bg-transparent focus-visible:border-transparent focus-visible:ring-0"
            />
          }
          aria-label="Conversation menu"
          title="Conversation menu · Drag to move"
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0) return;
            // Open on click so a touch drag cannot open or activate a menu item.
            event.preventDefault();
            const bounds = anchor.current!.getBoundingClientRect();
            suppressClick.current = false;
            clearTimeout(press.current?.hold);
            press.current = {
              id: event.pointerId,
              x: event.clientX,
              y: event.clientY,
              left: bounds.left,
              top: bounds.top,
              phase: "pressed",
              aim: {},
              hold: setTimeout(startAiming, HOLD_MS),
            };
            setPressed(true);
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            const current = press.current;
            if (!current || current.id !== event.pointerId) return;
            if (current.phase === "aiming") {
              updateAim(current, event.clientX, event.clientY);
              return;
            }
            const dx = event.clientX - current.x;
            const dy = event.clientY - current.y;
            if (current.phase === "pressed" && Math.hypot(dx, dy) < DRAG_DISTANCE) return;
            clearTimeout(current.hold);
            current.phase = "dragging";
            suppressClick.current = true;
            setOpen(false);
            move(current.left + dx, current.top + dy);
          }}
          onPointerUp={(event) => {
            const current = press.current;
            if (!current || current.id !== event.pointerId) return;
            if (open && current.phase === "aiming")
              runAimedItem(current, event.clientX, event.clientY);
            release();
          }}
          onPointerCancel={(event) => {
            if (press.current?.id !== event.pointerId) return;
            suppressClick.current = true;
            release();
          }}
          onLostPointerCapture={(event) => {
            if (press.current?.id === event.pointerId) release();
          }}
          onClick={(event) => {
            event.preventDefault();
            if (suppressClick.current && event.detail !== 0) return;
            setOpen((value) => !value);
          }}
        >
          <span className="flex size-3 shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary/60 text-primary-foreground ring-1 ring-foreground/20 transition-all group-focus-visible/button:size-11 group-focus-visible/button:bg-primary group-focus-visible/button:ring-3 group-focus-visible/button:ring-ring/50 group-data-expanded/button:size-11 group-data-expanded/button:bg-primary group-data-expanded/button:shadow-md">
            <Menu className="opacity-0 transition-opacity group-focus-visible/button:opacity-100 group-data-expanded/button:opacity-100" />
          </span>
        </DropdownMenuTrigger>
        <RadialMenuContent
          ref={ring}
          aim={aim}
          view={view}
          aria-label="Conversation menu"
          finalFocus={(type) => type === "keyboard"}
        >
          {/* Each action keeps its direction in every view. A missing action leaves a gap. */}
          <RadialMenuItem
            direction="up"
            label="New conversation"
            caption="New"
            icon={<MessageCirclePlus />}
            onClick={onNewThread}
          />
          {onShare ? (
            <RadialMenuItem direction="up-right" label="Share" icon={<Users />} onClick={onShare} />
          ) : null}
          <RadialMenuItem
            direction="right"
            label={rightOpen ? "Hide right panel" : "Show right panel"}
            caption="Right panel"
            icon={<PanelRight />}
            onClick={onToggleRight}
          />
          {threadId ? (
            <RadialMenuItem
              direction="down-right"
              label="Copy session ID"
              caption="Copy ID"
              icon={<Copy />}
              onClick={() => copySessionId(threadId)}
            />
          ) : null}
          {onDelete ? (
            <RadialMenuItem
              direction="down"
              label="Delete"
              icon={<Trash2 />}
              variant="destructive"
              onClick={onDelete}
            />
          ) : null}
          {onArchive ? (
            <RadialMenuItem
              direction="down-left"
              label={archived ? "Unarchive" : "Archive"}
              icon={archived ? <ArchiveRestore /> : <Archive />}
              onClick={onArchive}
            />
          ) : null}
          <RadialMenuItem
            direction="left"
            label={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
            caption="Sidebar"
            icon={<PanelLeft />}
            onClick={onToggleSidebar}
          />
          {onRename ? (
            <RadialMenuItem
              direction="up-left"
              label="Rename"
              icon={<Pencil />}
              onClick={onRename}
            />
          ) : null}
          {externalThreadId ? <ExternalRadialItems threadId={externalThreadId} /> : null}
        </RadialMenuContent>
      </DropdownMenu>
    </div>,
    document.body,
  );
}
