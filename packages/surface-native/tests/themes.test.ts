import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { builtinThemesDirectory, discoverThemes, readThemeRoot } from "../src/themes";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function dataDirWith(files: Record<string, string>) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "lilac-themes-"));
  directories.push(dataDir);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dataDir, "themes", name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return dataDir;
}

test("built-in themes load without issues", async () => {
  const { themes, issues } = await readThemeRoot(builtinThemesDirectory);
  expect(issues).toEqual([]);
  expect(themes.map((theme) => theme.id)).toEqual([
    "catppuccin",
    "gantry",
    "geist",
    "github",
    "kumo",
  ]);
  for (const theme of themes) {
    expect(Object.keys(theme.light?.colors ?? {}).length).toBeGreaterThan(0);
    expect(Object.keys(theme.dark?.colors ?? {}).length).toBeGreaterThan(0);
  }
  expect(themes.filter((theme) => theme.style).map((theme) => theme.id)).toEqual([
    "gantry",
    "geist",
    "kumo",
  ]);
});

test("DATA_DIR themes read JSONC and includes, drop unusable values, and replace built-ins", async () => {
  const dataDir = await dataDirWith({
    "ember/theme.json": `{
      // VS Code theme files often carry comments and trailing commas.
      "name": "Ember",
      "dark": "./dark.json",
    }`,
    "ember/dark.json": JSON.stringify({
      include: "base.json",
      colors: {
        "editor.background": "#1a1110",
        "button.background": "#ff7a3d",
        "editor.lineHighlightBorder": null,
      },
      tokenColors: [
        { scope: "keyword", settings: { foreground: "#ff7a3d", fontStyle: "italic" } },
        { scope: "string", settings: { foreground: "red;background:url(x)", content: "x" } },
      ],
    }),
    "ember/base.json": JSON.stringify({
      colors: { "editor.foreground": "#f5e9e2", "editor.background": "#000000" },
      tokenColors: [{ scope: "comment", settings: { foreground: "#8a7a70" } }],
    }),
    "kumo/theme.json": JSON.stringify({ name: "Kumo Custom", style: "style.json" }),
    "kumo/style.json": JSON.stringify({ radius: { lg: "4px" } }),
  });
  const { themes, issues } = await discoverThemes({ dataDir });
  const ember = themes.find((theme) => theme.id === "ember");
  expect(ember?.dark?.colors).toEqual({
    "editor.foreground": "#f5e9e2",
    "editor.background": "#1a1110",
    "button.background": "#ff7a3d",
  });
  expect(ember?.dark?.tokenColors).toEqual([
    { scope: "comment", settings: { foreground: "#8a7a70" } },
    { scope: "keyword", settings: { foreground: "#ff7a3d", fontStyle: "italic" } },
    { scope: "string", settings: {} },
  ]);
  expect(issues).toEqual([
    expect.objectContaining({ theme: "ember", file: "dark.json", level: "warning" }),
  ]);
  const kumo = themes.filter((theme) => theme.id === "kumo");
  expect(kumo).toEqual([{ id: "kumo", name: "Kumo Custom", style: { radius: { lg: "4px" } } }]);
});

test("invalid theme directories are reported and left out", async () => {
  const dataDir = await dataDirWith({
    "lilac/theme.json": JSON.stringify({ name: "Lilac", style: "style.json" }),
    "Bad Name/theme.json": JSON.stringify({ name: "Bad" }),
    "escape/theme.json": JSON.stringify({ name: "Escape", dark: "../escape.json" }),
    "textmate/theme.json": JSON.stringify({ name: "TextMate", dark: "dark.json" }),
    "textmate/dark.json": JSON.stringify({ colors: {}, tokenColors: "./dark.tmTheme" }),
    "loose/theme.json": JSON.stringify({ name: "Loose", style: "style.json" }),
    "loose/style.json": JSON.stringify({ radius: { lg: "80px" } }),
    "empty/theme.json": JSON.stringify({ name: "Empty" }),
    // A hex value under a key the wire schema rejects must not reach the served catalog.
    "oddkey/theme.json": JSON.stringify({ name: "Odd key", dark: "dark.json" }),
    "oddkey/dark.json": JSON.stringify({ colors: { "editor background": "#000000" } }),
    "missing/dark.json": "{}",
  });
  const { themes, issues } = await discoverThemes({ dataDir });
  expect(themes.map((theme) => theme.id)).toEqual([
    "catppuccin",
    "gantry",
    "geist",
    "github",
    "kumo",
  ]);
  const errors = Object.fromEntries(
    issues.map((issue) => [issue.theme, `${issue.level} ${issue.file ?? ""} ${issue.message}`]),
  );
  expect(Object.keys(errors).sort()).toEqual([
    "Bad Name",
    "empty",
    "escape",
    "lilac",
    "loose",
    "missing",
    "oddkey",
    "textmate",
  ]);
  expect(errors.lilac).toContain("reserved");
  expect(errors.escape).toContain("expected a .json file in the theme directory");
  expect(errors.textmate).toContain("convert a .tmTheme file to JSON");
  expect(errors.loose).toContain("expected a px or rem length from 0px to 32px");
  expect(errors.empty).toContain("a theme needs colors or a style");
  expect(errors.missing).toContain("theme.json");
  expect(errors.oddkey).toContain("dark.json");
  expect(issues.every((issue) => issue.level === "error")).toBe(true);
});
