import fs from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";
import { Result } from "better-result";
import { z } from "zod";
import { createLogger, errorCode, opaqueErrorMessage } from "@stanley2058/lilac-utils";
import { captureRuntimeError, projectCapturedRuntimeError } from "../../runtime/error-format";
import {
  MAX_INSTALLED_THEMES,
  styleDefinitionSchema,
  themeHexColorSchema,
  themeIdSchema,
  themeTokenColorSchema,
  themeVariantSchema,
  type StyleDefinition,
  type ThemeEntry,
  type ThemeVariant,
} from "@stanley2058/lilac-client-protocol";

/*
 * Installable themes. Each theme is a directory holding theme.json plus the files it names: a VS
 * Code theme file per color scheme and an optional Lilac style. Built-in themes ship beside Core;
 * DATA_DIR/themes holds operator themes and wins when a directory name repeats. Lilac itself is
 * bundled with the web app, so its id is reserved.
 */

export type ThemeIssue = {
  readonly theme: string;
  readonly file?: string;
  readonly message: string;
  /** An error leaves the theme out; a warning names a value that was dropped. */
  readonly level: "error" | "warning";
};
export type ThemeDiscovery = { readonly themes: ThemeEntry[]; readonly issues: ThemeIssue[] };
export type ThemeManifest = z.infer<typeof manifestSchema>;
/** A color file after projection: what Lilac reads, plus the values it had to drop. */
export type ThemeVariantFile = ThemeVariant & {
  readonly include?: string;
  readonly dropped: readonly string[];
};
export type DecodedThemeFile<T> = { ok: true; value: T } | { ok: false; message: string };

export const builtinThemesDirectory = path.resolve(import.meta.dir, "../../../builtin-themes");

export function resolveThemesDirectory(dataDir: string): string {
  return path.join(dataDir, "themes");
}

// Files are named relative to the theme directory and may not leave it.
const themeFileSchema = z
  .string()
  .transform((value) => value.replace(/^\.\//, ""))
  .pipe(z.string().regex(/^[\w.-]+\.jsonc?$/, "expected a .json file in the theme directory"));
const manifestSchema = z.strictObject({
  name: z.string().min(1).max(64),
  light: themeFileSchema.optional(),
  dark: themeFileSchema.optional(),
  style: themeFileSchema.optional(),
});
// VS Code theme files carry many fields Lilac ignores, so the raw shapes are open.
const rawVariantSchema = z.looseObject({
  include: z.unknown().optional(),
  colors: z.record(z.string(), z.unknown()).optional(),
  tokenColors: z.union([z.string(), z.array(z.unknown())]).optional(),
});
const rawTokenColorSchema = z.looseObject({
  name: z.unknown().optional(),
  scope: z.unknown().optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
});
const fontStyleSchema = themeTokenColorSchema.shape.settings.shape.fontStyle.unwrap();
const MAX_INCLUDE_DEPTH = 4;
const MAX_FILE_BYTES = 1024 * 1024;

function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) =>
      issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message,
    )
    .join("; ");
}

// Every read and parse failure becomes an issue message; a theme file can never stop Core.
function failureMessage(captured: ReturnType<typeof captureRuntimeError>, fallback: string) {
  return opaqueErrorMessage(projectCapturedRuntimeError(captured, fallback), fallback);
}

function parseJsonc(text: string) {
  return Result.try({
    try: () => Bun.JSONC.parse(text),
    catch: captureRuntimeError,
  });
}

/** Decodes theme.json. */
export function decodeThemeManifest(text: string): DecodedThemeFile<ThemeManifest> {
  return parseJsonc(text).match<DecodedThemeFile<ThemeManifest>>({
    err: (captured) => ({
      ok: false,
      message: `invalid JSON: ${failureMessage(captured, "parse failed")}`,
    }),
    ok: (value) => {
      const manifest = manifestSchema.safeParse(value);
      return manifest.success
        ? { ok: true, value: manifest.data }
        : { ok: false, message: describeIssues(manifest.error) };
    },
  });
}

