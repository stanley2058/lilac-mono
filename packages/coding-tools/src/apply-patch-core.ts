import path from "node:path";
import {
  parsePatchResult as parseCodingPatchResult,
  type PatchHunk,
  type PatchRejected,
  type UpdateFileChunk,
} from "./apply-patch";
import {
  expandTilde,
  nodeFileSystemHost,
  type FileSystemHost,
  type HostFileType,
  type FileSystemOperationFailed,
} from "@stanley2058/lilac-fs";
import { opaqueErrorMessage } from "@stanley2058/lilac-utils";
import { Result, TaggedError, type Result as ResultType } from "better-result";

import {
  captureRuntimeError,
  projectCapturedRuntimeError,
} from "@stanley2058/lilac-utils/runtime-error-format";
import {
  adaptToolResultToHost,
  preserveToolPanic,
} from "@stanley2058/lilac-utils/tool-result-adapters";

export type { PatchHunk };

export function parsePatchResult(patchText: string): ResultType<PatchHunk[], PatchRejected> {
  return parseCodingPatchResult(patchText);
}

function selectResultValue<T, E extends Error>(result: ResultType<T, E>): T {
  const select = result.match<() => T>({
    ok: (value) => () => value,
    err: (error) => () => adaptToolResultToHost(Result.err(error)),
  });
  return select();
}

function resolvePath(baseDir: string, p: string): string {
  return path.isAbsolute(p) ? p : path.resolve(baseDir, p);
}

function toDisplayPath(resolved: string, baseDir: string): string {
  const rel = path.relative(baseDir, resolved);
  if (!rel || rel === "") {
    return path.basename(resolved);
  }
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return resolved;
  }
  return rel;
}

function normalizeUnicode(str: string): string {
  return str
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/\u00A0/g, " ");
}

type Comparator = (a: string, b: string) => boolean;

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
  readonly filePath: string;
  readonly message: string;
}> {}

export class ApplyPatchAccessDenied extends TaggedError("ApplyPatchAccessDenied")<{
  readonly resolvedPath: string;
  readonly operation: string;
  readonly message: string;
}> {}

export class ApplyPatchDirectoryDeleteDenied extends TaggedError(
  "ApplyPatchDirectoryDeleteDenied",
)<{
  readonly filePath: string;
  readonly message: string;
}> {}

export class ApplyPatchSpecialFileDeleteDenied extends TaggedError(
  "ApplyPatchSpecialFileDeleteDenied",
)<{
  readonly filePath: string;
  readonly message: string;
}> {}

export type ApplyPatchError =
  | ApplyPatchOperationError
  | ApplyPatchCancelled
  | ApplyPatchContentMismatch
  | ApplyPatchAccessDenied
  | ApplyPatchDirectoryDeleteDenied
  | ApplyPatchSpecialFileDeleteDenied;

async function captureApplyPatchOperation<T>(params: {
  readonly operation: string;
  readonly signal?: AbortSignal;
  readonly run: () => Promise<T>;
}): Promise<ResultType<T, ApplyPatchOperationError | ApplyPatchCancelled>> {
  const captured = (
    await Result.tryPromise({ try: params.run, catch: captureRuntimeError })
  ).mapError((error) =>
    projectCapturedRuntimeError(error, `Opaque apply_patch ${params.operation} failure`),
  );
  return captured.match<() => ResultType<T, ApplyPatchOperationError | ApplyPatchCancelled>>({
    ok: (value) => () => Result.ok(value),
    err: (error) => () => {
      const cause = preserveToolPanic(error);
      if (params.signal?.aborted) {
        return Result.err(new ApplyPatchCancelled({ cause, message: "patch was cancelled" }));
      }
      return Result.err(
        new ApplyPatchOperationError({
          operation: params.operation,
          cause,
          message: opaqueErrorMessage(cause, `patch failed while ${params.operation}`),
        }),
      );
    },
  })();
}

