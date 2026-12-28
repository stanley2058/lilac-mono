import {
  FileSystem,
  type EditFileResult,
  type FileEdit,
  type GrepResult,
  type HashlineEdit,
  type ReadFileBytesResult,
  type ReadFileResult,
  type ReadFileStart,
} from "@stanley2058/lilac-fs";

import { sshRunner } from "../ssh/ssh-runner";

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
      expectedHash?: string;
      mode?: "legacy";
    }
  | {
      path: string;
      edits: readonly HashlineEdit[];
      mode: "hashline";
      expectedHash?: string;
    };

type RemoteTarget = {
  readonly host: string;
  readonly cwd: string;
  readonly denyPaths: readonly string[];
  /** Give the same map to every call that can edit what an earlier one read on this host. */
  readonly readHashes?: Map<string, string>;
  readonly signal?: AbortSignal;
};

const TIMEOUT_MS = 2 * 60 * 1000;

/** `explain` puts the message in a result that failed, because the runner only knows that it was told to stop. */
async function onRemote<T>(
  { host, cwd, denyPaths, readHashes, signal }: RemoteTarget,
  run: (fileSystem: FileSystem, signal: AbortSignal) => Promise<T>,
  explain: (result: T, message: string) => T,
): Promise<T> {
  const fileSystem = new FileSystem(cwd, { denyPaths, readHashes, runner: sshRunner(host) });
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const result = await run(fileSystem, signal ? AbortSignal.any([signal, timeout]) : timeout);
  if (!timeout.aborted || signal?.aborted) return result;
  return explain(result, `The file operation on ${host} timed out after ${TIMEOUT_MS / 1000}s`);
}

export async function remoteReadTextFile(
  params: RemoteTarget & { readonly input: RemoteReadTextInput },
): Promise<ReadFileResult> {
  return await onRemote<ReadFileResult>(
    params,
    (fileSystem, signal) => fileSystem.readFile({ ...params.input, signal }),
    (result, message) =>
      result.success ? result : { ...result, error: { ...result.error, message } },
  );
}

export async function remoteReadFileBytes(
  params: RemoteTarget & {
    readonly filePath: string;
    readonly maxBytes: number;
    readonly prefixBytes?: number;
  },
): Promise<ReadFileBytesResult> {
  const { filePath: path, maxBytes, prefixBytes } = params;
  return await onRemote<ReadFileBytesResult>(
    params,
    (fileSystem, signal) => fileSystem.readFileBytes({ path, maxBytes, prefixBytes, signal }),
    (result, message) =>
      result.success ? result : { ...result, error: { ...result.error, message } },
  );
}

export async function remoteGrep(
  params: RemoteTarget & {
    readonly input: {
      pattern: string;
      regex?: boolean;
      maxResults?: number;
      fileExtensions?: string[];
      mode?: "default" | "detailed" | "hashline";
    };
  },
): Promise<GrepResult> {
  return await onRemote<GrepResult>(
    params,
    (fileSystem, signal) => fileSystem.grep({ ...params.input, signal }),
    (result, message) => (result.error === undefined ? result : { ...result, error: message }),
  );
}

export async function remoteEditFile(
  params: RemoteTarget & { readonly input: RemoteEditInput },
): Promise<EditFileResult> {
  const { input } = params;
  return await onRemote<EditFileResult>(
    params,
    (fileSystem, signal) =>
      input.mode === "hashline"
        ? fileSystem.hashlineEditFile({ ...input, signal })
        : fileSystem.editFile({ ...input, signal }),
    (result, message) =>
      result.success ? result : { ...result, error: { ...result.error, message } },
  );
}

export function toRemoteDebugPath(host: string, resolvedPath: string): string {
  if (resolvedPath.startsWith("ssh://")) return resolvedPath;
  const p = resolvedPath.startsWith("/") ? resolvedPath : `/${resolvedPath}`;
  return `ssh://${host}${p}`;
}
