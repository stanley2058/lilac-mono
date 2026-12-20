import { createContext, useContext, type ReactNode, type Ref } from "react";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { X } from "lucide-react";
import { cn } from "cn";
import { radialDirections, radialOffset, type RadialDirection } from "./radial-direction";

/** What a held pointer points at. Without a direction, it rests on the center. */
export type RadialAim = { direction?: RadialDirection; label?: string };

const AimContext = createContext<RadialAim | undefined>(undefined);

const cellStyles =
  "absolute flex -translate-1/2 cursor-default flex-col items-center justify-center text-center text-xs leading-tight outline-hidden select-none [-webkit-touch-callout:none] [&_svg]:pointer-events-none [&_svg]:shrink-0";
// Percentages of the ring, so a small viewport scales the whole menu.
const ITEM_DISTANCE = 34;
const ITEM_SIZE = 25;
const slicePath = roundedSlice({ outer: 48.5, inner: 18.5, gap: 1.5, corner: 3.5 });

/** The slice pointing up, one item wide, around an origin at the center of the ring. */
function roundedSlice(slice: { outer: number; inner: number; gap: number; corner: number }) {
  const { outer, inner, corner } = slice;
  const halfAngle = Math.PI / radialDirections.length;
  // Edges run parallel to the line between two items, so the gap keeps its width.
  const edge = slice.gap / 2;
  const outerCorner = Math.sqrt((outer - corner) ** 2 - (edge + corner) ** 2);
  const innerCorner = Math.sqrt((inner + corner) ** 2 - (edge + corner) ** 2);
  const point = (side: 1 | -1, along: number, inset: number, scale = 1) => {
    const x = along * Math.sin(halfAngle) - inset * Math.cos(halfAngle);
    const y = -along * Math.cos(halfAngle) - inset * Math.sin(halfAngle);
    return `${(side * x * scale).toFixed(3)} ${(y * scale).toFixed(3)}`;
  };
  const outerArc = (side: 1 | -1) =>
    point(side, outerCorner, edge + corner, outer / (outer - corner));
  const innerArc = (side: 1 | -1) =>
    point(side, innerCorner, edge + corner, inner / (inner + corner));
  const turn = `A${corner} ${corner} 0 0 1`;
  return [
    `M${outerArc(-1)}`,
    `A${outer} ${outer} 0 0 1 ${outerArc(1)}`,
    `${turn} ${point(1, outerCorner, edge)}`,
    `L${point(1, innerCorner, edge)}`,
    `${turn} ${innerArc(1)}`,
    `A${inner} ${inner} 0 0 0 ${innerArc(-1)}`,
    `${turn} ${point(-1, innerCorner, edge)}`,
    `L${point(-1, outerCorner, edge)}`,
    `${turn} ${outerArc(-1)}Z`,
  ].join("");
}

/** The enabled item in a direction, for a held pointer that never touches it. */
export function findRadialItem(ring: HTMLElement | null, direction: RadialDirection) {
  const element = ring?.querySelector<HTMLElement>(
    `[data-direction="${direction}"]:not([data-disabled])`,
  );
  return element ? { element, label: element.ariaLabel } : undefined;
}

