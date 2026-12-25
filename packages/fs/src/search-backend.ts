import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { join, sep } from "node:path";

import type { Result as ResultType } from "better-result";

import { captureFilesystemOperation, type FileSystemOperationFailed } from "./filesystem-operation";
import type { GlobWalkParams, GlobWalkResult } from "./filesystem-host";
import { escapeGlobLiteral, matchesGlobWithDotfiles } from "./glob-match";
import { collectLocalGlobMatches, denyPathPatterns } from "./glob-walk";
import { ripgrep, type GrepOptions, type RipgrepError, type RipgrepResult } from "./ripgrep";

/** `native` is the runner Core uploads to SSH hosts. */
export type EffectiveSearchBackend = "node-rg" | "node-fs" | "native";

export type GlobSearchResult = {
  paths: string[];
  truncated: boolean;
  effectiveBackend: "node-rg";
};

export type SearchBackend = {
  grep(options: GrepOptions): Promise<ResultType<RipgrepResult, RipgrepError>>;
};

export type GlobBackend = {
  search(options: {
    cwd: string;
    patterns: readonly string[];
    maxEntries: number;
    denyPaths: readonly string[];
    dangerouslyAllow: boolean;
    signal?: AbortSignal;
  }): Promise<GlobSearchResult | null>;
  /** Used when `search` cannot answer. */
  walk(params: GlobWalkParams): Promise<ResultType<GlobWalkResult, FileSystemOperationFailed>>;
};

export const nodeRgBackend: SearchBackend = { grep: ripgrep };
export const nodeGlobBackend: GlobBackend = { search: fdGlob, walk: collectLocalGlobMatches };

function isDeniedPath(path: string, denyPaths: readonly string[]): boolean {
  return denyPaths.some((denyPath) => path === denyPath || path.startsWith(`${denyPath}${sep}`));
}

function isSkippableTraversalError(error: FileSystemOperationFailed): boolean {
  return (
    error.code === "EACCES" ||
    error.code === "EPERM" ||
    error.code === "ENOENT" ||
    error.code === "ENOTDIR"
  );
}

function isFileLikeGlobPattern(pattern: string): boolean {
  const lastSegment = pattern.split(/[\\/]/u).pop() ?? pattern;
  return lastSegment.includes(".");
}

function targetsNodeModules(pattern: string): boolean {
  return pattern.split(/[\\/]/u).includes("node_modules");
}

/**
 * A pattern for file names leaves out what ignore rules exclude, such as `.env` files and build
 * output. A pattern for directories, or for packages in `node_modules`, lists everything.
 */
function respectsIgnoreRules(includes: readonly string[]): boolean {
  return includes.every(
    (pattern) => isFileLikeGlobPattern(pattern) && !targetsNodeModules(pattern),
  );
}

function normalizeNativeGlob(pattern: string): string {
  return pattern
    .replace(/^\.\/+/, "")
    .split(sep)
    .join("/");
}