async function runHostOperation<T>(params: {
  readonly operation: string;
  readonly signal?: AbortSignal;
  readonly run: () => Promise<ResultType<T, FileSystemOperationFailed>>;
}): Promise<ResultType<T, ApplyPatchOperationError | ApplyPatchCancelled>> {
  const captured = await captureApplyPatchOperation(params);
  return captured.andThen((result) =>
    result.mapError((error) =>
      params.signal?.aborted
        ? new ApplyPatchCancelled({ cause: error, message: "patch was cancelled" })
        : new ApplyPatchOperationError({
            operation: params.operation,
            cause: error,
            message: error.message,
          }),
    ),
  );
}

function checkApplyPatchCancellation(
  signal: AbortSignal | undefined,
): ResultType<void, ApplyPatchCancelled> {
  if (!signal?.aborted) return Result.ok();
  return Result.err(
    new ApplyPatchCancelled({ cause: signal.reason, message: "patch was cancelled" }),
  );
}

function tryMatch(
  lines: string[],
  pattern: string[],
  startIndex: number,
  compare: Comparator,
  eof: boolean,
): number {
  if (eof) {
    const fromEnd = lines.length - pattern.length;
    if (fromEnd >= startIndex) {
      let matches = true;
      for (let j = 0; j < pattern.length; j++) {
        if (!compare(lines[fromEnd + j]!, pattern[j]!)) {
          matches = false;
          break;
        }
      }
      if (matches) return fromEnd;
    }
  }

  for (let i = startIndex; i <= lines.length - pattern.length; i++) {
    let matches = true;
    for (let j = 0; j < pattern.length; j++) {
      if (!compare(lines[i + j]!, pattern[j]!)) {
        matches = false;
        break;
      }
    }
    if (matches) return i;
  }

  return -1;
}

function seekSequence(lines: string[], pattern: string[], startIndex: number, eof = false): number {
  if (pattern.length === 0) return -1;

  const exact = tryMatch(lines, pattern, startIndex, (a, b) => a === b, eof);
  if (exact !== -1) return exact;

  const rstrip = tryMatch(lines, pattern, startIndex, (a, b) => a.trimEnd() === b.trimEnd(), eof);
  if (rstrip !== -1) return rstrip;

  const trim = tryMatch(lines, pattern, startIndex, (a, b) => a.trim() === b.trim(), eof);
  if (trim !== -1) return trim;

  return tryMatch(
    lines,
    pattern,
    startIndex,
    (a, b) => normalizeUnicode(a.trim()) === normalizeUnicode(b.trim()),
    eof,
  );
}

function computeReplacements(
  originalLines: string[],
  filePath: string,
  chunks: UpdateFileChunk[],
): ResultType<Array<[number, number, string[]]>, ApplyPatchContentMismatch> {
  const replacements: Array<[number, number, string[]]> = [];
  let lineIndex = 0;

  for (const chunk of chunks) {
    if (chunk.changeContext) {
      const contextIdx = seekSequence(originalLines, [chunk.changeContext], lineIndex);
      if (contextIdx === -1) {
        return Result.err(
          new ApplyPatchContentMismatch({
            filePath,
            message: `Failed to find context '${chunk.changeContext}' in ${filePath}`,
          }),
        );
      }
      lineIndex = contextIdx + 1;
    }

    if (chunk.oldLines.length === 0) {
      const insertionIdx =
        originalLines.length > 0 && originalLines[originalLines.length - 1] === ""
          ? originalLines.length - 1
          : originalLines.length;
      replacements.push([insertionIdx, 0, chunk.newLines]);
      continue;
    }

    let pattern = chunk.oldLines;
    let newSlice = chunk.newLines;
    let found = seekSequence(originalLines, pattern, lineIndex, chunk.isEndOfFile);

    if (found === -1 && pattern.length > 0 && pattern[pattern.length - 1] === "") {
      pattern = pattern.slice(0, -1);
      if (newSlice.length > 0 && newSlice[newSlice.length - 1] === "") {
        newSlice = newSlice.slice(0, -1);
      }
      found = seekSequence(originalLines, pattern, lineIndex, chunk.isEndOfFile);
    }

    if (found === -1) {
      return Result.err(
        new ApplyPatchContentMismatch({
          filePath,
          message: `Failed to find expected lines in ${filePath}:\n${chunk.oldLines.join("\n")}`,
        }),
      );
    }

    lineIndex = found + pattern.length;
    let prefix = 0;
    while (
      prefix < pattern.length &&
      prefix < newSlice.length &&
      pattern[prefix] === newSlice[prefix]
    )
      prefix++;
    let suffix = 0;
    while (
      suffix < pattern.length - prefix &&
      suffix < newSlice.length - prefix &&
      pattern[pattern.length - 1 - suffix] === newSlice[newSlice.length - 1 - suffix]
    )
      suffix++;
    replacements.push([
      found + prefix,
      pattern.length - prefix - suffix,
      newSlice.slice(prefix, newSlice.length - suffix),
    ]);
  }

  replacements.sort((a, b) => a[0] - b[0]);
  return Result.ok(replacements);
}