/** A ring of items in the center of the screen. Use inside `DropdownMenu`. */
export function RadialMenuContent({
  ref,
  aim,
  view,
  children,
  ...props
}: Pick<MenuPrimitive.Popup.Props, "finalFocus" | "aria-label"> & {
  ref?: Ref<HTMLDivElement>;
  aim?: RadialAim;
  /** The visible part of the page, which zooming or an on-screen keyboard can shrink. */
  view: { left: number; top: number; width: number; height: number; scale: number };
  children: ReactNode;
}) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Backdrop className="fixed inset-0 z-50 touch-none bg-overlay duration-100 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0" />
      <MenuPrimitive.Positioner
        className="pointer-events-none @container-size z-50 flex items-center justify-center outline-none"
        // Scaling back down keeps the ring the same size on screen when the page is zoomed.
        style={{
          position: "fixed",
          left: view.left,
          top: view.top,
          width: view.width * view.scale,
          height: view.height * view.scale,
          transform: `scale(${1 / view.scale})`,
          transformOrigin: "0 0",
        }}
      >
        <MenuPrimitive.Popup
          ref={ref}
          data-slot="radial-menu-content"
          className={cn(
            "group/radial relative size-[min(--spacing(76),100cqw-(--spacing(4)),100cqh-(--spacing(4)))] touch-none menu-glass rounded-full text-menu-foreground shadow-overlay ring-1 ring-border duration-100 outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-90 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
            // A held pointer aims by direction, so the item under it must not take its release.
            aim ? "pointer-events-none" : "data-open:pointer-events-auto",
          )}
          {...props}
        >
          <AimContext value={aim}>{children}</AimContext>
          <MenuPrimitive.Item
            aria-label="Close menu"
            data-aimed={(aim && !aim.direction) || undefined}
            className={cn(
              cellStyles,
              "top-1/2 left-1/2 size-[34%] rounded-full p-1 data-highlighted:bg-menu-selection data-highlighted:text-menu-selection-foreground data-aimed:bg-menu-selection data-aimed:text-menu-selection-foreground [&_svg]:size-5",
              aim?.label && "text-sm font-medium",
            )}
          >
            {aim?.label ? (
              <span className="line-clamp-3 max-w-full break-words">{aim.label}</span>
            ) : (
              <X />
            )}
          </MenuPrimitive.Item>
        </MenuPrimitive.Popup>
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}

export function RadialMenuItem({
  direction,
  label,
  caption = label,
  icon,
  variant = "default",
  ...props
}: Pick<MenuPrimitive.Item.Props, "onClick" | "disabled" | "render"> & {
  direction: RadialDirection;
  label: string;
  caption?: string;
  icon: ReactNode;
  variant?: "default" | "destructive";
}) {
  const aim = useContext(AimContext);
  const offset = radialOffset(direction);
  const destructive = variant === "destructive";
  // Where the center of the ring lies in this item's own percentages.
  const center = (axis: number) => `${50 - (axis * ITEM_DISTANCE * 100) / ITEM_SIZE}%`;
  return (
    <MenuPrimitive.Item
      data-slot="radial-menu-item"
      data-direction={direction}
      data-aimed={aim?.direction === direction || undefined}
      aria-label={label}
      className={cn(
        cellStyles,
        "group/radial-item pointer-events-none gap-1 text-inherit hover:no-underline data-disabled:opacity-50 [&_svg]:size-5",
        destructive
          ? "text-destructive"
          : "data-highlighted:text-menu-selection-foreground data-aimed:text-primary-foreground",
      )}
      style={{
        left: `${50 + offset.x * ITEM_DISTANCE}%`,
        top: `${50 + offset.y * ITEM_DISTANCE}%`,
        width: `${ITEM_SIZE}%`,
        height: `${ITEM_SIZE}%`,
      }}
      {...props}
    >
      <svg
        aria-hidden
        viewBox="-50 -50 100 100"
        className="absolute -z-1 -translate-1/2"
        style={{
          left: center(offset.x),
          top: center(offset.y),
          width: `${10_000 / ITEM_SIZE}%`,
          height: `${10_000 / ITEM_SIZE}%`,
        }}
      >
        <path
          d={slicePath}
          transform={`rotate(${(radialDirections.indexOf(direction) * 360) / radialDirections.length})`}
          className={cn(
            "fill-transparent",
            !aim &&
              "group-data-open/radial:pointer-events-auto group-data-disabled/radial-item:pointer-events-none",
            destructive
              ? "group-data-highlighted/radial-item:fill-destructive/10 group-data-aimed/radial-item:fill-destructive/20"
              : "group-data-highlighted/radial-item:fill-menu-selection group-data-aimed/radial-item:fill-primary",
          )}
        />
      </svg>
      {icon}
      <span className="max-w-full truncate">{caption}</span>
    </MenuPrimitive.Item>
  );
}
