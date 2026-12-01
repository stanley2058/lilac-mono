import { expect, test } from "bun:test";
import type { ThemeRegistration } from "shiki/core";
import githubLight from "shiki/themes/github-light.mjs";
import githubDark from "shiki/themes/github-dark.mjs";
import { resolveTheme } from "../src/theme/resolve-theme";
import { builtinThemes } from "../src/theme/builtin";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  styleDefinitionSchema,
  themeEntrySchema,
  type ThemeEntry,
} from "@stanley2058/lilac-client-protocol";
import { resolveEntryTheme } from "../src/theme/catalog";
import { decodeStyleSelection, decodeThemeCache, decodeThemeSelection } from "../src/theme/theme";
import { resolveStyle } from "../src/theme/styles";

// The themes Core ships, read the way the web app receives them.
const builtinRoot = join(import.meta.dir, "../../core/builtin-themes");
function builtinEntries(): ThemeEntry[] {
  return readdirSync(builtinRoot)
    .sort()
    .map((id) => {
      const read = (file: string) => JSON.parse(readFileSync(join(builtinRoot, id, file), "utf8"));
      const manifest = read("theme.json");
      return themeEntrySchema.parse({
        id,
        name: manifest.name,
        ...(manifest.light ? { light: read(manifest.light) } : {}),
        ...(manifest.dark ? { dark: read(manifest.dark) } : {}),
        ...(manifest.style ? { style: read(manifest.style) } : {}),
      });
    });
}
import { highlightCode } from "../src/components/rich-code";

test("VS Code roles preserve distinct control pairs, alpha and explicit transparency", () => {
  const theme = resolveTheme({
    type: "light",
    colors: {
      "editor.background": "#abcdef",
      "editor.foreground": "#123456",
      "sideBar.background": "#ffffff",
      "sideBar.foreground": "#000000",
      "button.background": "#123",
      "button.foreground": "#fff",
      "textLink.foreground": "#456",
      "textLink.activeForeground": "#789",
      "input.background": "#0000",
      "input.foreground": "#345",
      "list.activeSelectionBackground": "#10203040",
      "list.activeSelectionForeground": "#def",
      "menu.background": "#abc",
      "menu.foreground": "#456",
    },
  });
  expect(theme.variables.primary).toBe("#123");
  expect(theme.variables["primary-foreground"]).toBe("#fff");
  expect(theme.variables.link).toBe("#456");
  expect(theme.variables["input-background"]).toBe("#0000");
  expect(theme.variables["input-foreground"]).toBe("#345");
  expect(theme.variables.selection).toBe("#10203040");
  expect(theme.variables["selection-foreground"]).toBe("#def");
  expect(theme.variables.menu).toBe("#abc");
  expect(theme.variables["menu-foreground"]).toBe("#456");
});

test("sparse themes have complete fallbacks and invalid UI color values cannot become CSS", () => {
  const sparse = resolveTheme({
    type: "dark",
    colors: { "editor.background": "url(https://invalid.example)", "sideBar.background": "#12345" },
  });
  expect(sparse.variables.background).toBe(builtinThemes.dark.colors["editor.background"]);
  expect(sparse.variables.sidebar).toBe(sparse.variables.background);
  expect(Object.values(sparse.variables).every((value) => value.length > 0)).toBe(true);
  expect(JSON.stringify(sparse.variables)).not.toContain("invalid.example");
  expect(resolveTheme({ type: "light" }).variables.background).toBe(
    builtinThemes.light.colors["editor.background"],
  );
});

test("ordinary VS Code themes supply both UI and TextMate colors without manual mapping", async () => {
  for (const input of [githubLight, githubDark]) {
    const theme = resolveTheme(input);
    expect(theme.variables.background).toBe(input.colors?.["editor.background"] ?? "");
    expect(theme.syntax?.tokenColors).toBe(input.tokenColors);
    const tokens = await highlightCode('const value = "hello";', "typescript", theme.syntax);
    expect(tokens.flat().some((token) => token.color?.startsWith("#"))).toBe(true);
  }
});