function applyReplacements(
  lines: string[],
  replacements: Array<[number, number, string[]]>,
): string[] {
  const result = [...lines];
  for (let i = replacements.length - 1; i >= 0; i--) {
    const [startIdx, oldLen, newSegment] = replacements[i]!;
    result.splice(startIdx, oldLen);
    for (let j = 0; j < newSegment.length; j++) {
      result.splice(startIdx + j, 0, newSegment[j]!);
    }
  }
  return result;
}

function updateContent(
  originalContent: string,
  filePath: string,
  chunks: UpdateFileChunk[],
): ResultType<string, ApplyPatchContentMismatch> {
  const endings = originalContent.match(/\r?\n/g) ?? [];
  const lineEnding =
    endings.filter((ending) => ending === "\r\n").length > endings.length / 2 ? "\r\n" : "\n";
  let originalLines = originalContent.replace(/\r\n/g, "\n").split("\n");
  if (originalLines.length > 0 && originalLines[originalLines.length - 1] === "") {
    originalLines.pop();
  }
  return computeReplacements(originalLines, filePath, chunks).map((replacements) => {
    for (const [start, count, inserted] of [...replacements].reverse()) {
      const previous = endings.slice(start, start + count);
      endings.splice(start, count, ...inserted.map((_, index) => previous[index] ?? lineEnding));
    }
    const newLines = applyReplacements(originalLines, replacements);
    if (newLines.length === 0 || newLines[newLines.length - 1] !== "") newLines.push("");
    return newLines
      .map(
        (line, index) => line + (index < newLines.length - 1 ? (endings[index] ?? lineEnding) : ""),
      )
      .join("");
  });
}

function isDeniedPath(resolvedPath: string, denyAbs: readonly string[]): boolean {
  const normalized = path.resolve(resolvedPath);
  for (const deny of denyAbs) {
    const relative = path.relative(deny, normalized);
    if (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    ) {
      return true;
    }
  }
  return false;
}

async function removeIfPresent(
  host: FileSystemHost,
  target: string,
): Promise<ResultType<void, FileSystemOperationFailed>> {
  const removed = await host.unlink(target);
  return removed.match<ResultType<void, FileSystemOperationFailed>>({
    ok: () => Result.ok(),
    err: (error) => (error.code === "ENOENT" ? Result.ok() : Result.err(error)),
  });
}

function assertDeletable(
  filePath: string,
  type: HostFileType,
): ResultType<void, ApplyPatchDirectoryDeleteDenied | ApplyPatchSpecialFileDeleteDenied> {
  if (type === "file") return Result.ok(undefined);
  if (type === "directory") {
    return Result.err(
      new ApplyPatchDirectoryDeleteDenied({
        filePath,
        message: `Refusing to delete directory: ${filePath}`,
      }),
    );
  }
  return Result.err(
    new ApplyPatchSpecialFileDeleteDenied({
      filePath,
      message: `Refusing to delete a path that is not a regular file: ${filePath}`,
    }),
  );
}

