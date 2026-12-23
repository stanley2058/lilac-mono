import { constants } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";

import { Result, type Result as ResultType } from "better-result";

import { captureFilesystemOperation, FileSystemOperationFailed } from "./filesystem-operation";

/**
 * Refuses pipes, sockets, and devices, which can wait for their other end or never end.
 * A directory passes, so that the operation reports its own error for it.
 */
export async function withRegularFile<T>(
  operation: string,
  path: string,
  flags: number,
  use: (handle: FileHandle) => Promise<T>,
): Promise<ResultType<T, FileSystemOperationFailed>> {
  const stats = await captureFilesystemOperation("stat path", () => fs.stat(path));
  const isSpecialFile = stats.match({
    ok: (value) => !value.isFile() && !value.isDirectory(),
    err: () => false,
  });
  if (isSpecialFile) {
    return Result.err(
      new FileSystemOperationFailed({
        operation,
        code: "EFTYPE",
        message: `EFTYPE: not a regular file, open '${path}'`,
      }),
    );
  }
  return captureFilesystemOperation(operation, async () => {
    // A pipe that took the file's place after the check must not block the open.
    await using handle = await fs.open(path, flags | constants.O_NONBLOCK);
    return await use(handle);
  });
}
