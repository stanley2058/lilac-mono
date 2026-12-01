import type { StyleDefinition } from "@stanley2058/lilac-client-protocol";

// A style is a theme's shape: type scale, corner scale and control finish. Colors stay with the
// color theme, so any style pairs with any theme. Definitions arrive validated from Core (see
// styleDefinitionSchema): bounded lengths and named finishes, never raw CSS. Lilac's own style is
// the tokens.css defaults; other styles ship in theme directories.
export type { StyleDefinition };

const finishes = {
  gradient: {
    "primary-fill":
      "linear-gradient(to bottom, color-mix(in oklch, var(--ui-primary), white 15%), var(--ui-primary))",
    "primary-edge":
      "inset 0 1px 0 0 color-mix(in oklch, var(--ui-primary), white 30%), 0 0 0 1px color-mix(in oklch, var(--ui-primary), black 10%)",
  },
  subtle: { "control-shadow": "0 1px 2px 0 rgb(0 0 0 / 0.05)" },
  // The sidebar sits on the canvas, sticky layers are solid with an edge, and messages and the
  // selected row are plain fills outlined by the border color.
  hairline: {
    "sidebar-fill": "var(--ui-background)",
    "sidebar-edge": "inset -1px 0 0 var(--ui-border)",
    "header-edge": "0 1px 0 var(--ui-border)",
    "glass-blur": "0px",
    "glass-opacity": "100%",
    "accent-wash": "0%",
    "message-fill": "var(--ui-surface)",
    "message-self-fill": "var(--ui-surface)",
    "message-edge": "0 0 0 1px var(--ui-border)",
    "selection-mark": "transparent",
    "selection-edge": "0 0 #0000",
  },
  instant: { "hover-duration": "0s" },
} as const;

/** Every variable a style may set. A style leaves the rest at their `--ui-default-*` values. */
export const styleVariableNames = [
  "text-xs",
  "text-sm",
  "text-base",
  "text-lg",
  "radius-sm",
  "radius-md",
  "radius-lg",
  "radius-xl",
  "radius-2xl",
  "radius-3xl",
  "primary-fill",
  "primary-edge",
  "control-shadow",
  "sidebar-fill",
  "sidebar-edge",
  "header-edge",
  "glass-blur",
  "glass-opacity",
  "accent-wash",
  "message-fill",
  "message-self-fill",
  "message-edge",
  "selection-mark",
  "selection-edge",
  "hover-duration",
] as const;
type StyleVariable = (typeof styleVariableNames)[number];

/** Resolves a decoded style to the `--ui-*` variables it sets. */
export function resolveStyle(style: StyleDefinition): Partial<Record<StyleVariable, string>> {
  return {
    ...prefixed("text", style.text),
    ...prefixed("radius", style.radius),
    ...(style.primaryFill === "gradient" ? finishes.gradient : {}),
    ...(style.controlShadow === "subtle" ? finishes.subtle : {}),
    ...(style.layering === "hairline" ? finishes.hairline : {}),
    ...(style.hover === "instant" ? finishes.instant : {}),
  };
}

function prefixed(prefix: "text" | "radius", values: Record<string, string> | undefined) {
  return Object.fromEntries(
    Object.entries(values ?? {}).map(([name, value]) => [`${prefix}-${name}`, value]),
  ) as Partial<Record<StyleVariable, string>>;
}
