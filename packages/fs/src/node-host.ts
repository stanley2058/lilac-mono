import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";

import { Result, type Result as ResultType } from "better-result";

import {
  captureFilesystemOperation,
  captureFilesystemOperationSync,
  FileSystemOperationFailed,
} from "./filesystem-operation";
import type { FileSystemHost, HostStats } from "./filesystem-host";
import { collectLocalGlobMatches, fileTypeFromStats } from "./glob-walk";
import { withRegularFile } from "./regular-file";
import { fuzzyFileSearch, fzfFileSearch, nodeRgBackend } from "./search-backend";
import { scanLocalTextFile } from "./text-scan";

/** The limit of Linux. `realpath` does not see a cycle that passes through a missing directory. */
const MAX_FOLLOWED_SYMLINKS = 40;

function missingPathAsNull<T>(
  result: ResultType<T, FileSystemOperationFailed>,
): ResultType<T | null, FileSystemOperationFailed> {
  if (result.isErr()) {
    const { code } = result.error;
    return code === "ENOENT" || code === "ENOTDIR" ? Result.ok(null) : Result.err(result.error);
  }
  return Result.ok(result.value);
}

export async function canonicalizeLocalPathAsFarAsExists(
  inputPath: string,
): Promise<ResultType<string, FileSystemOperationFailed>> {
  let current = resolve(inputPath);
  const missingSegments: string[] = [];
  let followedSymlinks = 0;

  while (true) {
    const canonical = missingPathAsNull(
      await captureFilesystemOperation("canonicalize path", () => fs.realpath(current)),
    );
    if (canonical.isErr()) return Result.err(canonical.error);
    if (canonical.value !== null) {
      return Result.ok(resolve(canonical.value, ...missingSegments));
    }

    const stats = missingPathAsNull(
      await captureFilesystemOperation("inspect canonical path segment", () => fs.lstat(current)),
    );
    if (stats.isErr()) return Result.err(stats.error);
    if (stats.value?.isSymbolicLink()) {
      followedSymlinks += 1;
      if (followedSymlinks > MAX_FOLLOWED_SYMLINKS) {
        return Result.err(
          new FileSystemOperationFailed({
            operation: "canonicalize path",
            code: "ELOOP",
            message: `ELOOP: too many symbolic links encountered, realpath '${inputPath}'`,
          }),
        );
      }
      const target = await captureFilesystemOperation("read canonical path symlink", () =>
        fs.readlink(current),
      );
      if (target.isErr()) return Result.err(target.error);
      current = isAbsolute(target.value)
        ? resolve(target.value)
        : resolve(dirname(current), target.value);
      continue;
    }

    const parent = dirname(current);
    if (parent === current) return Result.ok(resolve(current, ...missingSegments));
    missingSegments.unshift(basename(current));
    current = parent;
  }
}

const OVERWRITE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC;

function sha256(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

async function readUtf8File(
  operation: string,
  path: string,
): Promise<ResultType<string, FileSystemOperationFailed>> {
  const bytes = await withRegularFile(operation, path, constants.O_RDONLY, (handle) =>
    handle.readFile(),
  );
  return bytes.andThen((value) =>
    isUtf8(value)
      ? Result.ok(value.toString("utf8"))
      : Result.err(
          new FileSystemOperationFailed({
            operation,
            code: "EILSEQ",
            message: `EILSEQ: not valid UTF-8 text, read '${path}'. Use bash to edit this file.`,
          }),
        ),
  );
}

export const nodeFileSystemHost: FileSystemHost = {
  get homeDir() {
    return homedir();
  },

  canonicalizeDenyPath(resolvedPath) {
    const canonical = captureFilesystemOperationSync("canonicalize deny path", () =>
      realpathSync(resolvedPath),
    );
    return canonical.match({
      ok: (canonicalPath) =>
        canonicalPath === resolvedPath ? [resolvedPath] : [resolvedPath, canonicalPath],
      err: () => [resolvedPath],
    });
  },

  realpath(path) {
    return captureFilesystemOperation("resolve path", () => fs.realpath(path));
  },

  canonicalizeAsFarAsExists(path) {
    return canonicalizeLocalPathAsFarAsExists(path);
  },

  async stat(path) {
    const stats = await captureFilesystemOperation("stat path", () => fs.stat(path));
    return stats.map((value): HostStats => ({ type: fileTypeFromStats(value), size: value.size }));
  },

  scanText(canonicalPath, request) {
    return scanLocalTextFile(canonicalPath, request);
  },

  readBytePrefix(canonicalPath, limit) {
    return withRegularFile(
      "read byte prefix",
      canonicalPath,
      constants.O_RDONLY,
      async (handle) => {
        const stats = await handle.stat();
        const buffer = Buffer.alloc(Math.min(limit, stats.size));
        let size = 0;
        while (size < buffer.length) {
          const read = await handle.read(buffer, size, buffer.length - size, size);
          if (read.bytesRead === 0) break;
          size += read.bytesRead;
        }
        return { bytes: buffer.subarray(0, size), totalBytes: stats.size };
      },
    );
  },

  readBytes(canonicalPath) {
    return withRegularFile("read byte file", canonicalPath, constants.O_RDONLY, (handle) =>
      handle.readFile(),
    );
  },

  readText(path) {
    return readUtf8File("read text file", path);
  },

  async hashTextFiles(paths) {
    const hashes = new Map<string, string>();
    for (const path of paths) {
      if (hashes.has(path)) continue;
      const read = await readUtf8File("read hashline grep result", path);
      if (read.isErr()) return Result.err(read.error);
      hashes.set(path, sha256(read.value));
    }
    return Result.ok(hashes);
  },

  async writeText(path, content, options) {
    if (options.createParents) {
      const created = await captureFilesystemOperation("create parent directories", () =>
        fs.mkdir(dirname(path), { recursive: true }),
      );
      if (created.isErr()) return Result.err(created.error);
    }
    return withRegularFile("write file", path, OVERWRITE_FLAGS, (handle) =>
      handle.writeFile(content),
    );
  },

  unlink(path) {
    return captureFilesystemOperation("delete file", () => fs.unlink(path));
  },

  search: nodeRgBackend,

  globWalk(params) {
    return collectLocalGlobMatches(params);
  },

  fffSearch(params) {
    return fuzzyFileSearch(params);
  },

  fzfSearch(params) {
    return fzfFileSearch(params);
  },
};
