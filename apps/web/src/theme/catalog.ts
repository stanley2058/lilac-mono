import type { ThemeEntry } from "@stanley2058/lilac-client-protocol";
import { builtinThemes } from "./builtin";
import { resolveTheme, type ResolvedTheme, type ThemeKind } from "./resolve-theme";

export type ResolvedThemePair = Record<ThemeKind, ResolvedTheme>;

// Lilac is bundled so the first paint and every fallback need nothing from Core. Other themes are
// installed: Core serves them from its built-in and DATA_DIR theme directories.
export const LILAC_THEME_ID = "lilac";
export const lilacThemes: ResolvedThemePair = {
  light: resolveTheme(builtinThemes.light),
  dark: resolveTheme(builtinThemes.dark),
};

const resolved: Record<ThemeKind, WeakMap<ThemeEntry, ResolvedTheme>> = {
  light: new WeakMap(),
  dark: new WeakMap(),
};

/** One color scheme of an installed theme, resolved once per entry object. */
export function resolveEntryTheme(entry: ThemeEntry, kind: ThemeKind): ResolvedTheme | undefined {
  const variant = entry[kind];
  if (!variant) return undefined;
  const cached = resolved[kind].get(entry);
  if (cached) return cached;
  const theme = resolveTheme(
    {
      name: `${entry.id}-${kind}`,
      type: kind,
      colors: variant.colors,
      ...(variant.tokenColors ? { tokenColors: variant.tokenColors } : {}),
    },
    kind,
  );
  resolved[kind].set(entry, theme);
  return theme;
}
