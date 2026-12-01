import { Result } from "better-result";
import type { CSSProperties } from "react";
import { z } from "zod";
import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import {
  themeEntrySchema,
  themeIdSchema,
  type StyleDefinition,
  type ThemeEntry,
} from "@stanley2058/lilac-client-protocol";
import { LILAC_THEME_ID, lilacThemes, resolveEntryTheme, type ResolvedThemePair } from "./catalog";
import type { ResolvedTheme, ThemeKind } from "./resolve-theme";
import { resolveStyle, styleVariableNames } from "./styles";

export type ThemeMode = "light" | "dark" | "system";
export type ThemeSelection = Record<ThemeKind, string>;
const selectionKey = "lilac-theme-palette-v1";
const modeKey = "lilac-theme-v1";
const styleKey = "lilac-style-v1";
// The selected installed themes, kept so the first paint needs nothing from Core.
const cacheKey = "lilac-theme-cache-v1";
const selectionSchema = z.object({ light: themeIdSchema, dark: themeIdSchema });
const cacheSchema = z.object({ themes: z.array(themeEntrySchema).max(3) });
const defaultSelection: ThemeSelection = { light: LILAC_THEME_ID, dark: LILAC_THEME_ID };
const themeStore = createStore(() => ({
  mode: "system" as ThemeMode,
  selection: defaultSelection,
  style: LILAC_THEME_ID,
  installed: [] as readonly ThemeEntry[],
  themes: lilacThemes,
  syntax: lilacThemes.dark.syntax,
  applied: { kind: "dark" as ThemeKind, theme: lilacThemes.dark },
  reload: undefined as (() => void) | undefined,
}));

export function useThemeMode() {
  return useStore(themeStore, (state) => state.mode);
}

export function useSyntaxTheme() {
  return useStore(themeStore, (state) => state.syntax);
}

export function useThemeSelection() {
  return useStore(themeStore, (state) => state.selection);
}

export function useStyleSelection() {
  return useStore(themeStore, (state) => state.style);
}

export function useAppliedTheme() {
  return useStore(themeStore, (state) => state.applied);
}

export function useInstalledThemes() {
  return useStore(themeStore, (state) => state.themes);
}

/** Installed themes from Core, in the order it serves them. */
export function useThemeEntries() {
  return useStore(themeStore, (state) => state.installed);
}

/** Rereads the theme directories, when a connection to Core can. */
export function useThemeReload() {
  return useStore(themeStore, (state) => state.reload);
}

export function registerThemeReload(reload: (() => void) | undefined) {
  themeStore.setState({ reload });
}

function findEntry(id: string) {
  return themeStore.getState().installed.find((entry) => entry.id === id);
}

function styleDefinition(id: string): StyleDefinition {
  return findEntry(id)?.style ?? {};
}

function selectedPair(): ResolvedThemePair {
  const { selection } = themeStore.getState();
  const pick = (kind: ThemeKind) => {
    const entry = findEntry(selection[kind]);
    return (entry && resolveEntryTheme(entry, kind)) ?? lilacThemes[kind];
  };
  return { light: pick("light"), dark: pick("dark") };
}

/** Replaces the installed themes and reapplies the selection; a missing theme falls back to Lilac. */
export function setInstalledThemes(installed: readonly ThemeEntry[]) {
  themeStore.setState({ installed });
  installThemes(selectedPair());
  applyStyle();
  saveCache();
}

/** The style's variables for a preview that shows a style other than the applied one. */
export function styleVariables(id: string): CSSProperties {
  const variables: Partial<Record<string, string>> = resolveStyle(styleDefinition(id));
  // Every variable is set, so the preview never inherits the applied style's overrides.
  return Object.fromEntries(
    styleVariableNames.map((name) => [
      `--ui-${name}`,
      variables[name] ?? `var(--ui-default-${name})`,
    ]),
  );
}

export function themeStyle(theme: ResolvedTheme): CSSProperties {
  return Object.fromEntries(
    Object.entries(theme.variables).map(([name, value]) => [`--ui-${name}`, value]),
  );
}

function decodeThemeMode(value: string | null | undefined): ThemeMode {
  return value === "light" || value === "dark" ? value : "system";
}

/** Shows a color scheme without saving it, as the design-system preview does. */
export function setThemeMode(value: string) {
  themeStore.setState({ mode: decodeThemeMode(value) });
  applyTheme();
}

/** Applies the person's color scheme and remembers it in this browser. */
export function chooseThemeMode(value: string) {
  setThemeMode(value);
  const saved = Result.try({
    try: () => localStorage.setItem(modeKey, themeStore.getState().mode),
    catch: () => "Storage unavailable",
  });
  saved.match({ ok: () => {}, err: () => {} });
}

