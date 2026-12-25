import {
  FileSystem,
  type EditFileResult,
  type FileEdit,
  type FuzzySearchResult,
  type GlobResult,
  type GrepResult,
  type HashlineEdit,
  type ReadFileBytesResult,
  type ReadFileResult,
  type ReadFileStart,
} from "@stanley2058/lilac-fs";
import { Result, type Result as ResultType } from "better-result";

import {
  createRemoteFileSystemHost,
  type RemoteHostUnavailableError,
} from "../ssh/remote-filesystem-host";

export type RemoteReadTextInput = {
  path: string;
  start?: ReadFileStart;
  maxLines?: number;
  maxCharacters?: number;
  maxBytes?: number;
  format?: "raw" | "numbered" | "hashline";
};

export type RemoteEditInput =
  | {
      path: string;
      edits: FileEdit[];
      expectedHash: string;
      mode?: "legacy";
    }
  | {
      path: string;
      edits: readonly HashlineEdit[];
      mode: "hashline";
      expectedHash: string;
    };

const TIMEOUT_MS = 2 * 60 * 1000;

async function withRemoteFileSystem<T>(
  params: {
    host: string;
    cwd: string;
    denyPaths: readonly string[];
    signal?: AbortSignal;
  },
  run: (fileSystem: FileSystem) => Promise<T>,
  search?: { readonly fsBackend: "fff"; readonly fuzzySearchFallback: "fzf" },
): Promise<ResultType<T, RemoteHostUnavailableError>> {
  const created = await createRemoteFileSystemHost({
    host: params.host,
    denyPaths: params.denyPaths,
    timeoutMs: TIMEOUT_MS,
    signal: params.signal,
  });
  return await created.match<Promise<ResultType<T, RemoteHostUnavailableError>>>({
    err: async (error) => Result.err(error),
    ok: async (host) =>
      Result.ok(
        await run(new FileSystem(params.cwd, { ...search, denyPaths: params.denyPaths, host })),
      ),
  });
}

/** Drops per-edit diagnostics, which the remote edit contract never carried. */
function normalizeEditOutput(result: EditFileResult): EditFileResult {
  if (result.success) return result;
  const { errors: _errors, ...rest } = result;
  return rest;
}

export async function remoteReadTextFile(params: {
  host: string;
  cwd: string;
  input: RemoteReadTextInput;
  denyPaths: readonly string[];
  signal?: AbortSignal;
}): Promise<ResultType<ReadFileResult, RemoteHostUnavailableError>> {
  return await withRemoteFileSystem(params, (fileSystem) =>
    fileSystem.readFile({
      path: params.input.path,
      start: params.input.start,
      maxLines: params.input.maxLines,
      maxCharacters: params.input.maxCharacters,
      maxBytes: params.input.maxBytes,
      format: params.input.format ?? "raw",
    }),
  );
}

export async function remoteReadFileBytes(params: {
  host: string;
  cwd: string;
  filePath: string;
  denyPaths: readonly string[];
  maxBytes: number;
  prefixBytes?: number;
  signal?: AbortSignal;
}): Promise<ResultType<ReadFileBytesResult, RemoteHostUnavailableError>> {
  return await withRemoteFileSystem(params, (fileSystem) =>
    fileSystem.readFileBytes({
      path: params.filePath,
      maxBytes: params.maxBytes,
      prefixBytes: params.prefixBytes,
    }),
  );
}

export async function remoteGlob(params: {
  host: string;
  cwd: string;
  patterns: readonly string[];
  maxEntries?: number;
  mode?: "default" | "detailed";
  denyPaths: readonly string[];
  signal?: AbortSignal;
}): Promise<ResultType<GlobResult, RemoteHostUnavailableError>> {
  return await withRemoteFileSystem(params, (fileSystem) =>
    fileSystem.glob({
      patterns: [...params.patterns],
      maxEntries: params.maxEntries,
      mode: params.mode ?? "default",
    }),
  );
}

export async function remoteGrep(params: {
  host: string;
  cwd: string;
  input: {
    pattern: string;
    regex?: boolean;
    maxResults?: number;
    fileExtensions?: readonly string[];
    mode?: "default" | "detailed" | "hashline";
  };
  denyPaths: readonly string[];
  signal?: AbortSignal;
}): Promise<ResultType<GrepResult, RemoteHostUnavailableError>> {
  return await withRemoteFileSystem(params, (fileSystem) =>
    fileSystem.grep({
      pattern: params.input.pattern,
      baseDir: params.cwd,
      reportedFilePath: params.cwd,
      regex: params.input.regex,
      maxResults: params.input.maxResults,
      fileExtensions: params.input.fileExtensions?.map((extension) => extension.replace(/^\./, "")),
      mode: params.input.mode ?? "default",
    }),
  );
}

export async function remoteFuzzySearch(params: {
  host: string;
  cwd: string;
  input: {
    query: string;
    maxResults?: number;
  };
  denyPaths: readonly string[];
  signal?: AbortSignal;
}): Promise<ResultType<FuzzySearchResult, RemoteHostUnavailableError>> {
  // Remote hosts have no fff index, so fuzzy search walks and ranks with fzf.
  return await withRemoteFileSystem(
    params,
    (fileSystem) =>
      fileSystem.fuzzySearchFiles({
        query: params.input.query,
        maxResults: params.input.maxResults,
      }),
    { fsBackend: "fff", fuzzySearchFallback: "fzf" },
  );
}

export async function remoteEditFile(params: {
  host: string;
  cwd: string;
  input: RemoteEditInput;
  denyPaths: readonly string[];
  signal?: AbortSignal;
}): Promise<ResultType<EditFileResult, RemoteHostUnavailableError>> {
  const { input } = params;
  return await withRemoteFileSystem(params, async (fileSystem) =>
    normalizeEditOutput(
      input.mode === "hashline"
        ? await fileSystem.hashlineEditFile(input)
        : await fileSystem.editFile(input),
    ),
  );
}

export function toRemoteDebugPath(host: string, resolvedPath: string): string {
  if (resolvedPath.startsWith("ssh://")) return resolvedPath;
  const p = resolvedPath.startsWith("/") ? resolvedPath : `/${resolvedPath}`;
  return `ssh://${host}${p}`;
}