test("Lilac highlights YAML keys, quoted and plain strings, and literals distinctly", async () => {
  for (const input of Object.values(builtinThemes)) {
    const theme = resolveTheme(input);
    const tokens = (
      await highlightCode(
        'name: "Lilac"\nmode: provider-only\nenabled: true\nretries: 3',
        "yaml",
        theme.syntax,
      )
    ).flat();
    const color = (text: string) => tokens.find((token) => token.content === text)?.color;
    expect(color("name")).toBeDefined();
    expect(color("provider-only")).toBeDefined();
    expect(color("true")).toBeDefined();
    expect(new Set([color("name"), color("provider-only"), color("true")]).size).toBe(3);
    expect(color("true")).toBe(color("3"));
    const string = tokens.find((token) => token.content.includes("Lilac"));
    expect(string?.color).toBe(color("provider-only"));
    expect(color("name")?.toLowerCase()).not.toBe(theme.variables.foreground);
    expect(color("provider-only")?.toLowerCase()).not.toBe(theme.variables.foreground);
  }
});

test("Lilac separates template expressions from string contents in both modes", async () => {
  for (const input of Object.values(builtinThemes)) {
    const theme = resolveTheme(input);
    const tokens = (
      await highlightCode("const url = `/api/${name}`;", "typescript", theme.syntax)
    ).flat();
    const color = (text: string) => tokens.find((token) => token.content === text)?.color;
    expect(color("name")?.toLowerCase()).toBe(theme.variables.foreground);
    expect(color("${")).toBeDefined();
    expect(color("${")).toBe(color("}"));
    expect(color("${")).toBe(color("const"));
    expect(tokens.find((token) => token.content.includes("/api/"))?.color).not.toBe(color("name"));
  }
});

test("syntax cache separates theme objects even when names match and preserves token styles", async () => {
  const source = "const value = 1;";
  const makeTheme = (foreground: string): ThemeRegistration => ({
    name: "same-name",
    type: "dark",
    colors: { "editor.background": "#000000", "editor.foreground": "#ffffff" },
    tokenColors: [{ scope: "keyword", settings: { foreground, fontStyle: "italic" } }],
  });
  const first = makeTheme("#ff0000"),
    second = makeTheme("#00ff00");
  const a = await highlightCode(source, "typescript", first);
  const b = await highlightCode(source, "typescript", second);
  expect(a.flat().some((token) => token.color === "#FF0000" && token.fontStyle === 1)).toBe(true);
  expect(b.flat().some((token) => token.color === "#00FF00" && token.fontStyle === 1)).toBe(true);
  expect(await highlightCode(source, "typescript", first)).toBe(a);
});

test("JSON theme metadata accepts explicit kind and general foreground fallback", () => {
  const input = { type: "light", colors: { foreground: "#123456" } };
  expect(resolveTheme(input).kind).toBe("light");
  expect(resolveTheme(input).variables.foreground).toBe("#123456");
  expect(resolveTheme(input, "dark").kind).toBe("dark");
});

test("contrast borders and explicit kind work for a sparse registered theme", () => {
  const theme = resolveTheme(
    { colors: { contrastBorder: "#ffff00", "widget.border": "#ff0000" } },
    "light",
  );
  expect(theme.variables.border).toBe("#ffff00");
  expect(theme.variables["input-border"]).toBe("#ffff00");
  expect(theme.variables.background).toBe(builtinThemes.light.colors["editor.background"]);
});

test("menu highlights derive from the menu pair without colliding with its surface", () => {
  for (const theme of Object.values(builtinThemes)) {
    const { variables } = resolveTheme(theme);
    expect(variables["menu-selection"]).not.toBe(variables.menu);
    expect(variables["menu-selection"]).toBe(
      `color-mix(in srgb, ${variables["menu-foreground"]} 12%, ${variables.menu})`,
    );
    expect(variables["menu-selection-foreground"]).toBe(variables["menu-foreground"]);
  }
  const { variables } = resolveTheme({
    colors: {
      "menu.background": "#123456",
      "menu.foreground": "#ffffff",
      "menu.selectionBackground": "#fedcba",
      "menu.selectionForeground": "#000000",
    },
  });
  expect(variables["menu-selection"]).toBe("#fedcba");
  expect(variables["menu-selection-foreground"]).toBe("#000000");
});

