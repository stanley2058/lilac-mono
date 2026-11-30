import {
  createContext,
  use,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  DndContext,
  DragOverlay,
  MeasuringStrategy,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type ClientRect,
  type DragMoveEvent,
  type UniqueIdentifier,
} from "@dnd-kit/core";
import { cn } from "cn";
import { readMotionDuration } from "../../theme/motion";

/** Stable chip ids, so a moved entry keeps its element and drag identity. */
export function occurrenceKeys(names: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((name) => {
    const nth = seen.get(name) ?? 0;
    seen.set(name, nth + 1);
    return `${name}#${nth}`;
  });
}

/** Where `dragged` lands relative to `over`, judged by the dragged chip's center in a wrapping row. */
function placeNear(
  order: readonly string[],
  dragged: string,
  over: string,
  center: { x: number; y: number },
  rect: { top: number; bottom: number; left: number; width: number },
): readonly string[] {
  const after =
    center.y > rect.bottom || (center.y >= rect.top && center.x >= rect.left + rect.width / 2);
  const rest = order.filter((key) => key !== dragged);
  const at = rest.indexOf(over) + (after ? 1 : 0);
  const next = [...rest.slice(0, at), dragged, ...rest.slice(at)];
  return next.every((key, index) => key === order[index]) ? order : next;
}

/** `start` is the committed order when the drag began; an edit since then voids the drag. */
type DragState = { key: string; start: string; order: readonly string[] };
type DragTarget = Pick<DragMoveEvent, "active" | "over">;
type DropTarget = { id: UniqueIdentifier; rect: ClientRect };
type DragListeners = ReturnType<typeof useDraggable>["listeners"];

// Chips move as the pointer crosses them, so drop targets need fresh rects on every move.
const MEASURING = { droppable: { strategy: MeasuringStrategy.Always } };

const ChipOrder = createContext<{
  count: number;
  dragging?: string;
  move: (key: string, step: number) => void;
}>({
  count: 0,
  move: () => {},
});

/**
 * A wrapping row of chips that reorder by drag or by the arrow keys on a chip's position number.
 * `keys` is the committed order; `onReorder` runs once per drop or key press.
 */
