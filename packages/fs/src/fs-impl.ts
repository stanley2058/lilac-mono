import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

import {
  localRunner,
  mayHaveChanged,
  type RunnerFailure,
  type RunnerConnection,
} from "@stanley2058/lilac-remote-runner";
import { Result, type Result as ResultType } from "better-result";

import {
  editFileStepSchema,
  fileReplySchema,
  globResultSchema,
  grepReplySchema,
  readFileBytesResultSchema,
  readFileResultSchema,
  writeFileResultSchema,
  type EditFileResult,
  type GlobResult,
  type GrepMode,
  type GrepResult,
  type ReadFileBytesResult,
  type ReadFileResult,
  type ReadFileStart,
  type SearchMode,
  type WriteFileResult,
} from "./results";
import { searchForEdit, type RegexSearch } from "./regex-edit";
import { expandTilde } from "./tilde";

export interface ReadFileOptions {
  start?: ReadFileStart;
  maxLines?: number;
  maxCharacters?: number;
  /** Applies to the returned textual payload. Must be at least 4 when set. */
  maxBytes?: number;
  format?: "raw" | "numbered" | "hashline";
  /** Bypass denylist guardrails for this call. */
  dangerouslyAllow?: boolean;
  signal?: AbortSignal;
}

export type FileEdit = {
  type: "replace_snippet";
  target: string;
  matching?: "exact" | "regex";
  newText: string;
  occurrence?: "first" | "all";
  /**
   * How many matches must exist for the edit to proceed.
   * Default is 1 (opencode-style safety).
   */
  expectedMatches?: number | "any";
};

export type HashlineEdit =
  | {
      op: "replace";
      pos: string;
      end?: string;
      lines?: string | readonly string[] | null;
    }
  | {
      op: "append" | "prepend";
      pos: string;
      lines?: string | readonly string[] | null;
    };

type EditFileOptions<Edit> = {
  path: string;
  edits: readonly Edit[];
  expectedHash?: string;
  dangerouslyAllow?: boolean;
  signal?: AbortSignal;
};

export type GlobOpts = {
  /** Must be absolute path. Default is the root. */
  baseDir?: string;
  /**
   * Maximum number of entries to return, default is 100
   */
  maxEntries?: number;
  mode?: SearchMode;
  dangerouslyAllow?: boolean;
  signal?: AbortSignal;
};

export type GrepOpts = {
  /** Relative paths resolve from the root. */
  baseDir?: string;
  /** Path to report for single-file matches when transport requires a different search path. */
  reportedFilePath?: string;
  regex?: boolean;
  maxResults?: number;
  fileExtensions?: string[];
  mode?: GrepMode;
  dangerouslyAllow?: boolean;
  signal?: AbortSignal;
};

type ResolvedTarget = {
  readonly home: string;
  readonly path: string;
  readonly denyPaths: readonly string[];
};

const DEFAULT_MAX_LINES = 2_000;
const DEFAULT_MAX_CHARACTERS = 10_000;

/** The runner takes whole numbers only. */
function wholeNumber(value: number, minimum: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(minimum, Math.floor(value)));
}

/** Applies the read defaults and rounds positions and limits to usable integers. */
export function textWindowRequest(params: {
  readonly start?: ReadFileStart;
  readonly maxLines?: number;
  readonly maxCharacters?: number;
}) {
  const { start = { type: "line", line: 1 }, maxLines, maxCharacters } = params;
  const limit = (value: number | undefined, fallback: number) =>
    wholeNumber(value !== undefined && Number.isFinite(value) ? value : fallback, 1);
  return {
    start:
      start.type === "line"
        ? {
            type: "line" as const,
            line: wholeNumber(start.line, 1),
            column: wholeNumber(start.column ?? 0, 0),
          }
        : { type: "offset" as const, offset: wholeNumber(start.offset, 0) },
    maxLines: limit(maxLines, DEFAULT_MAX_LINES),
    maxCharacters: limit(maxCharacters, DEFAULT_MAX_CHARACTERS),
  };
}

/** The runner did not answer, so nothing more is known. */
function unknownFailure(resolvedPath: string, message: string) {
  return {
    success: false as const,
    resolvedPath,
    error: { code: "UNKNOWN" as const, message },
  };
}

function describeChangeFailure(failure: RunnerFailure): string {
  if (!mayHaveChanged(failure)) return failure.message;
  return `The runner failed during the change: ${failure.message}. The change may or may not have been made. Read the file again.`;
}

/**
 * Files on Core's own host, or on the host of `runner`. The runner does the work. This remembers
 * which version of a file was read, because a runner can disappear.
 */
export class FileSystem {
  /** By real path, because several paths can lead to one file. */
  private readonly readHashes: Map<string, string>;
  private readonly denyPaths: readonly string[];
  private readonly runner: RunnerConnection;

