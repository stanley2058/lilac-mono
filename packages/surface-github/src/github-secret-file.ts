import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { Panic, Result, type Result as ResultType } from "better-result";
import fs from "node:fs/promises";
import path from "node:path";

export async function captureSecretFs<T, E>(
  run: () => Promise<T>,
  mapError: <Cause>(cause: Cause) => E,
): Promise<ResultType<T, E>> {
  const captured = await Result.tryPromise({
    try: run,
    catch: captureError,
  });
  if (captured.isErr()) {
    const cause = captured.error.cause;
    if (Panic.is(cause)) throw cause;
    return Result.err(mapError(cause));
  }
  return Result.ok(captured.value);
}

export async function ensureSecretDir(dataDir: string): Promise<void> {
  await fs.mkdir(path.join(dataDir, "secret"), { recursive: true, mode: 0o700 });
}

export async function writePrivateFile(filePath: string, text: string): Promise<void> {
  await fs.writeFile(filePath, text, { encoding: "utf8", mode: 0o600 });
  // `mode` applies only to a new file.
  await fs.chmod(filePath, 0o600);
}