export function SortableChips({
  keys,
  className,
  onReorder,
  renderChip,
  renderPreview,
  children,
}: {
  keys: readonly string[];
  className?: string;
  onReorder: (order: readonly string[]) => void;
  /** Renders a `SortableChip` for `key` at `position` in the shown order. */
  renderChip: (key: string, position: number) => ReactNode;
  /** The label shown on the chip that follows the pointer. */
  renderPreview: (key: string) => ReactNode;
  /** Controls after the chips, such as an add button. */
  children?: ReactNode;
}) {
  // While dragging, chips follow this preview order; the list commits once on drop.
  const [drag, setDragState] = useState<DragState | null>(null);
  // Drag events can arrive before React renders the previous preview, so handlers read this.
  const dragRef = useRef<DragState | null>(null);
  const setDrag = (next: DragState | null) => {
    dragRef.current = next;
    setDragState(next);
  };
  const [dropDuration, setDropDuration] = useState(150);
  const box = useRef<HTMLDivElement | null>(null);
  const refocus = useRef<number | null>(null);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
  );
  const committed = JSON.stringify(keys);
  // React may detach a moved chip while reordering, so keyboard moves restore focus afterwards.
  // Focus follows the position because same-name entries can swap without changing any key.
  useLayoutEffect(() => {
    const position = refocus.current;
    refocus.current = null;
    if (position === null) return;
    box.current?.querySelectorAll<HTMLElement>("[data-reorder]")[position]?.focus();
  });
  function move(key: string, step: number) {
    const from = keys.indexOf(key);
    const to = from + step;
    // A key press during a pointer drag would change the list under the drag's preview.
    if (dragRef.current || from < 0 || to < 0 || to >= keys.length) return;
    const order = keys.filter((other) => other !== key);
    order.splice(to, 0, key);
    refocus.current = to;
    onReorder(order);
  }
  function placed(
    state: DragState,
    active: DragTarget["active"],
    over: DropTarget | null,
  ): readonly string[] {
    const rect = active.rect.current.translated;
    if (!over || over.id === active.id || !rect) return state.order;
    const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    return placeNear(state.order, state.key, String(over.id), center, over.rect);
  }
  function preview(event: DragTarget) {
    const state = dragRef.current;
    if (!state) return;
    const order = placed(state, event.active, event.over);
    if (order !== state.order) setDrag({ ...state, order });
  }
  const live = drag?.start === committed ? drag : null;
  const order = live?.order ?? keys;
  return (
    <DndContext
      sensors={sensors}
      measuring={MEASURING}
      // Reordering stays within one wrapping row, and scrolling the settings panel would move
      // the chips out from under the pointer.
      autoScroll={false}
      collisionDetection={closestCenter}
      onDragStart={({ active }) => {
        setDropDuration(readMotionDuration());
        setDrag({ key: String(active.id), start: committed, order: keys });
      }}
      onDragOver={preview}
      onDragMove={preview}
      onDragCancel={() => setDrag(null)}
      onDragEnd={({ active, collisions }) => {
        const state = dragRef.current;
        setDrag(null);
        if (!state || state.start !== committed) return;
        // `over` can lag the final collision by one render, so the drop reads the collision.
        const hit = collisions?.[0];
        const rect: ClientRect | null | undefined = hit?.data?.droppableContainer?.rect.current;
        const order = placed(state, active, hit && rect ? { id: hit.id, rect } : null);
        if (order.some((key, index) => key !== keys[index])) onReorder(order);
      }}
    >
      <ChipOrder value={{ count: keys.length, dragging: live?.key, move }}>
        <div ref={box} className={className}>
          {order.map(renderChip)}
          {children}
        </div>
      </ChipOrder>
      {createPortal(
        <DragOverlay dropAnimation={{ duration: dropDuration, easing: "ease" }}>
          {live ? (
            <span className="inline-flex cursor-grabbing items-center gap-1 rounded-md bg-surface-raised px-2 py-0.5 text-xs text-surface-foreground shadow-overlay">
              <span className="text-muted-foreground tabular-nums">
                {live.order.indexOf(live.key) + 1}
              </span>
              {renderPreview(live.key)}
            </span>
          ) : null}
        </DragOverlay>,
        document.body,
      )}
    </DndContext>
  );
}

/**
 * Drag listeners that ignore events bubbling through React portals, such as text selection in
 * a chip's settings popover.
 */
function ownListeners(listeners: DragListeners): DragListeners {
  return Object.fromEntries(
    Object.entries(listeners ?? {}).map(([name, listener]) => [
      name,
      (event: SyntheticEvent) => {
        if (event.target instanceof Node && event.currentTarget.contains(event.target))
          listener(event);
      },
    ]),
  );
}

/** One chip in `SortableChips`. Its position number is the keyboard handle. */
export function SortableChip({
  id,
  position,
  label,
  disabled,
  className,
  children,
}: {
  id: string;
  position: number;
  /** Names the entry in the reorder handle's label. */
  label: string;
  disabled: boolean;
  className?: string;
  children: ReactNode;
}) {
  const { count, dragging, move } = use(ChipOrder);
  const draggable = useDraggable({ id, disabled });
  const droppable = useDroppable({ id, disabled });
  const setDragNode = draggable.setNodeRef;
  const setDropNode = droppable.setNodeRef;
  const setNodeRef = useCallback(
    (node: HTMLSpanElement | null) => {
      setDragNode(node);
      setDropNode(node);
    },
    [setDragNode, setDropNode],
  );
  return (
    <span
      ref={setNodeRef}
      {...ownListeners(draggable.listeners)}
      className={cn(
        className,
        "touch-manipulation",
        !disabled && "cursor-grab",
        dragging === id && "opacity-40",
      )}
    >
      <button
        type="button"
        data-reorder={id}
        className="rounded-sm text-muted-foreground tabular-nums outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        aria-label={`Reorder ${label}, ${position + 1} of ${count}`}
        aria-keyshortcuts="ArrowLeft ArrowRight"
        disabled={disabled}
        onKeyDown={(event) => {
          const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
          if (!step) return;
          event.preventDefault();
          move(id, step);
        }}
      >
        {position + 1}
      </button>
      {children}
    </span>
  );
}