function usesExtendedGlob(pattern: string): boolean {
  return /[+@?!*]\(/u.test(pattern);
}

function literalGlobSearchRoot(pattern: string): string {
  const segments = pattern.split("/").filter((segment) => segment.length > 0);
  const prefix: string[] = [];
  for (const segment of segments) {
    if (segment === "." || segment === "..") return "";
    if (/[*?[\]{}()!+@]/u.test(segment)) return prefix.join("/");
    prefix.push(segment);
  }
  return prefix.slice(0, -1).join("/");
}

function matchesGlobContract(path: string, patterns: readonly string[]): boolean {
  return patterns.some(
    (pattern) =>
      matchesGlobWithDotfiles(path, pattern) || matchesGlobWithDotfiles(`${path}/`, pattern),
  );
}

function isExcludedByGlobContract(path: string, patterns: readonly string[]): boolean {
  let candidate = path;
  while (candidate.length > 0) {
    if (matchesGlobContract(candidate, patterns)) return true;
    const separator = candidate.lastIndexOf("/");
    if (separator === -1) return false;
    candidate = candidate.slice(0, separator);
  }
  return false;
}

function fdPrunedBasename(pattern: string): string | null {
  const match = /^\*\*\/([^*?[\]{}()!+@/]+)\/\*\*\/?$/u.exec(pattern);
  return match?.[1] ?? null;
}

function fdCandidatePatterns(pattern: string): string[] {
  // fd does not read extended globs. It lists everything below the root, and each path is matched later.
  if (usesExtendedGlob(pattern)) return [join(literalGlobSearchRoot(pattern), "**")];
  const withoutTrailingSlash = pattern.replace(/\/+$/u, "");
  const withoutTerminalGlobstar = withoutTrailingSlash.endsWith("/**")
    ? withoutTrailingSlash.slice(0, -3)
    : withoutTrailingSlash;
  return [...new Set([withoutTerminalGlobstar, withoutTrailingSlash, pattern])].filter(
    (candidate) => candidate.length > 0,
  );
}

function fdGlobArgs(params: {
  cwd: string;
  candidatePattern: string;
  excludes: readonly string[];
  denyPatterns: readonly string[];
  ignoreRules: boolean;
}): string[] {
  const args = [
    "--hidden",
    params.ignoreRules ? "--no-require-git" : "--no-ignore",
    "--case-sensitive",
    "--glob",
    "--full-path",
    "--print0",
    "--color",
    "never",
    "--base-directory",
    params.cwd,
  ];
  for (const exclude of params.excludes) {
    const basename = fdPrunedBasename(exclude);
    if (basename) args.push("--exclude", basename);
  }
  for (const denied of params.denyPatterns) args.push("--exclude", denied);

  const cwdPrefix = escapeGlobLiteral(normalizeNativeGlob(params.cwd));
  args.push("--", `${cwdPrefix}/${params.candidatePattern}`);
  return args;
}

async function collectFdGlobPattern(params: {
  cwd: string;
  pattern: string;
  candidatePattern: string;
  excludes: readonly string[];
  denyPatterns: readonly string[];
  ignoreRules: boolean;
  denyPaths: readonly string[];
  dangerouslyAllow: boolean;
  limit: number;
  paths: string[];
  seen: Set<string>;
  signal?: AbortSignal;
}): Promise<boolean | null> {
  const child = spawn("fd", fdGlobArgs(params), {
    stdio: ["ignore", "pipe", "ignore"],
    signal: params.signal,
  });
  const stdout = child.stdout;
  if (!stdout) {
    child.kill("SIGTERM");
    return null;
  }

  return await new Promise<boolean | null>((resolve) => {
    let remainder = "";
    let terminatedAtLimit = false;
    let settled = false;

    const settle = (value: boolean | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const consumePath = (path: string) => {
      if (path.length === 0 || terminatedAtLimit) return;
      const withoutPrefix = path.startsWith("./") ? path.slice(2) : path;
      const normalized = withoutPrefix.endsWith("/") ? withoutPrefix.slice(0, -1) : withoutPrefix;
      if (normalized.length === 0 || params.seen.has(normalized)) return;
      if (!matchesGlobContract(normalized, [params.pattern])) return;
      if (isExcludedByGlobContract(normalized, params.excludes)) return;
      const absolute = join(params.cwd, normalized);
      if (!params.dangerouslyAllow && isDeniedPath(absolute, params.denyPaths)) return;
      params.seen.add(normalized);
      params.paths.push(normalized);
      if (params.paths.length <= params.limit) return;

      terminatedAtLimit = true;
      child.kill("SIGTERM");
      stdout.destroy();
    };

    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      if (terminatedAtLimit) return;
      remainder += chunk;
      while (!terminatedAtLimit) {
        const separator = remainder.indexOf("\0");
        if (separator === -1) break;
        consumePath(remainder.slice(0, separator));
        remainder = remainder.slice(separator + 1);
      }
    });

    child.on("error", () => settle(null));
    child.on("close", (code) => {
      if (!terminatedAtLimit && remainder.length > 0) consumePath(remainder);
      const exitedNormally = code === 0;
      const exitedAtLimit = terminatedAtLimit;
      settle(exitedNormally || exitedAtLimit ? terminatedAtLimit : null);
    });
  });
}

async function fdGlob(options: {
  cwd: string;
  patterns: readonly string[];
  maxEntries: number;
  denyPaths: readonly string[];
  dangerouslyAllow: boolean;
  signal?: AbortSignal;
}): Promise<GlobSearchResult | null> {
  const includes = options.patterns
    .filter((pattern) => pattern.length > 0 && !pattern.startsWith("!"))
    .map(normalizeNativeGlob);
  const excludes = options.patterns
    .filter((pattern) => pattern.startsWith("!"))
    .map((pattern) => normalizeNativeGlob(pattern.slice(1)))
    .filter((pattern) => pattern.length > 0);

  const denyPatterns = options.dangerouslyAllow
    ? []
    : denyPathPatterns(options.cwd, options.denyPaths);
  const ignoreRules = respectsIgnoreRules(includes);
  const limit = Math.max(0, Math.floor(options.maxEntries));
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const pattern of new Set(includes)) {
    const literalRoot = literalGlobSearchRoot(pattern);
    const absoluteRoot = join(options.cwd, literalRoot);
    if (
      literalRoot.length > 0 &&
      !seen.has(literalRoot) &&
      (options.dangerouslyAllow || !isDeniedPath(absoluteRoot, options.denyPaths)) &&
      matchesGlobContract(literalRoot, [pattern]) &&
      !isExcludedByGlobContract(literalRoot, excludes)
    ) {
      const stats = await captureFilesystemOperation(() => fs.lstat(absoluteRoot));
      if (stats.isErr()) {
        if (!isSkippableTraversalError(stats.error)) return null;
      } else {
        if (stats.value.isSymbolicLink()) return null;
        seen.add(literalRoot);
        paths.push(literalRoot);
        if (paths.length > limit) break;
      }
    }

    for (const candidatePattern of fdCandidatePatterns(pattern)) {
      const truncated = await collectFdGlobPattern({
        ...options,
        pattern,
        candidatePattern,
        excludes,
        denyPatterns,
        ignoreRules,
        limit,
        paths,
        seen,
      });
      if (truncated === null) return null;
      if (truncated) break;
    }
    if (paths.length > limit) break;
  }

  return {
    paths: paths.slice(0, limit).sort(),
    truncated: paths.length > limit,
    effectiveBackend: "node-rg",
  };
}
