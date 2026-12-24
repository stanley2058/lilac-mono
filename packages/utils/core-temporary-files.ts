import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createLogger } from "./logging";
import { env } from "./env";
import { errorCode } from "./runtime-utils";
import { Result, type Result as ResultType } from "better-result";

import { preserveToolPanic } from "./tool-result-adapters";
import { captureError } from "./error-capture";

const logger = createLogger({ module: "temporary-files" });

const PRIVATE_DIRECTORY_MODE = 0o700;
const MCP_FILE_RETENTION_MS = 24 * 60 * 60 * 1000;
const MCP_REQUEST_DIRECTORY = /^req-([0-9a-f]+)(?:-\d+)?$/u;

async function attempt<T>(operation: () => Promise<T>): Promise<ResultType<T, Error>> {
  const attempted = await Result.tryPromise({ try: operation, catch: captureError });
  return attempted.mapError(({ cause }) => preserveToolPanic(cause));
}

/**
 * Creates the directory if it is absent. The system's temporary directory is open to all users, so an
 * existing one counts only if it is a directory of this user and no link.
 */
export async function claimPrivateDirectory(directory: string): Promise<ResultType<string, Error>> {
  const attempted = await attempt(() => fs.mkdir(directory, { mode: PRIVATE_DIRECTORY_MODE }));
  const created = attempted.tryRecover((error) =>
    errorCode(error) === "EEXIST" ? Result.ok() : Result.err(error),
  );
  if (created.isErr()) return Result.err(created.error);
  const claimed = await isOwnDirectory(directory);
  if (claimed.isErr()) return Result.err(claimed.error);
  if (!claimed.value) return Result.err(new Error(`${directory} is not a directory of this user`));
  const restricted = await attempt(() => fs.chmod(directory, PRIVATE_DIRECTORY_MODE));
  return restricted.map(() => directory);
}

async function isOwnDirectory(directory: string): Promise<ResultType<boolean, Error>> {
  const inspected = await attempt(() => fs.lstat(directory));
  return inspected.map(
    (stat) => stat.isDirectory() && stat.uid === (process.getuid?.() ?? stat.uid),
  );
}

/** Two Cores on one host have separate data directories, so neither removes files of the other. */
function coreRoot(dataDir: string): string {
  const owner = createHash("sha256").update(path.resolve(dataDir)).digest("hex").slice(0, 8);
  return path.join(tmpdir(), `lilac-${owner}`);
}

async function claimCoreDirectory(
  dataDir: string,
  name: "mcp" | "tools",
): Promise<ResultType<string, Error>> {
  const root = await claimPrivateDirectory(coreRoot(dataDir));
  if (root.isErr()) return root;
  return claimPrivateDirectory(path.join(root.value, name));
}

/** For files whose paths the agent gets. `sweepMcpFiles` removes them. */
export function claimMcpFilesDirectory(
  dataDir: string = env.dataDir,
): Promise<ResultType<string, Error>> {
  return claimCoreDirectory(dataDir, "mcp");
}

/** For files that one tool call writes and removes. The next start removes what a crash left. */
export async function toolTemporaryDirectory(dataDir: string = env.dataDir): Promise<string> {
  const claimed = await claimCoreDirectory(dataDir, "tools");
  return claimed.match({
    ok: (directory) => directory,
    err: (error) => {
      logger.warn("temporary directory unavailable", { error: error.message });
      return tmpdir();
    },
  });
}

export async function removeToolTemporaryFiles(dataDir: string = env.dataDir): Promise<void> {
  const root = coreRoot(dataDir);
  const owned = await isOwnDirectory(root);
  if (!owned.unwrapOr(false)) return;
  const removed = await attempt(() =>
    fs.rm(path.join(root, "tools"), { recursive: true, force: true }),
  );
  if (removed.isErr())
    logger.warn("temporary files could not be removed", { error: removed.error.message });
  // Each directory goes only when it is empty, so files of MCP tools stay.
  await attempt(() => fs.rmdir(path.join(root, "mcp")));
  await attempt(() => fs.rmdir(root));
}

export function mcpRequestDigest(requestId: string): string {
  return createHash("sha256").update(`request:${requestId}`).digest("hex");
}

async function readLastUse(directory: string): Promise<number> {
  let lastUse = (await fs.lstat(directory)).mtimeMs;
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      lastUse = Math.max(lastUse, await readLastUse(target));
      continue;
    }
    if (!entry.isFile()) continue;
    const stat = await fs.lstat(target);
    lastUse = Math.max(lastUse, stat.atimeMs, stat.mtimeMs);
    // Linux notes only the first read after a change, unless a day has passed. This counts as one.
    if (stat.atimeMs > stat.ctimeMs) await fs.utimes(target, stat.atime, stat.mtime);
  }
  return lastUse;
}

/**
 * Removes the files of each request that has ended, one day after their last use. The end of the
 * request counts as a use, because the next message can still name them.
 */
export async function sweepMcpFiles(input: {
  readonly runningRequestIds: readonly string[];
  readonly dataDir?: string;
  readonly now?: number;
}): Promise<void> {
  const { runningRequestIds, dataDir = env.dataDir, now = Date.now() } = input;
  const directory = path.join(coreRoot(dataDir), "mcp");
  for (const parent of [coreRoot(dataDir), directory]) {
    const owned = await isOwnDirectory(parent);
    if (!owned.unwrapOr(false)) return;
  }
  const running = runningRequestIds.map(mcpRequestDigest);
  const listed = await attempt(() => fs.readdir(directory, { withFileTypes: true }));
  for (const entry of listed.unwrapOr([])) {
    const digest = MCP_REQUEST_DIRECTORY.exec(entry.name)?.[1];
    if (!digest || !entry.isDirectory()) continue;
    const target = path.join(directory, entry.name);
    const swept = await attempt(async () => {
      if (running.some((candidate) => candidate.startsWith(digest))) {
        return fs.utimes(target, now / 1000, now / 1000);
      }
      if (now - (await readLastUse(target)) < MCP_FILE_RETENTION_MS) return;
      await fs.rm(target, { recursive: true, force: true });
    });
    if (swept.isErr())
      logger.warn("files of an MCP tool could not be swept", { error: swept.error.message });
  }
}
