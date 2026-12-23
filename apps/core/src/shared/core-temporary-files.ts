import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createLogger, env, errorCode } from "@stanley2058/lilac-utils";
import { Result, type Result as ResultType } from "better-result";

import { preserveToolPanic } from "../tools/tool-result-adapters";
import { captureError } from "./error-capture";

const logger = createLogger({ module: "temporary-files" });

const PRIVATE_DIRECTORY_MODE = 0o700;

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

/** For files that one tool call writes and removes. The next start removes what a crash left. */
export async function toolTemporaryDirectory(dataDir: string = env.dataDir): Promise<string> {
  const root = await claimPrivateDirectory(coreRoot(dataDir));
  const claimed = await root.andThenAsync((directory) =>
    claimPrivateDirectory(path.join(directory, "tools")),
  );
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
  await attempt(() => fs.rmdir(root));
}