  constructor(
    private root: string,
    opts?: {
      /** Absolute or ~ paths. */
      denyPaths?: readonly string[];
      runner?: RunnerConnection;
      /** The hashes of read files, for instances that share the files of one host. */
      readHashes?: Map<string, string>;
    },
  ) {
    this.readHashes = opts?.readHashes ?? new Map();
    this.runner = opts?.runner ?? localRunner;
    this.denyPaths = opts?.denyPaths ?? [];
  }

  /** The local runner can be older than a change of `$HOME`. */
  private async home(signal?: AbortSignal): Promise<ResultType<string, RunnerFailure>> {
    return this.runner === localRunner ? Result.ok(homedir()) : await this.runner.home(signal);
  }

  private resolvePath(inputPath: string, home: string, cwd = this.root): string {
    const expandedInput = expandTilde(inputPath, home);
    if (isAbsolute(expandedInput)) return resolve(expandedInput);
    return resolve(expandTilde(cwd, home), expandedInput);
  }

  private async resolveTarget(
    path: string,
    cwd: string | undefined,
    signal?: AbortSignal,
  ): Promise<ResultType<ResolvedTarget, RunnerFailure>> {
    return (await this.home(signal)).map((home) => ({
      home,
      path: this.resolvePath(path, home, cwd),
      denyPaths: this.denyPaths.map((denyPath) => resolve(expandTilde(denyPath, home))),
    }));
  }

  private remember(realPath: string | undefined, hash: string): void {
    if (realPath !== undefined) this.readHashes.set(realPath, hash);
  }

  async readFile(
    { path, ...opts }: ReadFileOptions & { path: string },
    cwd?: string,
  ): Promise<ReadFileResult> {
    const target = await this.resolveTarget(path, cwd, opts.signal);
    if (target.isErr()) return unknownFailure(path, target.error.message);
    const { path: resolvedPath, denyPaths } = target.value;
    const { maxBytes, format = "raw", dangerouslyAllow = false } = opts;
    const read = await this.runner.call(
      {
        op: "read_file",
        path: resolvedPath,
        denyPaths,
        dangerouslyAllow,
        ...textWindowRequest(opts),
        ...(maxBytes !== undefined && Number.isFinite(maxBytes)
          ? { maxBytes: wholeNumber(maxBytes, 1) }
          : {}),
        format,
      },
      fileReplySchema(readFileResultSchema),
      { effect: "read", signal: opts.signal },
    );
    if (read.isErr()) return unknownFailure(resolvedPath, read.error.message);
    const { result, realPath } = read.value.value;
    if (result.success) this.remember(realPath, result.fileHash);
    return result;
  }