/**
 * Decodes one VS Code color file into the workbench colors and token colors Lilac reads. Like VS
 * Code, it ignores values it cannot use: unset (null) colors pass silently, and other unusable values
 * are dropped and listed so an author can fix them.
 */
export function decodeThemeVariantFile(text: string): DecodedThemeFile<ThemeVariantFile> {
  return parseJsonc(text).match<DecodedThemeFile<ThemeVariantFile>>({
    err: (captured) => ({
      ok: false,
      message: `invalid JSON: ${failureMessage(captured, "parse failed")}`,
    }),
    ok: (value) => {
      const raw = rawVariantSchema.safeParse(value);
      if (!raw.success) return { ok: false, message: describeIssues(raw.error) };
      if (typeof raw.data.tokenColors === "string")
        return {
          ok: false,
          message: "tokenColors must be an inline array; convert a .tmTheme file to JSON first",
        };
      let include: string | undefined;
      if (raw.data.include !== undefined) {
        const file = themeFileSchema.safeParse(raw.data.include);
        if (!file.success) return { ok: false, message: `include: ${describeIssues(file.error)}` };
        include = file.data;
      }
      const dropped: string[] = [];
      const colors: Record<string, string> = {};
      for (const [key, color] of Object.entries(raw.data.colors ?? {})) {
        if (color === null) continue;
        const hex = themeHexColorSchema.safeParse(color);
        if (hex.success) colors[key] = hex.data;
        else dropped.push(`colors.${key}`);
      }
      const tokenColors: ThemeVariant["tokenColors"] = [];
      for (const [index, entry] of (raw.data.tokenColors ?? []).entries()) {
        const rule = rawTokenColorSchema.safeParse(entry);
        if (!rule.success)
          return { ok: false, message: `tokenColors.${index}: ${describeIssues(rule.error)}` };
        const settings: Record<string, string> = {};
        for (const key of ["foreground", "background"] as const) {
          if (rule.data.settings?.[key] === undefined) continue;
          const hex = themeHexColorSchema.safeParse(rule.data.settings[key]);
          if (hex.success) settings[key] = hex.data;
          else dropped.push(`tokenColors.${index}.settings.${key}`);
        }
        if (rule.data.settings?.fontStyle !== undefined) {
          const fontStyle = fontStyleSchema.safeParse(rule.data.settings.fontStyle);
          if (fontStyle.success) settings.fontStyle = fontStyle.data;
          else dropped.push(`tokenColors.${index}.settings.fontStyle`);
        }
        const projected = themeTokenColorSchema.safeParse({
          ...(typeof rule.data.name === "string" ? { name: rule.data.name } : {}),
          ...(rule.data.scope === undefined ? {} : { scope: rule.data.scope }),
          settings,
        });
        if (!projected.success)
          return { ok: false, message: `tokenColors.${index}: ${describeIssues(projected.error)}` };
        tokenColors.push(projected.data);
      }
      return {
        ok: true,
        value: { colors, tokenColors, dropped, ...(include ? { include } : {}) },
      };
    },
  });
}

/** Decodes a Lilac style file. */
export function decodeThemeStyleFile(text: string): DecodedThemeFile<StyleDefinition> {
  return parseJsonc(text).match<DecodedThemeFile<StyleDefinition>>({
    err: (captured) => ({
      ok: false,
      message: `invalid JSON: ${failureMessage(captured, "parse failed")}`,
    }),
    ok: (value) => {
      const style = styleDefinitionSchema.safeParse(value);
      return style.success
        ? { ok: true, value: style.data }
        : { ok: false, message: describeIssues(style.error) };
    },
  });
}

/**
 * Checks an assembled color scheme against the wire schema, so a theme that loads here can always
 * be served: one the schema would reject is left out instead of failing the whole catalog.
 */
