import path from "node:path";

import { expandTilde } from "@stanley2058/lilac-fs";
import {
  localRunner,
  mayHaveChanged,
  type RunnerConnection,
  type RunnerFailure,
} from "@stanley2058/lilac-remote-runner";
import { Result, TaggedError, type Result as ResultType } from "better-result";
import { z } from "zod";

export type PatchHunk =
  | { type: "add"; path: string }
  | { type: "delete"; path: string }
  | { type: "update"; path: string; movePath?: string };

export class ApplyPatchOperationError extends TaggedError("ApplyPatchOperationError")<{
  readonly operation: string;
  readonly cause: unknown;
  readonly message: string;
}> {}

export class ApplyPatchCancelled extends TaggedError("ApplyPatchCancelled")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

export class ApplyPatchContentMismatch extends TaggedError("ApplyPatchContentMismatch")<{
  readonly message: string;
}> {}

export class ApplyPatchAccessDenied extends TaggedError("ApplyPatchAccessDenied")<{
  readonly message: string;
}> {}

export class ApplyPatchDirectoryDeleteDenied extends TaggedError(
  "ApplyPatchDirectoryDeleteDenied",
)<{
  readonly message: string;
}> {}

export class ApplyPatchSpecialFileDeleteDenied extends TaggedError(
  "ApplyPatchSpecialFileDeleteDenied",
)<{
  readonly message: string;
}> {}

export type ApplyPatchError =
  | ApplyPatchOperationError
  | ApplyPatchCancelled
  | ApplyPatchContentMismatch
  | ApplyPatchAccessDenied
  | ApplyPatchDirectoryDeleteDenied
  | ApplyPatchSpecialFileDeleteDenied;

const parseReplySchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("parsed"),
    hunks: z.array(
      z.discriminatedUnion("type", [
        z.object({ type: z.literal("add"), path: z.string() }),
        z.object({ type: z.literal("delete"), path: z.string() }),
        z.object({
          type: z.literal("update"),
          path: z.string(),
          movePath: z.string().optional(),
        }),
      ]),
    ),
  }),
  z.object({ status: z.literal("rejected"), message: z.string() }),
]);

const applyFailureSchema = z.object({
  status: z.literal("failed"),
  kind: z.enum([
    "rejected",
    "operation",
    "cancelled",
    "content_mismatch",
    "access_denied",
    "directory_delete_denied",
    "special_file_delete_denied",
  ]),
  operation: z.string().optional(),
  message: z.string(),
});
type ApplyFailure = z.infer<typeof applyFailureSchema>;

const applyReplySchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("applied"), output: z.string() }),
  applyFailureSchema,
]);

const PARSING = "parsing the patch";
const APPLYING = "applying the patch";

/** The files that a patch names, in order. */
export async function parsePatch(
  patchText: string,
): Promise<ResultType<PatchHunk[], ApplyPatchOperationError>> {
  const reply = await localRunner.call({ op: "parse_patch", patchText }, parseReplySchema, {
    effect: "read",
  });
  return reply
    .mapError((failure) => operationError(PARSING, failure))
    .andThen(({ value }) =>
      value.status === "parsed" ? Result.ok(value.hunks) : Result.err(rejected(value.message)),
    );
}

/** Changes files on the host of `runner`. Checks every hunk before it changes the first file. */
export async function applyPatch(params: {
  readonly baseDir: string;
  readonly patchText: string;
  /** Absolute or ~ paths. */
  readonly denyPaths?: readonly string[];
  readonly runner?: RunnerConnection;
  readonly signal?: AbortSignal;
}): Promise<ResultType<string, ApplyPatchError>> {
  const { runner = localRunner, signal } = params;
  // The local runner can be older than a change of `$HOME`.
  const home = runner === localRunner ? Result.ok(undefined) : await runner.home(signal);
  if (home.isErr()) return Result.err(describeRunnerFailure(home.error));
  const absolute = (target: string) => path.resolve(expandTilde(target, home.value));
  const reply = await runner.call(
    {
      op: "apply_patch",
      patchText: params.patchText,
      baseDir: absolute(params.baseDir),
      denyPaths: (params.denyPaths ?? []).map(absolute),
    },
    applyReplySchema,
    { effect: "write", signal },
  );
  return reply
    .mapError<ApplyPatchError>(describeRunnerFailure)
    .andThen(({ value }) =>
      value.status === "applied"
        ? Result.ok(value.output)
        : Result.err(describeApplyFailure(value)),
    );
}

function rejected(message: string): ApplyPatchOperationError {
  return new ApplyPatchOperationError({ operation: PARSING, cause: new Error(message), message });
}

function operationError(operation: string, failure: RunnerFailure): ApplyPatchOperationError {
  return new ApplyPatchOperationError({ operation, cause: failure, message: failure.message });
}

function describeRunnerFailure(
  failure: RunnerFailure,
): ApplyPatchOperationError | ApplyPatchCancelled {
  if (mayHaveChanged(failure)) {
    return new ApplyPatchOperationError({
      operation: APPLYING,
      cause: failure,
      message: `The runner failed during the patch: ${failure.message}. Some or all of its files may have changed. Read the files again.`,
    });
  }
  if (failure.code === "ABORT_ERR")
    return new ApplyPatchCancelled({ cause: failure, message: "patch was cancelled" });
  return operationError(APPLYING, failure);
}

function describeApplyFailure({ kind, operation, message }: ApplyFailure): ApplyPatchError {
  switch (kind) {
    case "rejected":
      return rejected(message);
    case "operation":
      return new ApplyPatchOperationError({
        operation: operation ?? APPLYING,
        cause: new Error(message),
        message,
      });
    case "cancelled":
      return new ApplyPatchCancelled({ cause: new Error(message), message });
    case "content_mismatch":
      return new ApplyPatchContentMismatch({ message });
    case "access_denied":
      return new ApplyPatchAccessDenied({ message });
    case "directory_delete_denied":
      return new ApplyPatchDirectoryDeleteDenied({ message });
    case "special_file_delete_denied":
      return new ApplyPatchSpecialFileDeleteDenied({ message });
  }
}