export function installThemes(pair: { light: ResolvedTheme; dark: ResolvedTheme }) {
  themeStore.setState({ themes: pair });
  applyTheme();
}

export function selectTheme(id: string, kinds: readonly ThemeKind[]) {
  const current = themeStore.getState().selection;
  const selection: ThemeSelection = {
    light: kinds.includes("light") ? id : current.light,
    dark: kinds.includes("dark") ? id : current.dark,
  };
  themeStore.setState({ selection });
  installThemes(selectedPair());
  saveCache();
  const saved = Result.try({
    try: () => localStorage.setItem(selectionKey, JSON.stringify(selection)),
    catch: () => "Storage unavailable",
  });
  saved.match({ ok: () => {}, err: () => {} });
}

function effectiveKind(): ThemeKind {
  const mode = themeStore.getState().mode;
  if (mode !== "system") return mode;
  return matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function applyTheme() {
  const kind = effectiveKind();
  const theme = themeStore.getState().themes[kind];
  const root = document.documentElement;
  root.dataset.theme = themeStore.getState().mode;
  root.style.colorScheme = kind;
  for (const [name, value] of Object.entries(theme.variables))
    root.style.setProperty(`--ui-${name}`, value);
  const applied = themeStore.getState().applied;
  if (applied.kind !== kind || applied.theme !== theme)
    themeStore.setState({ applied: { kind, theme } });
  if (themeStore.getState().syntax !== theme.syntax) themeStore.setState({ syntax: theme.syntax });
}

export function readTheme(): ThemeMode {
  return Result.try({
    try: () => localStorage.getItem(modeKey),
    catch: () => "Storage unavailable",
  }).match({ ok: decodeThemeMode, err: () => "system" });
}

export function decodeThemeSelection(raw: string | null): ThemeSelection {
  if (raw === null) return defaultSelection;
  return Result.try({ try: () => JSON.parse(raw), catch: () => "Invalid theme selection" }).match({
    ok: (value) => {
      const parsed = selectionSchema.safeParse(value);
      return parsed.success ? parsed.data : defaultSelection;
    },
    err: () => defaultSelection,
  });
}

export function watchSystemTheme() {
  themeStore.setState({ mode: readTheme() });
  const media = matchMedia("(prefers-color-scheme: light)");
  media.addEventListener("change", applyTheme);
  applyTheme();
  return () => media.removeEventListener("change", applyTheme);
}

/** Applies the saved selection, style and cached themes before the first render. */
export async function loadSavedTheme() {
  const read = (key: string) =>
    Result.try({
      try: () => localStorage.getItem(key),
      catch: () => "Storage unavailable",
    }).match({ ok: (value) => value, err: () => null });
  themeStore.setState({
    selection: decodeThemeSelection(read(selectionKey)),
    style: decodeStyleSelection(read(styleKey)),
    installed: decodeThemeCache(read(cacheKey)),
  });
  installThemes(selectedPair());
  applyStyle();
}

/** Applies a style and remembers it in this browser. */
export function selectStyle(id: string) {
  themeStore.setState({ style: id });
  applyStyle();
  saveCache();
  const saved = Result.try({
    try: () => localStorage.setItem(styleKey, id),
    catch: () => "Storage unavailable",
  });
  saved.match({ ok: () => {}, err: () => {} });
}

function applyStyle() {
  const variables: Partial<Record<string, string>> = resolveStyle(
    styleDefinition(themeStore.getState().style),
  );
  const root = document.documentElement;
  for (const name of styleVariableNames) {
    const value = variables[name];
    if (value === undefined) root.style.removeProperty(`--ui-${name}`);
    else root.style.setProperty(`--ui-${name}`, value);
  }
}

export function decodeStyleSelection(raw: string | null): string {
  const parsed = themeIdSchema.safeParse(raw);
  return parsed.success ? parsed.data : LILAC_THEME_ID;
}

export function decodeThemeCache(raw: string | null): ThemeEntry[] {
  if (raw === null) return [];
  return Result.try({ try: () => JSON.parse(raw), catch: () => "Invalid theme cache" }).match({
    ok: (value) => {
      const parsed = cacheSchema.safeParse(value);
      return parsed.success ? parsed.data.themes : [];
    },
    err: () => [],
  });
}

// Keeps only the themes the selection and style use, so the cache stays small.
function saveCache() {
  const { selection, style, installed } = themeStore.getState();
  const used = new Set([selection.light, selection.dark, style]);
  const themes = installed.filter((entry) => used.has(entry.id));
  const saved = Result.try({
    try: () => localStorage.setItem(cacheKey, JSON.stringify({ themes })),
    catch: () => "Storage unavailable",
  });
  saved.match({ ok: () => {}, err: () => {} });
}