  async readFileBytes(
    {
      path,
      dangerouslyAllow = false,
      maxBytes,
      prefixBytes,
      signal,
    }: {
      path: string;
      dangerouslyAllow?: boolean;
      maxBytes?: number;
      prefixBytes?: number;
      signal?: AbortSignal;
    },
    cwd?: string,
  ): Promise<ReadFileBytesResult> {
    const target = await this.resolveTarget(path, cwd, signal);
    if (target.isErr()) return unknownFailure(path, target.error.message);
    const { path: resolvedPath, denyPaths } = target.value;
    const read = await this.runner.call(
      {
        op: "read_file_bytes",
        path: resolvedPath,
        denyPaths,
        dangerouslyAllow,
        ...(maxBytes !== undefined && Number.isFinite(maxBytes)
          ? { maxBytes: wholeNumber(maxBytes, 0) }
          : {}),
        // The runner refuses 0 with the message for every unusable size.
        ...(prefixBytes === undefined
          ? {}
          : { prefixBytes: Number.isSafeInteger(prefixBytes) ? Math.max(0, prefixBytes) : 0 }),
      },
      fileReplySchema(readFileBytesResultSchema),
      { effect: "read", signal },
    );
    if (read.isErr()) return unknownFailure(resolvedPath, read.error.message);
    const { value, bytes } = read.value;
    const { result, realPath } = value;
    if (!result.success) return result;
    if (prefixBytes === undefined) this.remember(realPath, result.fileHash);
    return { ...result, bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
  }

  async writeFile(
    {
      path,
      content,
      overwrite = false,
      expectedHash,
      createParents = true,
    }: {
      path: string;
      content: string;
      overwrite?: boolean;
      expectedHash?: string;
      createParents?: boolean;
    },
    cwd?: string,
  ): Promise<WriteFileResult> {
    const target = await this.resolveTarget(path, cwd);
    if (target.isErr()) return unknownFailure(path, describeChangeFailure(target.error));
    const { path: resolvedPath, denyPaths } = target.value;
    const written = await this.runner.call(
      {
        op: "write_file",
        path: resolvedPath,
        denyPaths,
        content,
        overwrite,
        expectedHash,
        createParents,
      },
      fileReplySchema(writeFileResultSchema),
      { effect: "write" },
    );
    if (written.isErr()) return unknownFailure(resolvedPath, describeChangeFailure(written.error));
    const { result, realPath } = written.value.value;
    if (result.success) this.remember(realPath, result.fileHash);
    return result;
  }

  /** By default, edits are atomic: if any edit fails, the file is not written. */
  async editFile(options: EditFileOptions<FileEdit>, cwd?: string): Promise<EditFileResult> {
    return await this.change("edit_file", options, cwd, searchForEdit);
  }

  async hashlineEditFile(
    options: EditFileOptions<HashlineEdit>,
    cwd?: string,
  ): Promise<EditFileResult> {
    return await this.change("hashline_edit_file", options, cwd);
  }

  private async change<Edit extends object>(
    op: "edit_file" | "hashline_edit_file",
    options: EditFileOptions<Edit>,
    cwd: string | undefined,
    search?: (content: string, edit: Edit) => RegexSearch,
  ): Promise<EditFileResult> {
    const { path, expectedHash, dangerouslyAllow = false, signal } = options;
    const target = await this.resolveTarget(path, cwd, signal);
    if (target.isErr()) return unknownFailure(path, describeChangeFailure(target.error));
    const { path: resolvedPath, denyPaths } = target.value;
    const edits: (Edit & { search?: RegexSearch })[] = [...options.edits];
    // Set once, because a read during a search must not make matches of the earlier text valid for the
    // new one.
    let lastSeen: { readonly realPath: string; readonly hash: string } | undefined;
    while (true) {
      const edited = await this.runner.call(
        {
          op,
          path: resolvedPath,
          denyPaths,
          dangerouslyAllow,
          edits,
          expectedHash,
          lastSeen,
        },
        fileReplySchema(editFileStepSchema),
        { effect: "write", signal },
      );
      if (edited.isErr()) return unknownFailure(resolvedPath, describeChangeFailure(edited.error));
      const { value, bytes } = edited.value;
      const { result, realPath } = value;
      if ("success" in result) {
        if (result.success) {
          this.remember(realPath, result.newHash);
          return result;
        }
        if (result.error.code !== "NOT_READ" || lastSeen || realPath === undefined) return result;
        const hash = this.readHashes.get(realPath);
        if (hash === undefined) return result;
        lastSeen = { realPath, hash };
        continue;
      }
      const edit = edits[result.searchForEdit];
      if (!search || !edit || edit.search)
        return unknownFailure(resolvedPath, "The runner asked for an unknown search");
      const content = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      edits[result.searchForEdit] = { ...edit, search: search(content.toString("utf16le"), edit) };
    }
  }

  async glob({ patterns, ...opts }: GlobOpts & { patterns: string[] }): Promise<GlobResult> {
    const { baseDir = this.root, maxEntries = 100, mode = "default", signal } = opts;
    const failed = (error: RunnerFailure): GlobResult =>
      mode === "default"
        ? { mode, truncated: false, paths: [], error: error.message }
        : { mode, truncated: false, entries: [], error: error.message };
    const target = await this.resolveTarget(baseDir, undefined, signal);
    if (target.isErr()) return failed(target.error);
    const found = await this.runner.call(
      {
        op: "glob",
        ...target.value,
        dangerouslyAllow: opts.dangerouslyAllow ?? false,
        patterns,
        maxEntries: wholeNumber(maxEntries, 0),
        mode,
      },
      globResultSchema,
      { effect: "read", signal },
    );
    return found.match<GlobResult>({ ok: ({ value }) => value, err: failed });
  }

  async grep({ pattern, ...opts }: GrepOpts & { pattern: string }): Promise<GrepResult> {
    const { baseDir = this.root, maxResults = 100, mode = "default", signal } = opts;
    const target = await this.resolveTarget(baseDir, undefined, signal);
    if (target.isErr()) return grepFailure(mode, target.error.message);
    const { path: resolvedPath, denyPaths } = target.value;
    const reportedPath = opts.reportedFilePath ?? baseDir;
    const searched = await this.runner.call(
      {
        op: "grep",
        path: resolvedPath,
        denyPaths,
        dangerouslyAllow: opts.dangerouslyAllow ?? false,
        reportedPath,
        pattern,
        regex: opts.regex ?? false,
        maxResults: wholeNumber(maxResults, 1),
        fileExtensions: opts.fileExtensions ?? [],
        mode,
      },
      grepReplySchema,
      { effect: "read", signal },
    );
    if (searched.isErr()) return grepFailure(mode, searched.error.message);
    const { result, fileHashes } = searched.value.value;
    for (const [file, hash] of Object.entries(fileHashes)) this.remember(file, hash);
    return result;
  }
}

function grepFailure(mode: GrepMode, message: string): GrepResult {
  switch (mode) {
    case "default":
      return { mode, truncated: false, results: [], error: message };
    case "detailed":
      return { mode, truncated: false, results: [], error: message };
    case "hashline":
      return { mode, truncated: false, results: [], error: message };
  }
}