export function decodeThemeVariant(variant: ThemeVariant): DecodedThemeFile<ThemeVariant> {
  const checked = themeVariantSchema.safeParse(variant);
  return checked.success
    ? { ok: true, value: checked.data }
    : { ok: false, message: describeIssues(checked.error) };
}

/** Whether a directory name can be a theme id. */
export function decodeThemeDirectoryName(name: string): boolean {
  return themeIdSchema.safeParse(name).success;
}

async function readText(filePath: string): Promise<DecodedThemeFile<string>> {
  const read = await Result.tryPromise({
    try: () => fs.readFile(filePath, "utf8"),
    catch: captureRuntimeError,
  });
  return read.match<DecodedThemeFile<string>>({
    ok: (text) =>
      text.length > MAX_FILE_BYTES
        ? { ok: false, message: "file is larger than 1 MB" }
        : { ok: true, value: text },
    err: (captured) => ({
      ok: false,
      message: failureMessage(captured, "could not read the file"),
    }),
  });
}

type Variant = { colors: Record<string, string>; tokenColors: ThemeVariant["tokenColors"] };
type ReadVariant =
  | { ok: true; value: Variant; dropped: string[] }
  | { ok: false; file: string; message: string };

// Follows `include` within the theme directory; included colors and rules come first.
async function readVariant(directory: string, file: string, depth: number): Promise<ReadVariant> {
  const text = await readText(path.join(directory, file));
  if (!text.ok) return { ok: false, file, message: text.message };
  const decoded = decodeThemeVariantFile(text.value);
  if (!decoded.ok) return { ok: false, file, message: decoded.message };
  const { include, dropped, colors, tokenColors = [] } = decoded.value;
  let base: { value: Variant; dropped: string[] } = {
    value: { colors: {}, tokenColors: [] },
    dropped: [],
  };
  if (include) {
    if (depth >= MAX_INCLUDE_DEPTH)
      return { ok: false, file, message: `include chain is deeper than ${MAX_INCLUDE_DEPTH}` };
    const included = await readVariant(directory, include, depth + 1);
    if (!included.ok) return included;
    base = included;
  }
  return {
    ok: true,
    value: {
      colors: { ...base.value.colors, ...colors },
      tokenColors: [...(base.value.tokenColors ?? []), ...tokenColors],
    },
    dropped: [...base.dropped, ...dropped.map((where) => `${file}: ${where}`)],
  };
}

type ReadTheme =
  | { ok: true; theme: ThemeEntry; warnings: ThemeIssue[] }
  | { ok: false; issue: ThemeIssue };

async function readTheme(directory: string, id: string): Promise<ReadTheme> {
  const fail = (message: string, file?: string): ReadTheme => ({
    ok: false,
    issue: { theme: id, ...(file ? { file } : {}), message, level: "error" },
  });
  const manifestText = await readText(path.join(directory, "theme.json"));
  if (!manifestText.ok) return fail(manifestText.message, "theme.json");
  const manifest = decodeThemeManifest(manifestText.value);
  if (!manifest.ok) return fail(manifest.message, "theme.json");
  const { name, style: styleFile } = manifest.value;
  if (!manifest.value.light && !manifest.value.dark && !styleFile)
    return fail("a theme needs colors or a style", "theme.json");
  const warnings: ThemeIssue[] = [];
  const variants: { light?: ThemeVariant; dark?: ThemeVariant } = {};
  for (const kind of ["light", "dark"] as const) {
    const file = manifest.value[kind];
    if (!file) continue;
    const variant = await readVariant(directory, file, 0);
    if (!variant.ok) return fail(variant.message, variant.file);
    const checked = decodeThemeVariant(variant.value);
    if (!checked.ok) return fail(checked.message, file);
    if (variant.dropped.length)
      warnings.push({
        theme: id,
        file,
        level: "warning",
        message: `ignored values that are not hex colors or known font styles: ${variant.dropped.slice(0, 8).join(", ")}${variant.dropped.length > 8 ? `, and ${variant.dropped.length - 8} more` : ""}`,
      });
    variants[kind] = checked.value;
  }
  let style: StyleDefinition | undefined;
  if (styleFile) {
    const text = await readText(path.join(directory, styleFile));
    if (!text.ok) return fail(text.message, styleFile);
    const decoded = decodeThemeStyleFile(text.value);
    if (!decoded.ok) return fail(decoded.message, styleFile);
    style = decoded.value;
  }
  return {
    ok: true,
    theme: { id, name, ...variants, ...(style ? { style } : {}) },
    warnings,
  };
}