test("built-in theme pairs resolve each kind with a distinct raised surface", () => {
  const entries = builtinEntries();
  expect(entries.map((entry) => entry.id)).toEqual([
    "catppuccin",
    "gantry",
    "geist",
    "github",
    "kumo",
  ]);
  for (const entry of entries) {
    const light = resolveEntryTheme(entry, "light")!;
    const dark = resolveEntryTheme(entry, "dark")!;
    expect(light.kind).toBe("light");
    expect(dark.kind).toBe("dark");
    expect(light.syntax?.tokenColors?.length).toBeGreaterThan(0);
    for (const theme of [light, dark])
      expect(theme.variables["surface-raised"]).not.toBe(theme.variables.surface);
  }
});

test("raised surfaces derive a tint when a theme reuses the sidebar color", () => {
  const { variables } = resolveTheme({
    type: "dark",
    colors: {
      "editor.foreground": "#ffffff",
      "sideBar.background": "#181825",
      "editorWidget.background": "#181825",
    },
  });
  expect(variables["surface-raised"]).toBe("color-mix(in srgb, #ffffff 6%, #181825)");
});

test("stored theme selections fall back to Lilac when missing or unknown", () => {
  expect(decodeThemeSelection(null)).toEqual({ light: "lilac", dark: "lilac" });
  expect(decodeThemeSelection('{"light":"github","dark":"catppuccin"}')).toEqual({
    light: "github",
    dark: "catppuccin",
  });
  // Installed themes come and go, so any well-formed id is kept and a missing one renders Lilac.
  expect(decodeThemeSelection('{"light":"missing","dark":"github"}')).toEqual({
    light: "missing",
    dark: "github",
  });
  expect(decodeThemeSelection('{"light":"../theme","dark":"github"}')).toEqual({
    light: "lilac",
    dark: "lilac",
  });
  expect(decodeThemeSelection("not json")).toEqual({ light: "lilac", dark: "lilac" });
});

test("choosing a color scheme applies it and saves it for the next load", async () => {
  const saved = new Map<string, string>();
  const root = {
    dataset: {} as Record<string, string>,
    style: { colorScheme: "", setProperty() {} },
  };
  const globals = globalThis as Record<string, unknown>;
  const previous = {
    document: globals.document,
    matchMedia: globals.matchMedia,
    localStorage: globals.localStorage,
  };
  globals.document = { documentElement: root };
  globals.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globals.localStorage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value),
  };
  const { chooseThemeMode, readTheme, setThemeMode } = await import("../src/theme/theme");
  chooseThemeMode("light");
  expect(root.dataset.theme).toBe("light");
  expect(root.style.colorScheme).toBe("light");
  expect(readTheme()).toBe("light");
  // A preview shows a scheme without replacing the saved one.
  setThemeMode("dark");
  expect(root.dataset.theme).toBe("dark");
  expect(readTheme()).toBe("light");
  Object.assign(globals, previous);
});

test("styles resolve to bounded variables and reject raw CSS", () => {
  expect(resolveStyle({})).toEqual({});
  const kumo = resolveStyle(builtinEntries().find((entry) => entry.id === "kumo")!.style!);
  expect(kumo["text-base"]).toBe("14px");
  expect(kumo["radius-lg"]).toBe("0.5rem");
  expect(kumo["primary-fill"]).toStartWith("linear-gradient(");
  expect(kumo["control-shadow"]).toBeDefined();
  expect(kumo["glass-blur"]).toBe("0px");
  expect(kumo["message-edge"]).toBe("0 0 0 1px var(--ui-border)");
  // A definition with any value outside its bounds or format is rejected.
  for (const invalid of [
    { layering: "outline" },
    { radius: { lg: "url(https://invalid.example)" } },
    { radius: { lg: "80px" } },
    { text: { base: "4px" } },
    { primaryFill: "linear-gradient(red, blue)" },
  ])
    expect(styleDefinitionSchema.safeParse(invalid).success).toBe(false);
});