async function canonicalizeApplyPatchPath(
  host: FileSystemHost,
  resolvedPath: string,
): Promise<ResultType<string, ApplyPatchOperationError>> {
  const canonical = await host.canonicalizeAsFarAsExists(resolvedPath);
  return canonical.mapError(
    (error) =>
      new ApplyPatchOperationError({
        operation: `canonicalizing ${resolvedPath}`,
        cause: error,
        message: error.message,
      }),
  );
}

async function assertAllowed(
  host: FileSystemHost,
  resolvedPath: string,
  denyAbs: readonly string[],
  operation: string,
): Promise<ResultType<void, ApplyPatchAccessDenied | ApplyPatchOperationError>> {
  if (denyAbs.length === 0) return Result.ok();
  if (!isDeniedPath(resolvedPath, denyAbs)) {
    const canonicalPath = await canonicalizeApplyPatchPath(host, resolvedPath);
    const allowed = canonicalPath.map((value) => !isDeniedPath(value, denyAbs));
    const allowedValue = allowed.match({ ok: (value) => value, err: () => null });
    if (allowedValue === null) return canonicalPath.map(() => undefined);
    if (allowedValue) return Result.ok();
  }
  return Result.err(
    new ApplyPatchAccessDenied({
      resolvedPath,
      operation,
      message: `Access denied: '${resolvedPath}' is blocked for ${operation}`,
    }),
  );
}

type PatchStep = {
  readonly operation: string;
  readonly run: () => Promise<ResultType<void, FileSystemOperationFailed>>;
  /** Names the change in the error of a later step. */
  readonly change: string;
};

type PatchPlan = {
  readonly host: FileSystemHost;
  readonly baseDir: string;
  readonly denyAbs: readonly string[];
  readonly signal?: AbortSignal;
  /** What the hunks so far leave in each file, or null where they leave none. */
  readonly contents: Map<string, string | null>;
  /** The files that the deleted or moved symlinks led to. */
  readonly removedLinkTargets: Set<string>;
  readonly steps: PatchStep[];
  readonly summary: string[];
};

type PlannedFileKeys = { readonly entry: string; readonly content: string };

/** Hunks can name one file through different symlinks, and can delete a symlink without its target. */
async function plannedFileKeys(plan: PatchPlan, resolvedPath: string): Promise<PlannedFileKeys> {
  const canonicalize = async (target: string) =>
    // Reading or writing the file reports why its path does not resolve.
    (await plan.host.canonicalizeAsFarAsExists(target)).match({
      ok: (value) => value,
      err: () => target,
    });
  const [directory, target] = await Promise.all([
    canonicalize(path.dirname(resolvedPath)),
    canonicalize(resolvedPath),
  ]);
  const entry = path.join(directory, path.basename(resolvedPath));
  return { entry, content: plan.contents.has(entry) ? entry : target };
}

/** The host does not tell which links a link leads through, so any removed link to its file counts. */
async function editableFileKeys(
  plan: PatchPlan,
  filePath: string,
): Promise<ResultType<PlannedFileKeys, ApplyPatchContentMismatch>> {
  const keys = await plannedFileKeys(plan, filePath);
  const isLink = keys.content !== keys.entry;
  if (!isLink || !plan.removedLinkTargets.has(keys.content)) return Result.ok(keys);
  return Result.err(
    new ApplyPatchContentMismatch({
      filePath,
      message: `Failed to update ${filePath}: it is a link, and an earlier hunk of this patch deletes or moves another link to the same file`,
    }),
  );
}

function markRemoved(plan: PatchPlan, { entry, content }: PlannedFileKeys): void {
  plan.contents.set(entry, null);
  if (content !== entry) plan.removedLinkTargets.add(content);
}

async function planWrite(
  plan: PatchPlan,
  target: string,
  content: string,
  change: string,
): Promise<ResultType<void, ApplyPatchContentMismatch>> {
  const keys = await editableFileKeys(plan, target);
  if (keys.isErr()) return Result.err(keys.error);
  plan.contents.set(keys.value.content, content);
  plan.steps.push({
    operation: `writing ${target}`,
    run: () => plan.host.writeText(target, content, { createParents: true }),
    change,
  });
  plan.summary.push(change);
  return Result.ok();
}

