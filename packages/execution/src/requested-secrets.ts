import { createLogger, errorCode, formatTaggedErrorForLog } from "@stanley2058/lilac-utils";
import {
  captureRuntimeError,
  projectCapturedRuntimeError,
} from "@stanley2058/lilac-utils/runtime-error-format";
import { preserveToolPanic } from "@stanley2058/lilac-utils/tool-result-adapters";
import { Result, TaggedError, type Result as ResultType } from "better-result";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { bashTraceForms } from "./bash-output-sanitizer";

const logger = createLogger({ module: "requested-secrets" });

export const REQUESTED_SECRET_IDLE_MS = 2 * 60 * 60 * 1000;
export const REQUESTED_SECRET_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Bash output keeps the value of a file with this suffix, such as a username. */
const VISIBLE_SUFFIX = ".visible";
const FILE_NAME_PATTERN = /^(\d{13})-[0-9a-f]{32}(?:\.visible)?$/u;

export type RequestedValue = {
  readonly name: string;
  readonly value: string;
  readonly secret: boolean;
};

export class RequestedSecretFileError extends TaggedError("RequestedSecretFileError")<{
  readonly cause: Error;
  readonly isMissing: boolean;
  readonly message: string;
}> {}

/** Outside `secret/`, because Bash safety blocks commands that read files there. */
export function requestedSecretsDir(dataDir: string): string {
  return path.resolve(dataDir, "requested-secrets");
}

async function captureFile<T>(
  operation: string,
  run: () => Promise<T>,
): Promise<ResultType<T, RequestedSecretFileError>> {
  const captured = await Result.tryPromise({ try: run, catch: captureRuntimeError });
  return captured.mapError((error) => {
    const cause = preserveToolPanic(
      projectCapturedRuntimeError(error, `Opaque requested secret ${operation} failure`),
    );
    return new RequestedSecretFileError({
      cause,
      isMissing: errorCode(cause) === "ENOENT",
      message: `Failed to ${operation} requested secret`,
    });
  });
}

/** A file another sweep already deleted is not a failure. */
async function fileOrNull<T>(operation: string, run: () => Promise<T>): Promise<T | null> {
  return (await captureFile(operation, run)).match<T | null>({
    ok: (value) => value,
    err: (error) => {
      if (!error.isMissing)
        logger.warn("requested secret file operation failed", formatTaggedErrorForLog(error));
      return null;
    },
  });
}

async function saveRequestedValue(
  dataDir: string,
  { value, secret }: RequestedValue,
): Promise<ResultType<string, RequestedSecretFileError>> {
  const directory = requestedSecretsDir(dataDir);
  const suffix = secret ? "" : VISIBLE_SUFFIX;
  const file = path.join(directory, `${Date.now()}-${randomBytes(16).toString("hex")}${suffix}`);
  const saved = await captureFile("save", async () => {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.writeFile(file, value, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return file;
  });
  // A write that ran out of space leaves part of the value behind.
  if (saved.isErr()) await deleteRequestedSecrets([file]);
  return saved;
}

/** Saves every value or none, and returns the file of each by name. */
export async function saveRequestedSecrets(
  dataDir: string,
  values: readonly RequestedValue[],
): Promise<ResultType<Record<string, string>, RequestedSecretFileError>> {
  const files: Record<string, string> = {};
  for (const requested of values) {
    const saved = await saveRequestedValue(dataDir, requested);
    if (saved.isErr()) {
      await deleteRequestedSecrets(Object.values(files));
      return Result.err(saved.error);
    }
    files[requested.name] = saved.value;
  }
  return Result.ok(files);
}

export async function deleteRequestedSecrets(files: readonly string[]): Promise<void> {
  for (const file of files) await fileOrNull("delete", () => fs.rm(file, { force: true }));
}

/** Deletes expired files and returns the paths of the rest. */
export async function sweepRequestedSecrets(
  dataDir: string,
  now = Date.now(),
): Promise<readonly string[]> {
  const directory = requestedSecretsDir(dataDir);
  const names = (await fileOrNull("list", () => fs.readdir(directory))) ?? [];
  const live: string[] = [];
  for (const name of names) {
    const createdAt = Number(FILE_NAME_PATTERN.exec(name)?.[1] ?? Number.NaN);
    if (Number.isNaN(createdAt)) continue;
    const file = path.join(directory, name);
    const stat = await fileOrNull("inspect", () => fs.stat(file));
    if (!stat) continue;
    if (
      now - stat.mtimeMs >= REQUESTED_SECRET_IDLE_MS ||
      now - createdAt >= REQUESTED_SECRET_MAX_AGE_MS
    ) {
      await deleteRequestedSecrets([file]);
      continue;
    }
    live.push(file);
  }
  return live;
}

/**
 * The live files that the command names, for a host that cannot read Core's disk. Run it after
 * `useRequestedSecrets`, which deletes expired files.
 */
export async function requestedSecretFiles(
  dataDir: string,
  command: string,
): Promise<readonly { readonly path: string; readonly content: string }[]> {
  const directory = requestedSecretsDir(dataDir);
  const names = (await fileOrNull("list", () => fs.readdir(directory))) ?? [];
  const files: { readonly path: string; readonly content: string }[] = [];
  for (const name of names) {
    const file = path.join(directory, name);
    if (!FILE_NAME_PATTERN.test(name) || !command.includes(file)) continue;
    const content = await fileOrNull("read", () => fs.readFile(file, "utf8"));
    if (content !== null) files.push({ path: file, content });
  }
  return files;
}

/**
 * Restarts the idle limit of each file the command names and returns every live secret, so Bash can
 * redact them. The modification time records use because redaction reads the files as well.
 */
export async function useRequestedSecrets(
  dataDir: string,
  command: string,
  now = Date.now(),
): Promise<readonly string[]> {
  const values: string[] = [];
  for (const file of await sweepRequestedSecrets(dataDir, now)) {
    if (command.includes(path.basename(file))) {
      const usedAt = new Date(now);
      await fileOrNull("mark", () => fs.utimes(file, usedAt, usedAt));
    }
    if (file.endsWith(VISIBLE_SUFFIX)) continue;
    const value = await fileOrNull("read", () => fs.readFile(file, "utf8"));
    if (value !== null) values.push(...bashTraceForms(value));
  }
  return values;
}