test("stored styles keep any theme id and fall back to Lilac when malformed", () => {
  expect(decodeStyleSelection(null)).toBe("lilac");
  expect(decodeStyleSelection("kumo")).toBe("kumo");
  expect(decodeStyleSelection("../kumo")).toBe("lilac");
});

test("the theme cache keeps only valid installed themes", () => {
  const kumo = builtinEntries().find((entry) => entry.id === "kumo")!;
  expect(decodeThemeCache(JSON.stringify({ themes: [kumo] }))).toEqual([kumo]);
  expect(decodeThemeCache(null)).toEqual([]);
  expect(decodeThemeCache("not json")).toEqual([]);
  const tampered = structuredClone(kumo);
  tampered.dark!.colors["editor.background"] = "url(https://invalid.example)";
  expect(decodeThemeCache(JSON.stringify({ themes: [tampered] }))).toEqual([]);
});

test("choosing a style sets its variables, clears the previous ones, and restores from the cache", async () => {
  const saved = new Map<string, string>();
  const properties = new Map<string, string>();
  const root = {
    dataset: {} as Record<string, string>,
    style: {
      colorScheme: "",
      setProperty: (name: string, value: string) => void properties.set(name, value),
      removeProperty: (name: string) => void properties.delete(name),
    },
  };
  const globals = globalThis as Record<string, unknown>;
  const previous = {
    document: globals.document,
    localStorage: globals.localStorage,
    matchMedia: globals.matchMedia,
  };
  globals.document = { documentElement: root };
  globals.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globals.localStorage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value),
  };
  const { loadSavedTheme, selectStyle, selectTheme, setInstalledThemes } =
    await import("../src/theme/theme");
  setInstalledThemes(builtinEntries());
  selectStyle("kumo");
  expect(properties.get("--ui-text-sm")).toBe("14px");
  expect(properties.get("--ui-sidebar-fill")).toBe("var(--ui-background)");
  expect(properties.get("--ui-hover-duration")).toBe("0s");
  expect(properties.get("--ui-radius-xl")).toBe("0.625rem");
  selectTheme("kumo", ["dark"]);
  expect(properties.get("--ui-background")).toBe("#030303");
  selectStyle("lilac");
  expect(properties.has("--ui-text-sm")).toBe(false);
  expect(properties.has("--ui-primary-fill")).toBe(false);
  expect(properties.has("--ui-glass-opacity")).toBe(false);
  // A fresh load applies the saved choices from the cache before Core answers.
  selectStyle("kumo");
  properties.clear();
  await loadSavedTheme();
  expect(properties.get("--ui-text-base")).toBe("14px");
  expect(properties.get("--ui-background")).toBe("#030303");
  Object.assign(globals, previous);
});

test("style previews set every style variable so they never inherit the applied style", async () => {
  const { setInstalledThemes, styleVariables } = await import("../src/theme/theme");
  const { styleVariableNames } = await import("../src/theme/styles");
  const globals = globalThis as Record<string, unknown>;
  const previous = {
    document: globals.document,
    localStorage: globals.localStorage,
    matchMedia: globals.matchMedia,
  };
  globals.document = {
    documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
  };
  globals.matchMedia = () => ({ matches: false });
  globals.localStorage = { getItem: () => null, setItem() {} };
  setInstalledThemes(builtinEntries());
  const lilac = styleVariables("lilac") as Record<string, string>;
  const kumo = styleVariables("kumo") as Record<string, string>;
  for (const name of styleVariableNames) {
    expect(lilac[`--ui-${name}`]).toBe(`var(--ui-default-${name})`);
    expect(kumo[`--ui-${name}`]).toBeDefined();
  }
  expect(kumo["--ui-radius-lg"]).toBe("0.5rem");
  Object.assign(globals, previous);
});