/** Reads every theme directory under one root; a missing root holds no themes. */
export async function readThemeRoot(root: string): Promise<ThemeDiscovery> {
  const listed = await Result.tryPromise({
    try: () => fs.readdir(root, { withFileTypes: true }),
    catch: captureRuntimeError,
  });
  const listing = listed.match<
    { ok: true; dirents: Dirent[] } | { ok: false; missing: boolean; message: string }
  >({
    ok: (dirents) => ({ ok: true, dirents }),
    err: (captured) => ({
      ok: false,
      missing: errorCode(projectCapturedRuntimeError(captured, "unreadable")) === "ENOENT",
      message: failureMessage(captured, "could not read directory"),
    }),
  });
  if (!listing.ok)
    return {
      themes: [],
      issues: listing.missing ? [] : [{ theme: root, message: listing.message, level: "error" }],
    };
  const themes: ThemeEntry[] = [];
  const issues: ThemeIssue[] = [];
  const directories = listing.dirents.filter((entry) => entry.isDirectory());
  for (const entry of directories.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!decodeThemeDirectoryName(entry.name)) {
      issues.push({
        theme: entry.name,
        message: "directory name must be lowercase letters, digits and hyphens",
        level: "error",
      });
      continue;
    }
    if (entry.name === "lilac") {
      issues.push({
        theme: entry.name,
        message: "lilac is the bundled default and is reserved",
        level: "error",
      });
      continue;
    }
    const read = await readTheme(path.join(root, entry.name), entry.name);
    if (!read.ok) {
      issues.push(read.issue);
      continue;
    }
    themes.push(read.theme);
    issues.push(...read.warnings);
  }
  return { themes, issues };
}

/** Built-in themes followed by DATA_DIR themes; a DATA_DIR theme replaces a built-in one by id. */
export async function discoverThemes(options: {
  dataDir: string;
  builtinDirectory?: string;
}): Promise<ThemeDiscovery> {
  const [builtin, custom] = await Promise.all([
    readThemeRoot(options.builtinDirectory ?? builtinThemesDirectory),
    readThemeRoot(resolveThemesDirectory(options.dataDir)),
  ]);
  const replaced = new Set(custom.themes.map((theme) => theme.id));
  const themes = [...builtin.themes.filter((theme) => !replaced.has(theme.id)), ...custom.themes];
  const dropped = themes.slice(MAX_INSTALLED_THEMES).map(
    (theme): ThemeIssue => ({
      theme: theme.id,
      message: `only the first ${MAX_INSTALLED_THEMES} themes load`,
      level: "error",
    }),
  );
  return {
    themes: themes.slice(0, MAX_INSTALLED_THEMES),
    issues: [...builtin.issues, ...custom.issues, ...dropped],
  };
}

const logger = createLogger({ module: "surface:native:themes" });

/** The themes served to clients. Invalid files are logged and left out. */
export async function listThemes(dataDir: string): Promise<ThemeEntry[]> {
  const { themes, issues } = await discoverThemes({ dataDir });
  for (const issue of issues)
    logger.warn(issue.level === "error" ? "theme skipped" : "theme values ignored", issue);
  return themes;
}