async function planAdd(
  plan: PatchPlan,
  hunk: Extract<PatchHunk, { type: "add" }>,
): Promise<ResultType<void, ApplyPatchError>> {
  const target = resolvePath(plan.baseDir, hunk.path);
  const allowed = await assertAllowed(plan.host, target, plan.denyAbs, "patch");
  if (allowed.isErr()) return Result.err(allowed.error);
  return await planWrite(plan, target, hunk.contents, `A ${toDisplayPath(target, plan.baseDir)}`);
}

async function inspectDeletable(
  plan: PatchPlan,
  filePath: string,
  target: string,
): Promise<ResultType<void, ApplyPatchError>> {
  const inspected = await runHostOperation({
    operation: `inspecting ${target}`,
    signal: plan.signal,
    run: () => plan.host.stat(target),
  });
  return inspected.match<ResultType<void, ApplyPatchError>>({
    ok: (value) => assertDeletable(filePath, value.type),
    err: (error) => (ApplyPatchCancelled.is(error) ? Result.err(error) : Result.ok(undefined)),
  });
}

async function planDelete(
  plan: PatchPlan,
  hunk: Extract<PatchHunk, { type: "delete" }>,
): Promise<ResultType<void, ApplyPatchError>> {
  const target = resolvePath(plan.baseDir, hunk.path);
  const allowed = await assertAllowed(plan.host, target, plan.denyAbs, "patch");
  if (allowed.isErr()) return Result.err(allowed.error);
  const keys = await plannedFileKeys(plan, target);
  const deletable = plan.contents.has(keys.content)
    ? Result.ok()
    : await inspectDeletable(plan, hunk.path, target);
  if (deletable.isErr()) return Result.err(deletable.error);
  const change = `D ${toDisplayPath(target, plan.baseDir)}`;
  markRemoved(plan, keys);
  plan.steps.push({
    operation: `removing ${target}`,
    run: () => removeIfPresent(plan.host, target),
    change,
  });
  plan.summary.push(change);
  return Result.ok();
}

async function planUpdate(
  plan: PatchPlan,
  hunk: Extract<PatchHunk, { type: "update" }>,
): Promise<ResultType<void, ApplyPatchError>> {
  const source = resolvePath(plan.baseDir, hunk.path);
  const target = hunk.movePath ? resolvePath(plan.baseDir, hunk.movePath) : source;
  const sourceAllowed = await assertAllowed(plan.host, source, plan.denyAbs, "patch");
  if (sourceAllowed.isErr()) return Result.err(sourceAllowed.error);
  const targetAllowed = await assertAllowed(plan.host, target, plan.denyAbs, "patch");
  if (targetAllowed.isErr()) return Result.err(targetAllowed.error);

  const keys = await editableFileKeys(plan, source);
  if (keys.isErr()) return Result.err(keys.error);
  const original = await readPlannedText(plan, source, plan.contents.get(keys.value.content));
  if (original.isErr()) return Result.err(original.error);
  const updated = updateContent(original.value, source, hunk.chunks);
  if (updated.isErr()) return Result.err(updated.error);

  const change = `M ${toDisplayPath(target, plan.baseDir)}`;
  const written = await planWrite(plan, target, updated.value, change);
  if (written.isErr()) return Result.err(written.error);
  if (target === source) return Result.ok();
  markRemoved(plan, keys.value);
  plan.steps.push({
    operation: `removing moved source ${source}`,
    run: () => removeIfPresent(plan.host, source),
    change: `D ${toDisplayPath(source, plan.baseDir)}`,
  });
  return Result.ok();
}

async function readPlannedText(
  plan: PatchPlan,
  filePath: string,
  planned: string | null | undefined,
): Promise<ResultType<string, ApplyPatchError>> {
  if (planned === null) {
    return Result.err(
      new ApplyPatchContentMismatch({
        filePath,
        message: `Failed to update ${filePath}: an earlier hunk of this patch deletes or moves it`,
      }),
    );
  }
  if (planned !== undefined) return Result.ok(planned);
  return await runHostOperation({
    operation: `reading ${filePath}`,
    signal: plan.signal,
    run: () => plan.host.readText(filePath),
  });
}

