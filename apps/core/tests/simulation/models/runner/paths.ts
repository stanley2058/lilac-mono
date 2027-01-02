import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** How the runner reports what the operating system refuses. */
export class RunnerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const DESCRIPTIONS: Readonly<Record<string, string>> = {
  ENOENT: "no such file or directory",
  ENOTDIR: "not a directory",
  EISDIR: "illegal operation on a directory",
  EACCES: "permission denied",
};

export function aborted(): RunnerError {
  return new RunnerError("ABORT_ERR", "The operation was aborted");
}

/** Does `work` and reports a failure of it as Rust's side does, which names the path that it was given. */
export function refusable<T>(syscall: string, file: string | undefined, work: () => T): T {
  try {
    return work();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
    const described = DESCRIPTIONS[code];
    if (!described) throw error;
    const subject = file === undefined ? "" : ` '${file}'`;
    throw new RunnerError(code, `${code}: ${described}, ${syscall}${subject}`);
  }
}

export type Target = {
  readonly path: string;
  readonly denyPaths: readonly string[];
  readonly dangerouslyAllow?: boolean;
};

export function isInside(directory: string, file: string): boolean {
  return file === directory || file.startsWith(`${directory}/`);
}

export function isDenied(denyPaths: readonly string[], file: string): boolean {
  return denyPaths.some((denied) => isInside(path.resolve(denied), path.resolve(file)));
}

/** The real path of a file that exists and that the caller may use. */
export function resolveExisting(target: Target, operation: string): string {
  const check = (file: string): void => {
    if (target.dangerouslyAllow || !isDenied(target.denyPaths, file)) return;
    throw new RunnerError("EACCES", `Access denied: '${file}' is blocked for ${operation}`);
  };
  check(target.path);
  const real = refusable("realpath", target.path, () => fs.realpathSync(target.path));
  check(real);
  return real;
}

export function readBytes(file: string): Buffer {
  const descriptor = refusable("open", file, () => fs.openSync(file, "r"));
  try {
    return refusable("read", undefined, () => fs.readFileSync(descriptor));
  } finally {
    fs.closeSync(descriptor);
  }
}

export function readText(file: string): string {
  return readBytes(file).toString("utf8");
}

export function writeText(file: string, text: string, createParents = false): void {
  const parent = path.dirname(file);
  if (createParents) refusable("mkdir", parent, () => fs.mkdirSync(parent, { recursive: true }));
  refusable("open", file, () => fs.writeFileSync(file, text));
}

export function hashOf(text: string | Uint8Array): string {
  return createHash("sha256").update(text).digest("hex");
}

export type Failure = {
  readonly success: false;
  readonly resolvedPath: string;
  readonly currentHash?: string;
  readonly error: { readonly code: string; readonly message: string };
};

export function failure(
  file: string,
  code: string,
  message: string,
  currentHash?: string,
): Failure {
  return {
    success: false,
    resolvedPath: file,
    ...(currentHash === undefined ? {} : { currentHash }),
    error: { code, message },
  };
}

export function failureOf(file: string, error: unknown): Failure {
  if (!(error instanceof RunnerError)) throw error;
  if (error.code === "ENOENT") return failure(file, "NOT_FOUND", error.message);
  if (error.code === "EACCES") return failure(file, "PERMISSION", error.message);
  return failure(file, "UNKNOWN", error.message);
}
