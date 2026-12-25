import fs from "node:fs/promises";
import path from "node:path";

import { Result, TaggedError, type Result as ResultType } from "better-result";

import { preserveToolPanic } from "./tool-result-adapters";
import { captureError } from "./error-capture";

export type AtomicFileWriteStep = "create" | "write" | "close" | "replace" | "remove";

export class AtomicFileWriteFailed extends TaggedError("AtomicFileWriteFailed")<{
  /** The first step that failed. Syncing the directory is part of "replace". */
  readonly step: AtomicFileWriteStep;
  /** Absent when only cleanup failed. The target may then already hold the new contents. */
  readonly writeError?: Error;
  readonly cleanupErrors: readonly Error[];
  readonly message: string;
}> {}

export type AtomicFileWriteOptions = {
  readonly mode: number;
  /** Set `mode` exactly. Without this the umask can clear some of its bits. */
  readonly ignoreUmask?: boolean;
  /** Create the parent directory if it is missing and limit it to its owner. */
  readonly privateDirectory?: boolean;
  /** Flush the parent directory so that the rename survives a crash. */
  readonly syncDirectory?: boolean;
};

type StepFailure = { readonly step: AtomicFileWriteStep; readonly error: Error };

function attempt<T>(
  step: AtomicFileWriteStep,
  effect: () => Promise<T>,
): Promise<ResultType<T, StepFailure>> {
  return Result.tryPromise({
    try: effect,
    catch: (cause) => ({ step, error: captureError(cause).cause }),
  });
}

/** Replaces `filePath` itself when it is a symlink. The link target is left alone. */
export async function writeFileAtomic(
  filePath: string,
  contents: string,
  options: AtomicFileWriteOptions,
): Promise<ResultType<void, AtomicFileWriteFailed>> {
  const directory = path.dirname(filePath);
  const temporaryPath = path.join(
    directory,
    `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`,
  );
  const cleanupFailures: StepFailure[] = [];
  const cleanUp = async (step: AtomicFileWriteStep, effect: () => Promise<void>): Promise<void> => {
    (await attempt(step, effect)).tapError((failure) => cleanupFailures.push(failure));
  };
  const finish = (writeFailure?: StepFailure): ResultType<void, AtomicFileWriteFailed> => {
    const failures = [...(writeFailure ? [writeFailure] : []), ...cleanupFailures];
    for (const failure of failures) preserveToolPanic(failure.error);
    const [first] = failures;
    if (!first) return Result.ok(undefined);
    return Result.err(
      new AtomicFileWriteFailed({
        step: first.step,
        writeError: writeFailure?.error,
        cleanupErrors: cleanupFailures.map(({ error }) => error),
        message: failures.map(({ error }) => error.message).join("; cleanup also failed: "),
      }),
    );
  };

  const opened = await attempt("create", async () => {
    if (options.privateDirectory) {
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      await fs.chmod(directory, 0o700);
    }
    return await fs.open(temporaryPath, "wx", options.mode);
  });
  if (opened.isErr()) return finish(opened.error);
  const file = opened.value;

  const written = await Result.gen(async function* () {
    const flushed = await attempt("write", async () => {
      await file.writeFile(contents, "utf8");
      if (options.ignoreUmask) await file.chmod(options.mode);
      await file.sync();
    });
    await cleanUp("close", () => file.close());
    yield* flushed;
    if (cleanupFailures.length > 0) return Result.ok(undefined);

    const directoryHandle = options.syncDirectory
      ? yield* Result.await(attempt("replace", () => fs.open(directory, "r")))
      : undefined;
    const replaced = await attempt("replace", async () => {
      await fs.rename(temporaryPath, filePath);
      await directoryHandle?.sync();
    });
    if (directoryHandle) await cleanUp("close", () => directoryHandle.close());
    return replaced;
  });
  await cleanUp("remove", () => fs.rm(temporaryPath, { force: true }));

  return finish(written.match({ ok: () => undefined, err: (failure) => failure }));
}