function planHunk(plan: PatchPlan, hunk: PatchHunk): Promise<ResultType<void, ApplyPatchError>> {
  switch (hunk.type) {
    case "add":
      return planAdd(plan, hunk);
    case "delete":
      return planDelete(plan, hunk);
    case "update":
      return planUpdate(plan, hunk);
  }
}

function namingEarlierChanges(
  error: ApplyPatchOperationError | ApplyPatchCancelled,
  stopped: string,
  changes: readonly string[],
): ApplyPatchOperationError | ApplyPatchCancelled {
  if (changes.length === 0) return error;
  const message = [
    error.message,
    `The patch stopped ${stopped}. It has already changed these files:`,
    ...changes,
  ].join("\n");
  return ApplyPatchCancelled.is(error)
    ? new ApplyPatchCancelled({ cause: error, message })
    : new ApplyPatchOperationError({ operation: error.operation, cause: error, message });
}

async function runPatchSteps(
  steps: readonly PatchStep[],
  signal: AbortSignal | undefined,
): Promise<ResultType<void, ApplyPatchError>> {
  const changes: string[] = [];
  for (const { operation, run, change } of steps) {
    const ready = checkApplyPatchCancellation(signal);
    if (ready.isErr())
      return Result.err(namingEarlierChanges(ready.error, `before ${operation}`, changes));
    const done = await runHostOperation({ operation, signal, run });
    if (done.isErr())
      return Result.err(namingEarlierChanges(done.error, `while ${operation}`, changes));
    changes.push(change);
  }
  return Result.ok();
}

export type ApplyHunksOptions = {
  denyPaths?: readonly string[];
  signal?: AbortSignal;
  host?: FileSystemHost;
};

export async function applyHunksResult(
  baseDir: string,
  hunks: PatchHunk[],
  options?: ApplyHunksOptions,
): Promise<ResultType<string, ApplyPatchError>> {
  const host = options?.host ?? nodeFileSystemHost;
  const initialCancellation = checkApplyPatchCancellation(options?.signal);
  const initialCancellationError = initialCancellation.match({
    ok: () => null,
    err: (error) => error,
  });
  if (initialCancellationError) return Result.err(initialCancellationError);
  const baseResolved = path.resolve(expandTilde(baseDir, host.homeDir));
  const denyAbs: string[] = [];
  for (const deniedPath of options?.denyPaths ?? []) {
    const resolvedPath = path.resolve(expandTilde(deniedPath, host.homeDir));
    const canonical = await canonicalizeApplyPatchPath(host, resolvedPath);
    const canonicalError = canonical.match({ ok: () => null, err: (error) => error });
    if (canonicalError) return Result.err(canonicalError);
    const canonicalPath = selectResultValue(canonical);
    denyAbs.push(resolvedPath);
    if (canonicalPath !== resolvedPath) denyAbs.push(canonicalPath);
  }
  const plan: PatchPlan = {
    host,
    baseDir: baseResolved,
    denyAbs,
    signal: options?.signal,
    contents: new Map(),
    removedLinkTargets: new Set(),
    steps: [],
    summary: [],
  };
  for (const hunk of hunks) {
    const ready = checkApplyPatchCancellation(options?.signal);
    if (ready.isErr()) return Result.err(ready.error);
    const planned = await planHunk(plan, hunk);
    if (planned.isErr()) return Result.err(planned.error);
  }
  const applied = await runPatchSteps(plan.steps, options?.signal);
  return applied.map(() =>
    plan.summary.length > 0
      ? `Success. Updated the following files:\n${plan.summary.join("\n")}`
      : "No files were modified.",
  );
}

export async function applyHunks(
  baseDir: string,
  hunks: PatchHunk[],
  options?: ApplyHunksOptions,
): Promise<string> {
  return adaptToolResultToHost(await applyHunksResult(baseDir, hunks, options));
}
