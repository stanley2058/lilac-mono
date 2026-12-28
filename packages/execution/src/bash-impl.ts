import { OperationAndCleanupFailed } from "@stanley2058/lilac-utils/error-capture";
import {
  createLogger,
  env,
  errorCode,
  formatTaggedErrorForLog,
  isPanic,
  resolveVcsEnv,
  type CoreConfig,
} from "@stanley2058/lilac-utils";
import { analyzeBashCommand, type BashSafetyCode } from "@stanley2058/lilac-bash-safety";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { Panic, Result, TaggedError, type Result as ResultType } from "better-result";
import {
  formatBlockedMessage,
  redactSecrets,
} from "@stanley2058/lilac-tool-results/secret-redaction";
import { expandTilde } from "@stanley2058/lilac-fs";
import type {
  CommandSpec,
  ProcessExit,
  RunnerFailure,
  RunnerProcess,
} from "@stanley2058/lilac-remote-runner";

import {
  parseSshCwdTarget,
  REMOTE_HOME_PLACEHOLDER,
  toBashSafetyCwdForRemote,
} from "./ssh/ssh-cwd";
import {
  describeUnreportedEnd,
  describeStartFailure,
  LOCAL_TARGET,
  remoteCommandSpec,
  runnerFor,
  stopCommand,
  type CommandTarget,
} from "./command-target";
import {
  BashOutputCleanupError,
  BashOutputStreamError,
  createBashOutputSanitizer,
  readSanitizedStreamTextCapped,
  type SanitizedStreamTextResult,
} from "./bash-output-sanitizer";
import { toolTemporaryDirectory } from "@stanley2058/lilac-utils/core-temporary-files";
import { requestedSecretFiles, useRequestedSecrets } from "./requested-secrets";
import { loadToolEnv } from "./tool-env";
import type { ToolResultArtifactStore } from "@stanley2058/lilac-tool-results/core-artifact-store";
import type {
  JobCandidate,
  JobCaptureOutcome,
  JobProcess,
  JobProcessLaunch,
} from "./jobs/job-service";
import type { JobSummary } from "./job";
import {
  captureRuntimeError,
  projectCapturedRuntimeError,
} from "@stanley2058/lilac-utils/runtime-error-format";
import {
  adaptToolResultToHost,
  preserveToolPanic,
} from "@stanley2058/lilac-utils/tool-result-adapters";

const BASH_NO_OUTPUT_TIMEOUT_MS = 3 * 60 * 1000;
const DEFAULT_KILL_SIGNAL = "SIGTERM";
const DEFAULT_BASH_STDIN_MODE: BashStdinMode = "error";

const DEFAULT_MAX_BASH_OUTPUT_BYTES = 40 * 1024;

const logger = createLogger({
  module: "tool:bash",
});

type BashLogValue = string | number | boolean | null | undefined;
type BashLogFields = Readonly<Record<string, BashLogValue>>;

function logBashInfo(message: string, fields: BashLogFields): void {
  logger.info(message, fields);
}

function logBashWarn(message: string, fields: BashLogFields): void {
  logger.warn(message, fields);
}

function logBashError(message: string, fields: BashLogFields): void {
  logger.error(message, fields);
}

export type BashToolInput = {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  /**
   * stdin behavior for child commands.
   * - "error" (default): stdin reads fail immediately (EBADF).
   * - "eof": stdin is /dev/null (reads return EOF).
   */
  stdinMode?: BashStdinMode;
  /** Bypass bash safety guardrails for this call. */
  dangerouslyAllow?: boolean;
};

export type BashStdinMode = "error" | "eof";

/** Output hides the values of variables whose names contain `TOKEN`. */
export type BashEnvironmentProvider = (params: {
  readonly dataDir: string;
}) => Promise<Record<string, string>>;

export type BashSpawnErrno = "EACCES" | "ENOENT" | "ENOTDIR" | "EPERM";

export type BashExceptionCode =
  | "cleanup_failed"
  | "connection_lost"
  | "execution_failed"
  | "exit_status_read_failed"
  | "spawn_cwd_missing"
  | "spawn_failed"
  | "stderr_read_failed"
  | "stdout_read_failed";

export type BashExecutionError =
  | {
      type: "blocked";
      code: BashSafetyCode | "restricted_cwd";
      reason: string;
      hint?: string;
      segment?: string;
    }
  | {
      type: "aborted";
      code: "execution_cancelled";
      signal?: string;
    }
  | {
      type: "timeout";
      code: "no_output_timeout" | "wall_clock_timeout";
      timeoutMs: number;
      timeoutKind: "no_output" | "wall_clock";
      signal: string;
    }
  | {
      type: "exception";
      code: BashExceptionCode;
      phase: "spawn" | "stdout" | "stderr" | "unknown";
      message: string;
      errno?: BashSpawnErrno;
      cwd?: string;
    };

type BashTermination =
  | { type: "aborted" }
  | { type: "timeout"; timeoutKind: "no_output" | "wall_clock"; timeoutMs: number };

type CapturedBashStream = {
  readonly text: string;
  readonly capped: boolean;
  readonly wasStopped?: boolean;
  readonly overflowPath?: string;
  /** Omitted when only the overflow file tells the size. */
  readonly totalBytes?: number;
};

export type BashToolOutput = {
  stdout: string;
  stderr: string;
  /** -1 means the tool failed to execute the command (see executionError). Null means it still runs as `job`. */
  exitCode: number | null;
  /** Timeout, spawn failure, or stream read failure, distinct from a non-zero exitCode. */
  executionError?: BashExecutionError;
  job?: JobSummary;
  truncation?: {
    artifactUri?: string;
    message: string;
    originalStdoutBytes: number;
    originalStderrBytes: number;
    previewBytes: number;
    completeOutputRetained: boolean;
  };
};

class BashAdapterError extends TaggedError("BashAdapterError")<{
  readonly cause: unknown;
  readonly errno?: BashSpawnErrno;
  /** Set when the runner reported why the command did not start. */
  readonly executionError?: BashExecutionError;
  readonly message: string;
}> {}

export class BashSpillCleanupError extends TaggedError("BashSpillCleanupError")<{
  readonly message: string;
}> {}

export interface BashSpillFileOperations {
  remove(target: string): Promise<void>;
}

const DEFAULT_SPILL_FILE_OPERATIONS: BashSpillFileOperations = {
  remove: (target) => fs.rm(target, { force: true }),
};

function mapCapturedBashExecutionFailure(
  capture: ReturnType<typeof captureRuntimeError>,
): BashAdapterError | Panic {
  if (capture.kind === "panic") return capture.panic;
  const caught = projectCapturedRuntimeError(capture, "Opaque Bash execution failure");
  return new BashAdapterError({
    cause: caught,
    errno: bashSpawnErrno(errorCode(caught)),
    message: "Bash execution failed",
  });
}

async function settleBashExecution(
  run: () => Promise<ResultType<BashToolOutput, BashAdapterError>>,
): Promise<ResultType<BashToolOutput, BashAdapterError | Panic>> {
  const captured = await Result.tryPromise({
    try: run,
    catch: captureRuntimeError,
  });
  return captured.mapError(mapCapturedBashExecutionFailure).andThen((result) => result);
}

async function cleanupBashSpills(
  paths: readonly string[],
  operations: BashSpillFileOperations,
): Promise<ResultType<void, BashSpillCleanupError | Panic>> {
  const failures: BashAdapterError[] = [];
  let deferredPanic: Panic | undefined;
  for (const target of new Set(paths)) {
    const [attempt] = await Promise.allSettled([
      Promise.resolve().then(() => operations.remove(target)),
    ]);
    if (attempt?.status === "rejected") {
      if (isPanic(attempt.reason)) {
        deferredPanic ??= attempt.reason;
        continue;
      }
      failures.push(
        new BashAdapterError({
          cause: attempt.reason,
          message: "Failed to remove temporary Bash output spill",
        }),
      );
    }
  }

  if (deferredPanic) return Result.err(deferredPanic);
  return failures.length === 0
    ? Result.ok()
    : Result.err(
        new BashSpillCleanupError({
          message: "Bash temporary output cleanup failed",
        }),
      );
}

function appendCleanupNotice(stderr: string): string {
  const notice = "Bash temporary output cleanup failed.";
  return stderr.length > 0 ? `${stderr}\n${notice}` : notice;
}

function formatBashStreamFailureForLog(reason: unknown): BashLogFields {
  if (BashOutputStreamError.is(reason) || BashOutputCleanupError.is(reason)) {
    return { failureTag: reason._tag, failureMessage: reason.message };
  }
  return { failureMessage: "Bash stream operation failed" };
}

function surfaceBashCleanupFailure(
  output: BashToolOutput,
  cleanup: BashSpillCleanupError,
): BashToolOutput {
  if (output.job) {
    logger.error("bash cleanup failed", formatTaggedErrorForLog(cleanup));
    return output;
  }
  if (output.executionError) {
    const combined = new OperationAndCleanupFailed({
      message: "Bash execution failed and temporary output cleanup also failed",
    });
    logger.error("bash execution and cleanup failed", formatTaggedErrorForLog(combined));
    return { ...output, stderr: appendCleanupNotice(output.stderr) };
  }

  logger.error("bash cleanup failed", formatTaggedErrorForLog(cleanup));
  return {
    ...output,
    stderr: appendCleanupNotice(output.stderr),
    exitCode: -1,
    executionError: {
      type: "exception",
      code: "cleanup_failed",
      phase: "unknown",
      message: cleanup.message,
    },
  };
}

function bashSpawnErrno(code: string | undefined): BashSpawnErrno | undefined {
  switch (code) {
    case "EACCES":
    case "ENOENT":
    case "ENOTDIR":
    case "EPERM":
      return code;
    default:
      return undefined;
  }
}

function toStartError({ target, cwd }: BashPlace, failure: RunnerFailure): BashExecutionError {
  const described = describeStartFailure(target, cwd, failure);
  if (described.kind === "lost") {
    return {
      type: "exception",
      code: "connection_lost",
      phase: "spawn",
      message: described.message,
      cwd,
    };
  }
  const errno = bashSpawnErrno(described.errno);
  return {
    type: "exception",
    code: described.kind === "cwd-missing" ? "spawn_cwd_missing" : "spawn_failed",
    phase: "spawn",
    message: described.message,
    ...(errno ? { errno } : {}),
    cwd,
  };
}

function toTerminatedError(termination: BashTermination): BashExecutionError {
  switch (termination.type) {
    case "timeout":
      return {
        ...termination,
        code: termination.timeoutKind === "no_output" ? "no_output_timeout" : "wall_clock_timeout",
        signal: DEFAULT_KILL_SIGNAL,
      };
    case "aborted":
      return { type: "aborted", code: "execution_cancelled", signal: DEFAULT_KILL_SIGNAL };
  }
}

function stripAnsiEscapeSequences(input: string): string {
  let output = "";
  let plainStart = 0;

  const flushPlain = (end: number) => {
    if (end > plainStart) output += input.slice(plainStart, end);
  };

  const skipCsi = (start: number): number => {
    let i = start;
    while (i < input.length) {
      const code = input.charCodeAt(i);
      i += 1;
      if (code >= 0x40 && code <= 0x7e) return i;
    }
    return i;
  };

  const skipOsc = (start: number): number => {
    let i = start;
    while (i < input.length) {
      const code = input.charCodeAt(i);
      if (code === 0x0a) return i;
      if (code === 0x07) return i + 1;
      if (code === 0x9c) return i + 1;
      if (code === 0x1b && input.charCodeAt(i + 1) === 0x5c) return i + 2;
      i += 1;
    }
    return i;
  };

  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 0x1b) {
      flushPlain(i);
      const next = input.charCodeAt(i + 1);
      if (next === 0x5b) {
        i = skipCsi(i + 2) - 1;
      } else if (next === 0x5d) {
        i = skipOsc(i + 2) - 1;
      } else {
        i = Math.min(i + 1, input.length - 1);
      }
      plainStart = i + 1;
      continue;
    }

    if (code === 0x9b) {
      flushPlain(i);
      i = skipCsi(i + 1) - 1;
      plainStart = i + 1;
      continue;
    }

    if (code === 0x9d) {
      flushPlain(i);
      i = skipOsc(i + 1) - 1;
      plainStart = i + 1;
    }
  }

  flushPlain(input.length);
  return [...output]
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code === 0x09 || code === 0x0a || (code >= 0x20 && code < 0x7f) || code > 0x9f;
    })
    .join("");
}

function sanitizeTempFileToken(value: string | undefined, fallback: string): string {
  const trimmed = (value ?? "").trim();
  if (trimmed.length === 0) return fallback;

  const safe = trimmed
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/_+/g, "_")
    .slice(0, 80);
  return safe.length > 0 ? safe : fallback;
}

async function buildTruncatedOutputPaths(params: {
  requestId?: string;
  toolCallId?: string;
}): Promise<{
  stdoutOverflowPath: string;
  stderrOverflowPath: string;
}> {
  const requestToken = sanitizeTempFileToken(params.requestId, "unknown-request");
  const toolToken = sanitizeTempFileToken(params.toolCallId, "unknown-tool");
  const fileName = `${requestToken}-${toolToken}-${randomUUID()}.log`;
  const outputPath = path.join(await toolTemporaryDirectory(), fileName);
  return {
    stdoutOverflowPath: `${outputPath}.stdout.part`,
    stderrOverflowPath: `${outputPath}.stderr.part`,
  };
}

async function* sanitizeBashStream(
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  literalSecrets: readonly string[],
): AsyncGenerator<string, void> {
  const sanitizer = createBashOutputSanitizer(literalSecrets);
  for await (const chunk of chunks) yield sanitizer.write(chunk);
  yield sanitizer.end();
}

function createBashArtifactSource(params: {
  requestId?: string;
  toolCallId?: string;
  literalSecrets: readonly string[];
  stdout: string;
  stderr: string;
  stdoutOverflowPath?: string;
  stderrOverflowPath?: string;
}): Readable {
  const sanitized = (text: string, overflowPath: string | undefined) =>
    sanitizeBashStream(
      overflowPath ? createReadStream(overflowPath) : [Buffer.from(text)],
      params.literalSecrets,
    );
  async function* content() {
    yield (
      "<bash_tool_full_output>\n" +
      `requestId: ${params.requestId ?? "unknown"}\n` +
      `toolCallId: ${params.toolCallId ?? "unknown"}\n\n`
    );
    yield "--- stdout ---\n";
    yield* sanitized(params.stdout, params.stdoutOverflowPath);
    yield "\n\n--- stderr ---\n";
    yield* sanitized(params.stderr, params.stderrOverflowPath);
    yield "\n</bash_tool_full_output>\n";
  }

  return Readable.from(content());
}

function takeUtf8Edge(value: string, maxBytes: number, fromEnd: boolean): string {
  const characters = Array.from(value);
  let bytes = 0;
  let output = "";
  const start = fromEnd ? characters.length - 1 : 0;
  const stop = fromEnd ? -1 : characters.length;
  const step = fromEnd ? -1 : 1;
  for (let index = start; index !== stop; index += step) {
    const character = characters[index]!;
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > maxBytes) break;
    output = fromEnd ? character + output : output + character;
    bytes += characterBytes;
  }
  return output;
}

function previewStream(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  if (maxBytes <= 0) return "";
  const totalCharacters = Array.from(value).length;
  const marker = `\n...[${totalCharacters} characters omitted]...\n`;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (markerBytes >= maxBytes) return takeUtf8Edge(value, maxBytes, false);
  const contentBudget = maxBytes - markerBytes;
  const head = takeUtf8Edge(value, Math.ceil(contentBudget / 2), false);
  const tail = takeUtf8Edge(value, Math.floor(contentBudget / 2), true);
  const omitted = Math.max(0, totalCharacters - Array.from(head).length - Array.from(tail).length);
  return `${head}\n...[${omitted} characters omitted]...\n${tail}`;
}

async function overflowStreamBytes(captured: string, overflowPath?: string): Promise<number> {
  if (!overflowPath) return Buffer.byteLength(captured, "utf8");
  const inspected = (
    await Result.tryPromise({ try: () => fs.stat(overflowPath), catch: captureRuntimeError })
  ).mapError((captured) =>
    projectCapturedRuntimeError(captured, "Opaque Bash overflow stat failure"),
  );
  if (inspected.isErr()) {
    preserveToolPanic(inspected.error);
    return Buffer.byteLength(captured, "utf8");
  }
  return inspected.value.size;
}

async function readOverflowTail(
  overflowPath: string,
  contentBudget: number,
): Promise<ResultType<Buffer, BashAdapterError | OperationAndCleanupFailed>> {
  const opened = (
    await Result.tryPromise({
      try: () => fs.open(overflowPath, "r"),
      catch: captureRuntimeError,
    })
  ).mapError((captured) =>
    projectCapturedRuntimeError(captured, "Opaque Bash overflow open failure"),
  );
  if (opened.isErr()) {
    return Result.err(
      new BashAdapterError({
        cause: preserveToolPanic(opened.error),
        message: "Failed to open Bash overflow output",
      }),
    );
  }

  const handle = adaptToolResultToHost(opened);
  const readTail = async () => {
    const stat = await handle.stat();
    const readBytes = Math.min(stat.size, Math.max(4096, contentBudget * 4));
    const buffer = Buffer.alloc(readBytes);
    await handle.read(buffer, 0, readBytes, Math.max(0, stat.size - readBytes));
    return buffer;
  };
  const read = (await Result.tryPromise({ try: readTail, catch: captureRuntimeError })).mapError(
    (captured) => projectCapturedRuntimeError(captured, "Opaque Bash overflow read failure"),
  );
  const closed = (
    await Result.tryPromise({ try: () => handle.close(), catch: captureRuntimeError })
  ).mapError((captured) =>
    projectCapturedRuntimeError(captured, "Opaque Bash overflow close failure"),
  );
  const closeCause = closed.match({ ok: () => null, err: (error) => error });
  if (read.isErr()) {
    const readCause = read.error;
    if (isPanic(readCause)) preserveToolPanic(readCause);
    if (closeCause && isPanic(closeCause)) preserveToolPanic(closeCause);
    if (!closeCause) {
      return Result.err(
        new BashAdapterError({
          cause: readCause,
          message: "Failed to read Bash overflow output",
        }),
      );
    }
    return Result.err(
      new OperationAndCleanupFailed({ message: "Failed to read and close Bash overflow output" }),
    );
  }
  if (closeCause && isPanic(closeCause)) preserveToolPanic(closeCause);
  if (closeCause) {
    return Result.err(
      new BashAdapterError({
        cause: closeCause,
        message: "Failed to close Bash overflow output",
      }),
    );
  }
  return Result.ok(read.value);
}

async function buildOverflowStreamPreview(params: {
  captured: string;
  overflowPath?: string;
  maxBytes: number;
  literalSecrets: readonly string[];
}): Promise<string> {
  if (!params.overflowPath) return previewStream(params.captured, params.maxBytes);
  const marker = "\n...[output omitted]...\n";
  const contentBudget = Math.max(0, params.maxBytes - Buffer.byteLength(marker, "utf8"));
  const head = takeUtf8Edge(params.captured, Math.ceil(contentBudget / 2), false);
  const read = await readOverflowTail(params.overflowPath, contentBudget);
  const readValue = read.unwrapOr(null);
  if (!readValue) return previewStream(params.captured, params.maxBytes);
  const sanitized = redactSecrets(
    stripAnsiEscapeSequences(readValue.toString("utf8")),
    params.literalSecrets,
  );
  const tail = takeUtf8Edge(sanitized, Math.floor(contentBudget / 2), true);
  return `${head}${marker}${tail}`;
}

function allocateStreamPreviewBytes(params: {
  stdoutBytes: number;
  stderrBytes: number;
  maxBytes: number;
}): { stdout: number; stderr: number } {
  const both = params.stdoutBytes > 0 && params.stderrBytes > 0;
  let stdout = 0;
  let stderr = 0;
  if (both) {
    stdout = Math.min(params.stdoutBytes, Math.ceil(params.maxBytes / 2));
    stderr = Math.min(params.stderrBytes, Math.floor(params.maxBytes / 2));
  } else if (params.stdoutBytes > 0) {
    stdout = params.maxBytes;
  } else if (params.stderrBytes > 0) {
    stderr = params.maxBytes;
  }
  let remaining = Math.max(0, params.maxBytes - stdout - stderr);
  const stdoutExtra = Math.min(Math.max(0, params.stdoutBytes - stdout), remaining);
  stdout += stdoutExtra;
  remaining -= stdoutExtra;
  stderr += Math.min(Math.max(0, params.stderrBytes - stderr), remaining);
  return { stdout, stderr };
}

function limitBashOutput(
  input: { stdout: string; stderr: string },
  maxOutputBytes: number,
  options?: { truncated?: boolean },
): {
  stdout: string;
  stderr: string;
  truncated: boolean;
} {
  const stdoutBytes = Buffer.byteLength(input.stdout, "utf8");
  const stderrBytes = Buffer.byteLength(input.stderr, "utf8");
  const totalBytes = stdoutBytes + stderrBytes;
  const truncated = Boolean(options?.truncated) || totalBytes > maxOutputBytes;
  if (!truncated) {
    return { ...input, truncated: false };
  }

  if (totalBytes <= maxOutputBytes) {
    return {
      stdout: input.stdout,
      stderr: input.stderr,
      truncated: true,
    };
  }

  const available = Math.max(0, maxOutputBytes);
  const initialBudget = allocateStreamPreviewBytes({
    stdoutBytes,
    stderrBytes,
    maxBytes: available,
  });
  let stdoutBudget = initialBudget.stdout;
  let stderrBudget = initialBudget.stderr;
  let stdoutPart = previewStream(input.stdout, stdoutBudget);
  let stderrPart = previewStream(input.stderr, stderrBudget);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const usedBytes = Buffer.byteLength(stdoutPart, "utf8") + Buffer.byteLength(stderrPart, "utf8");
    if (usedBytes <= available) break;
    const excess = usedBytes - available;
    if (stdoutBudget > 0 && stderrBudget > 0) {
      stdoutBudget = Math.max(0, stdoutBudget - Math.ceil(excess / 2));
      stderrBudget = Math.max(0, stderrBudget - Math.floor(excess / 2));
    } else if (stdoutBudget > 0) {
      stdoutBudget = Math.max(0, stdoutBudget - excess);
    } else {
      stderrBudget = Math.max(0, stderrBudget - excess);
    }
    stdoutPart = previewStream(input.stdout, stdoutBudget);
    stderrPart = previewStream(input.stderr, stderrBudget);
  }

  return {
    stdout: stdoutPart,
    stderr: stderrPart,
    truncated: true,
  };
}

function bashTruncationMessage(uri?: string, stopped?: boolean): string {
  if (stopped)
    return uri
      ? `Bash output capture stopped before EOF. Partial output: ${uri}.`
      : "Bash output capture stopped before EOF.";
  if (!uri)
    return "Bash output was truncated and the complete output could not be retained. Re-run the command with narrower output if needed.";
  return `Bash output was truncated. Complete output: ${uri}. Use read with this URI and start: { "type": "offset", "offset": 0 }. Reuse the returned nextStart unchanged while more content remains.`;
}

export function withLimitedBashOutput(
  output: BashToolOutput,
  options: {
    maxOutputBytes: number;
    truncated?: boolean;
    captureStopped?: boolean;
    artifactUri?: string;
    originalStdoutBytes?: number;
    originalStderrBytes?: number;
  },
): BashToolOutput {
  const limited = limitBashOutput(
    { stdout: output.stdout, stderr: output.stderr },
    options.maxOutputBytes,
    { truncated: options.truncated },
  );
  if (!limited.truncated && !options.captureStopped) return output;

  const originalStdoutBytes =
    options.originalStdoutBytes ?? Buffer.byteLength(output.stdout, "utf8");
  const originalStderrBytes =
    options.originalStderrBytes ?? Buffer.byteLength(output.stderr, "utf8");
  const message = bashTruncationMessage(options.artifactUri, options.captureStopped);

  logger.info("tool.result.truncated", {
    toolName: "bash",
    outputKind: "stdout-stderr",
    originalBytes: originalStdoutBytes + originalStderrBytes,
    previewBytes:
      Buffer.byteLength(limited.stdout, "utf8") + Buffer.byteLength(limited.stderr, "utf8"),
    artifactStored: options.artifactUri !== undefined,
  });

  return {
    ...output,
    stdout: limited.stdout,
    stderr: limited.stderr,
    truncation: {
      ...(options.artifactUri ? { artifactUri: options.artifactUri } : {}),
      message,
      originalStdoutBytes,
      originalStderrBytes,
      previewBytes:
        Buffer.byteLength(limited.stdout, "utf8") + Buffer.byteLength(limited.stderr, "utf8"),
      completeOutputRetained: options.artifactUri !== undefined && !options.captureStopped,
    },
  };
}

async function persistTruncatedOutput(params: {
  artifacts?: ToolResultArtifactStore;
  outputConfig: CoreConfig["tools"]["output"];
  context?: { requestId: string; sessionId: string; requestClient: string };
  toolCallId?: string;
  literalSecrets: readonly string[];
  stdout: string;
  stderr: string;
  stdoutOverflowPath?: string;
  stderrOverflowPath?: string;
}): Promise<{ uri?: string }> {
  if (!params.artifacts || !params.context || !params.toolCallId) return {};
  const artifacts = params.artifacts;
  const context = params.context;
  const toolCallId = params.toolCallId;
  const source = createBashArtifactSource({
    requestId: context.requestId,
    toolCallId,
    literalSecrets: params.literalSecrets,
    stdout: params.stdout,
    stderr: params.stderr,
    stdoutOverflowPath: params.stdoutOverflowPath,
    stderrOverflowPath: params.stderrOverflowPath,
  });
  const created = (
    await Result.tryPromise({
      try: () =>
        artifacts.createFromStream({
          sessionId: context.sessionId,
          requestId: context.requestId,
          toolCallId,
          toolName: "bash",
          source,
          ttlMs: params.outputConfig.artifactTtlMs,
          maxBytesPerSession: params.outputConfig.artifactMaxBytesPerSession,
        }),
      catch: captureRuntimeError,
    })
  ).mapError((captured) =>
    projectCapturedRuntimeError(captured, "Opaque Bash artifact persistence failure"),
  );
  if (created.isErr()) {
    const cause = preserveToolPanic(created.error);
    logger.warn("tool.artifact.write_failed", {
      toolName: "bash",
      ...formatTaggedErrorForLog(
        new BashAdapterError({
          cause,
          message: "Failed to persist Bash output artifact",
        }),
      ),
    });
    return {};
  }
  const artifact = created.value;
  if (artifact.isErr()) {
    logger.warn("tool.artifact.write_failed", {
      toolName: "bash",
      ...formatTaggedErrorForLog(artifact.error),
    });
    return {};
  }
  return { uri: artifact.value.uri };
}

type BashPlace = {
  readonly target: CommandTarget;
  /** The working directory on the target. */
  readonly cwd: string;
  readonly displayCwd: string;
};

type BashCommand = {
  readonly spec: CommandSpec;
  readonly literalSecrets: readonly string[];
};

type BashRunContext = {
  readonly context?: {
    readonly requestId: string;
    readonly requestDeliveryId?: string;
    readonly sessionId: string;
    readonly requestClient: string;
    readonly currentTurnUserId?: string;
  };
  readonly toolCallId?: string;
  readonly controlCapability?: string;
  readonly subagentProfile?: string;
};

export function resolveBashPlace(cwd: string | undefined): BashPlace {
  const parsed = parseSshCwdTarget(cwd);
  if (parsed.kind === "ssh") {
    return {
      target: { kind: "ssh", host: parsed.host },
      cwd: parsed.cwd,
      displayCwd: `${parsed.host}:${parsed.cwd}`,
    };
  }
  const resolved = path.resolve(expandTilde(parsed.cwd ?? "."));
  return { target: LOCAL_TARGET, cwd: resolved, displayCwd: resolved };
}

function blockUnsafeCommand(
  command: string,
  { target, cwd }: BashPlace,
): BashToolOutput | undefined {
  const blocked = analyzeBashCommand(command, {
    cwd: target.kind === "ssh" ? toBashSafetyCwdForRemote(cwd) : cwd,
    onOtherHost: target.kind === "ssh",
    // Core cannot tell whether an absolute path is in the remote home, unless both homes are the same.
    remoteHome: target.kind === "ssh" && cwd.startsWith("~") ? REMOTE_HOME_PLACEHOLDER : undefined,
    protectedPaths: target.kind === "local" ? [path.resolve(env.dataDir, "secret")] : undefined,
  });
  if (!blocked) return undefined;
  return {
    stdout: "",
    stderr: formatBlockedMessage({
      reason: blocked.reason,
      hint: blocked.hint,
      command,
      segment: blocked.segment,
      redact: redactSecrets,
    }),
    exitCode: -1,
    executionError: {
      type: "blocked",
      code: blocked.code,
      reason: blocked.reason,
      hint: blocked.hint,
      ...(blocked.segment ? { segment: redactSecrets(blocked.segment) } : {}),
    },
  };
}

/** Which call runs the command. None of it grants access. */
function describeRunInEnv(run: BashRunContext, cwd: string): CommandSpec["env"] {
  return {
    LILAC_REQUEST_ID: run.context?.requestId,
    LILAC_REQUEST_DELIVERY_ID: run.context?.requestDeliveryId,
    LILAC_SESSION_ID: run.context?.sessionId,
    LILAC_REQUEST_CLIENT: run.context?.requestClient,
    LILAC_CURRENT_TURN_USER_ID: run.context?.currentTurnUserId,
    LILAC_CWD: cwd,
    LILAC_TOOL_CALL_ID: run.toolCallId,
    LILAC_SUBAGENT_PROFILE: run.subagentProfile,
  };
}

/** Core's own environment and credentials stay on Core's host. */
async function buildBashCommand(params: {
  readonly command: string;
  readonly localArgs: readonly string[];
  readonly place: BashPlace;
  readonly providedEnv: Record<string, string>;
  readonly vcsEnv: Record<string, string>;
  readonly run: BashRunContext;
}): Promise<BashCommand> {
  const { command, place, providedEnv, run } = params;
  const toolEnv = await loadToolEnv(env.dataDir);
  const requestedSecrets = await useRequestedSecrets(env.dataDir, command);
  const literalSecrets = [
    ...Object.values(toolEnv),
    ...requestedSecrets,
    ...Object.entries(providedEnv)
      .filter(([name]) => name.includes("TOKEN"))
      .map(([, value]) => value),
  ].map(stripAnsiEscapeSequences);
  const runEnv = describeRunInEnv(run, place.cwd);
  if (place.target.kind === "ssh") {
    return {
      literalSecrets,
      spec: remoteCommandSpec({
        command,
        cwd: place.cwd,
        env: runEnv,
        files: await requestedSecretFiles(env.dataDir, command),
      }),
    };
  }

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...toolEnv,
    ...providedEnv,
    ...params.vcsEnv,
    ...runEnv,
    LILAC_CONTROL_CAPABILITY: run.controlCapability,
    NO_COLOR: "1",
  };
  delete childEnv.FORCE_COLOR;
  return {
    literalSecrets,
    spec: {
      args: params.localArgs,
      cwd: place.cwd,
      env: childEnv,
      inheritEnv: false,
      killTree: false,
    },
  };
}

function buildLocalSpawnArgs(command: string, stdinMode: BashStdinMode): string[] {
  if (stdinMode === "eof") {
    return ["bash", "-c", command];
  }

  return ["bash", "-c", `exec 0>/dev/null; ${command}`];
}

// One argument of a Linux process has room for 128 KiB, and its terminating zero byte needs one.
const MAX_LINUX_ARGUMENT_BYTES = 128 * 1024 - 1;

function describeOversizedCommand(args: readonly string[]): string | undefined {
  if (process.platform !== "linux") return undefined;
  const bytes = Math.max(...args.map((arg) => Buffer.byteLength(arg, "utf8")));
  if (bytes <= MAX_LINUX_ARGUMENT_BYTES) return undefined;
  return `The command is too large to start: it has ${bytes} bytes, and the limit is ${MAX_LINUX_ARGUMENT_BYTES} bytes (128 KiB). Write the script or its data to a file first, then run a short command that uses the file.`;
}

export type BackgroundBashLaunch =
  | { readonly kind: "blocked"; readonly output: BashToolOutput }
  | { readonly kind: "unsupported"; readonly message: string }
  | { readonly kind: "ready"; readonly launch: JobProcessLaunch };

export async function prepareBackgroundBashLaunch(
  {
    command,
    cwd,
    stdinMode,
    dangerouslyAllow,
  }: Pick<BashToolInput, "command" | "cwd" | "stdinMode" | "dangerouslyAllow">,
  {
    environmentProvider,
    context,
    toolCallId,
    controlCapability,
    subagentProfile,
  }: {
    environmentProvider: BashEnvironmentProvider;
    context: {
      requestId: string;
      requestDeliveryId?: string;
      sessionId: string;
      requestClient: string;
      currentTurnUserId?: string;
    };
    toolCallId: string;
    controlCapability?: string;
    subagentProfile?: string;
  },
): Promise<BackgroundBashLaunch> {
  const place = resolveBashPlace(cwd);
  const localArgs = buildLocalSpawnArgs(command, stdinMode ?? DEFAULT_BASH_STDIN_MODE);
  const oversized = place.target.kind === "local" ? describeOversizedCommand(localArgs) : undefined;
  if (oversized) return { kind: "unsupported", message: oversized };
  const blocked = dangerouslyAllow ? undefined : blockUnsafeCommand(command, place);
  if (blocked) return { kind: "blocked", output: blocked };
  const { spec, literalSecrets } = await buildBashCommand({
    command,
    localArgs,
    place,
    providedEnv: await environmentProvider({ dataDir: env.dataDir }),
    vcsEnv: resolveVcsEnv({ dataDir: env.dataDir }),
    run: { context, toolCallId, controlCapability, subagentProfile },
  });
  return {
    kind: "ready",
    launch: {
      kind: "process",
      target: place.target,
      spec,
      cwd: place.displayCwd,
      literalSecrets,
      redactedCommand: redactSecrets(command),
    },
  };
}

/** Moves a command that takes long to a background job. */
export type BashDetachment = {
  readonly afterMs: number;
  readonly candidate: Pick<JobCandidate, "output" | "prepare" | "discard">;
  /** Null when the command has to stay in the foreground. */
  readonly adopt: (
    process: JobProcess,
    startedAt: number,
  ) => { readonly report: () => Promise<BashToolOutput> } | null;
};

type BashCapture = readonly [
  stdout: PromiseSettledResult<SanitizedStreamTextResult>,
  stderr: PromiseSettledResult<SanitizedStreamTextResult>,
  exit: PromiseSettledResult<ProcessExit>,
];

function describeCapture(capture: BashCapture): JobCaptureOutcome {
  const [stdout, stderr] = capture;
  const reasons = capture.flatMap((settled) =>
    settled.status === "rejected" ? [settled.reason] : [],
  );
  const panic = reasons.find(isPanic);
  if (panic) return { kind: "panic", panic };
  for (const reason of reasons) {
    logBashWarn("bash output capture failed after the move", formatBashStreamFailureForLog(reason));
  }
  const wasStopped = [stdout, stderr].some(
    (stream) => stream.status === "fulfilled" && stream.value.wasStopped,
  );
  return { kind: reasons.length > 0 || wasStopped ? "incomplete" : "complete" };
}

function describeFailedRun(
  target: CommandTarget,
  stdout: BashCapture[0],
  stderr: BashCapture[1],
  exit: ProcessExit | undefined,
  command: RunnerProcess,
):
  | {
      readonly log: string;
      readonly fields: BashLogFields;
      readonly error: Extract<BashExecutionError, { type: "exception" }>;
    }
  | undefined {
  if (exit?.lost || command.outputLost) {
    return {
      log: "bash connection lost",
      fields: target.kind === "ssh" ? { sshHost: target.host } : {},
      error: {
        type: "exception",
        code: "connection_lost",
        phase: "unknown",
        message: describeUnreportedEnd(target, command),
      },
    };
  }
  if (stdout.status === "rejected") {
    return {
      log: "bash stdout read failed",
      fields: formatBashStreamFailureForLog(stdout.reason),
      error: {
        type: "exception",
        code: "stdout_read_failed",
        phase: "stdout",
        message: "Bash stdout read failed",
      },
    };
  }
  if (stderr.status === "rejected") {
    return {
      log: "bash stderr read failed",
      fields: formatBashStreamFailureForLog(stderr.reason),
      error: {
        type: "exception",
        code: "stderr_read_failed",
        phase: "stderr",
        message: "Bash stderr read failed",
      },
    };
  }
  return undefined;
}

export async function executeBash(
  { command, cwd, timeoutMs, stdinMode, dangerouslyAllow }: BashToolInput,
  {
    environmentProvider,
    context,
    abortSignal,
    toolCallId,
    artifacts,
    outputConfig = {
      maxPreviewBytes: DEFAULT_MAX_BASH_OUTPUT_BYTES,
      artifactTtlMs: 7 * 24 * 60 * 60 * 1000,
      artifactMaxBytesPerSession: 50 * 1024 * 1024,
    },
    onActivity,
    controlCapability,
    subagentProfile,
    spillFileOperations = DEFAULT_SPILL_FILE_OPERATIONS,
    detachment,
  }: {
    environmentProvider: BashEnvironmentProvider;
    context?: {
      requestId: string;
      requestDeliveryId?: string;
      sessionId: string;
      requestClient: string;
      currentTurnUserId?: string;
    };
    abortSignal?: AbortSignal;
    toolCallId?: string;
    artifacts?: ToolResultArtifactStore;
    outputConfig?: CoreConfig["tools"]["output"];
    onActivity?: () => void;
    controlCapability?: string;
    subagentProfile?: string;
    spillFileOperations?: BashSpillFileOperations;
    detachment?: BashDetachment;
  },
): Promise<BashToolOutput> {
  const place = resolveBashPlace(cwd);
  const { target } = place;
  const redactedCommand = redactSecrets(command);
  const effectiveStdinMode = stdinMode ?? DEFAULT_BASH_STDIN_MODE;
  const startedAt = Date.now();
  const truncatedOutputPaths = await buildTruncatedOutputPaths({
    requestId: context?.requestId,
    toolCallId,
  });

  logger.info("bash exec", {
    command: redactedCommand,
    cwd: place.displayCwd,
    target: target.kind,
    ...(target.kind === "ssh" ? { sshHost: target.host, remoteCwd: place.cwd } : {}),
    timeoutMs,
    noOutputTimeoutMs: BASH_NO_OUTPUT_TIMEOUT_MS,
    stdinMode: effectiveStdinMode,
    dangerouslyAllow: dangerouslyAllow === true,
    requestId: context?.requestId,
    sessionId: context?.sessionId,
    requestClient: context?.requestClient,
    toolCallId,
  });

  const localArgs = buildLocalSpawnArgs(command, effectiveStdinMode);
  const oversized = target.kind === "local" ? describeOversizedCommand(localArgs) : undefined;
  if (oversized) {
    logger.warn("bash command too large", {
      commandBytes: Buffer.byteLength(command, "utf8"),
      requestId: context?.requestId,
      toolCallId,
    });
    return {
      stdout: "",
      stderr: "",
      exitCode: -1,
      executionError: {
        type: "exception",
        code: "spawn_failed",
        phase: "spawn",
        message: oversized,
        cwd: place.cwd,
      },
    };
  }

  const blocked = dangerouslyAllow ? undefined : blockUnsafeCommand(command, place);
  if (blocked) {
    logger.warn("bash blocked", {
      ...(blocked.executionError?.type === "blocked"
        ? { reason: blocked.executionError.reason, segment: blocked.executionError.segment }
        : {}),
      requestId: context?.requestId,
      toolCallId,
    });
    return blocked;
  }

  const providedEnv = await environmentProvider({ dataDir: env.dataDir });
  const vcsEnv = resolveVcsEnv({ dataDir: env.dataDir });

  const controller = new AbortController();
  let termination: BashTermination | undefined;

  let child: RunnerProcess | null = null;

  const HANDOFF_AFTER_EXIT_MS = 2000;
  const outputStop = new AbortController();
  const outputStillOpen = Promise.withResolvers<void>();
  let isDetached = false;
  let handoffTimer: ReturnType<typeof setTimeout> | null = null;

  const terminate = (
    reason:
      | { type: "aborted" }
      | { type: "timeout"; timeoutKind: "no_output" | "wall_clock"; timeoutMs: number },
  ) => {
    if (termination) return;
    termination = reason;
    controller.abort();
    if (child) stopCommand(child, () => outputStop.abort());
  };

  let abortListener: (() => void) | null = null;
  if (abortSignal) {
    const onAbort = () => terminate({ type: "aborted" });
    if (abortSignal.aborted) {
      onAbort();
    } else {
      abortSignal.addEventListener("abort", onAbort, { once: true });
      abortListener = () => abortSignal.removeEventListener("abort", onAbort);
    }
  }

  let noOutputTimer: ReturnType<typeof setTimeout> | null = null;
  let wallClockTimer: ReturnType<typeof setTimeout> | null = null;
  const resetNoOutputTimer = () => {
    if (termination) return;
    if (noOutputTimer) clearTimeout(noOutputTimer);
    noOutputTimer = setTimeout(
      () =>
        terminate({
          type: "timeout",
          timeoutKind: "no_output",
          timeoutMs: BASH_NO_OUTPUT_TIMEOUT_MS,
        }),
      BASH_NO_OUTPUT_TIMEOUT_MS,
    );
  };
  if (timeoutMs !== undefined) {
    wallClockTimer = setTimeout(
      () => terminate({ type: "timeout", timeoutKind: "wall_clock", timeoutMs }),
      timeoutMs,
    );
  }
  const handoff = new AbortController();
  const handoffFor = (source: "stdout" | "stderr") =>
    detachment && {
      signal: handoff.signal,
      onText: (text: string) => detachment.candidate.output.append(source, text),
    };
  const onRawOutput = () => {
    if (isDetached) return;
    resetNoOutputTimer();
    onActivity?.();
  };
  const stopWatchingExecution = () => {
    if (noOutputTimer) {
      clearTimeout(noOutputTimer);
      noOutputTimer = null;
    }
    if (wallClockTimer) {
      clearTimeout(wallClockTimer);
      wallClockTimer = null;
    }
    if (handoffTimer) {
      clearTimeout(handoffTimer);
      handoffTimer = null;
    }
    abortListener?.();
    abortListener = null;
  };

  const detachWhenSlow = async (command: RunnerProcess, captured: Promise<BashCapture>) => {
    if (!detachment) return null;
    const spawnedAt = Date.now();
    let complete = false;
    void captured.then(() => {
      complete = true;
    });
    const slow = Promise.withResolvers<void>();
    const timer = setTimeout(() => slow.resolve(), detachment.afterMs);
    await Promise.race([captured, outputStillOpen.promise, slow.promise]);
    clearTimeout(timer);
    if (complete || termination || !(await detachment.candidate.prepare())) return null;
    if (complete || termination) return null;
    const adopted = detachment.adopt(
      {
        command,
        isRemote: target.kind === "ssh",
        outputEnded: captured.then(describeCapture),
        stopCapture: () => outputStop.abort(),
      },
      spawnedAt,
    );
    if (!adopted) return null;
    isDetached = true;
    stopWatchingExecution();
    handoff.abort();
    return adopted;
  };

  const limitOutput = async (
    stdout: CapturedBashStream,
    stderr: CapturedBashStream,
    literalSecrets: readonly string[],
  ) => {
    const stdoutTextBytes = Buffer.byteLength(stdout.text, "utf8");
    const stderrTextBytes = Buffer.byteLength(stderr.text, "utf8");
    const limitOptions = {
      captureStopped: stdout.wasStopped || stderr.wasStopped || child?.outputLost === true,
      truncated:
        stdout.capped ||
        stderr.capped ||
        stdoutTextBytes + stderrTextBytes > outputConfig.maxPreviewBytes,
      maxOutputBytes: outputConfig.maxPreviewBytes,
      originalStdoutBytes: stdoutTextBytes,
      originalStderrBytes: stderrTextBytes,
      artifactUri: undefined,
    };
    if (!limitOptions.truncated) {
      return { stdout: stdout.text, stderr: stderr.text, limitOptions };
    }

    const [originalStdoutBytes, originalStderrBytes] = await Promise.all([
      stdout.totalBytes ?? overflowStreamBytes(stdout.text, stdout.overflowPath),
      stderr.totalBytes ?? overflowStreamBytes(stderr.text, stderr.overflowPath),
    ]);
    const budgets = allocateStreamPreviewBytes({
      stdoutBytes: originalStdoutBytes,
      stderrBytes: originalStderrBytes,
      maxBytes: outputConfig.maxPreviewBytes,
    });
    const [stdoutPreview, stderrPreview] = await Promise.all([
      buildOverflowStreamPreview({
        captured: stdout.text,
        overflowPath: stdout.overflowPath,
        maxBytes: budgets.stdout,
        literalSecrets,
      }),
      buildOverflowStreamPreview({
        captured: stderr.text,
        overflowPath: stderr.overflowPath,
        maxBytes: budgets.stderr,
        literalSecrets,
      }),
    ]);
    const spillIncomplete =
      (stdout.capped && !stdout.overflowPath) || (stderr.capped && !stderr.overflowPath);
    const persistedOutput = spillIncomplete
      ? {}
      : await persistTruncatedOutput({
          artifacts,
          outputConfig,
          context,
          toolCallId,
          literalSecrets,
          stdout: stdout.text,
          stderr: stderr.text,
          stdoutOverflowPath: stdout.overflowPath,
          stderrOverflowPath: stderr.overflowPath,
        });
    return {
      stdout: stdoutPreview,
      stderr: stderrPreview,
      limitOptions: {
        ...limitOptions,
        originalStdoutBytes,
        originalStderrBytes,
        artifactUri: persistedOutput.uri,
      },
    };
  };
  type LimitedOutput = Awaited<ReturnType<typeof limitOutput>>;

  const finishTerminated = (
    ended: BashTermination,
    { stdout, stderr, limitOptions }: LimitedOutput,
    run: { exitCode: number; durationMs: number; signal: string },
  ): BashToolOutput => {
    const { exitCode, signal } = run;
    const logFields = {
      ...run,
      stdoutBytes: limitOptions.originalStdoutBytes,
      stderrBytes: limitOptions.originalStderrBytes,
      requestId: context?.requestId,
      toolCallId,
    };
    if (ended.type === "aborted") {
      logBashWarn("bash aborted", { timeoutMs, ...logFields });
      return withLimitedBashOutput(
        {
          stdout,
          stderr,
          exitCode,
          executionError: { type: "aborted", code: "execution_cancelled", signal },
        },
        limitOptions,
      );
    }

    const { timeoutKind } = ended;
    logBashWarn("bash timeout", { timeoutMs: ended.timeoutMs, timeoutKind, ...logFields });
    return withLimitedBashOutput(
      {
        stdout,
        stderr,
        exitCode,
        executionError: {
          type: "timeout",
          code: timeoutKind === "no_output" ? "no_output_timeout" : "wall_clock_timeout",
          timeoutMs: ended.timeoutMs,
          timeoutKind,
          signal,
        },
      },
      limitOptions,
    );
  };

  const finishCompleted = (
    { stdout, stderr, limitOptions }: LimitedOutput,
    run: {
      exitCode: number;
      durationMs: number;
      stdoutChars: number;
      stderrChars: number;
      stdoutTotalChars?: number;
      stderrTotalChars?: number;
      stdoutCapped: boolean;
      stderrCapped: boolean;
    },
  ): BashToolOutput => {
    const { exitCode, durationMs } = run;
    if (limitOptions.truncated) {
      logBashWarn("bash output truncated", {
        ...run,
        stdoutBytes: limitOptions.originalStdoutBytes,
        stderrBytes: limitOptions.originalStderrBytes,
        artifactUri: limitOptions.artifactUri,
        requestId: context?.requestId,
        toolCallId,
      });
    }

    const logFields = {
      exitCode,
      durationMs,
      stdoutBytes: limitOptions.originalStdoutBytes,
      stderrBytes: limitOptions.originalStderrBytes,
      requestId: context?.requestId,
      toolCallId,
    };
    if (exitCode === 0) logBashInfo("bash done", logFields);
    else logBashWarn("bash done (non-zero exit)", logFields);

    return withLimitedBashOutput({ stdout, stderr, exitCode }, limitOptions);
  };

  const runExecution = async (): Promise<ResultType<BashToolOutput, BashAdapterError>> => {
    resetNoOutputTimer();
    // A login shell would source /etc/profile (and friends), which can clobber PATH and diverge from
    // the process environment we want the tool to inherit.
    const { spec, literalSecrets } = await buildBashCommand({
      command,
      localArgs,
      place,
      providedEnv,
      vcsEnv,
      run: { context, toolCallId, controlCapability, subagentProfile },
    });
    const started = await runnerFor(target).spawn(spec, controller.signal);
    if (started.isErr()) {
      return Result.err(
        new BashAdapterError({
          cause: started.error,
          executionError: toStartError(place, started.error),
          message: "Bash execution failed",
        }),
      );
    }
    child = started.value;
    // The call can end between the start and this line.
    if (termination) stopCommand(child, () => outputStop.abort());

    const captured = Promise.allSettled([
      readSanitizedStreamTextCapped(child.stdout, outputConfig.maxPreviewBytes, {
        overflowFilePath: truncatedOutputPaths.stdoutOverflowPath,
        literalSecrets,
        onActivity: onRawOutput,
        stopSignal: outputStop.signal,
        handoff: handoffFor("stdout"),
      }),
      readSanitizedStreamTextCapped(child.stderr, outputConfig.maxPreviewBytes, {
        overflowFilePath: truncatedOutputPaths.stderrOverflowPath,
        literalSecrets,
        onActivity: onRawOutput,
        stopSignal: outputStop.signal,
        handoff: handoffFor("stderr"),
      }),
      child.exited.finally(() => {
        if (!detachment || isDetached || termination) return;
        handoffTimer = setTimeout(() => {
          outputStillOpen.resolve();
        }, HANDOFF_AFTER_EXIT_MS);
        handoffTimer.unref?.();
      }),
    ]);
    const detached = await detachWhenSlow(child, captured);
    if (detached) return Result.ok(await detached.report());
    const [stdoutResult, stderrResult, exitResult] = await captured;
    stopWatchingExecution();
    if (!termination) child.release();
    if (stdoutResult.status === "rejected" && isPanic(stdoutResult.reason)) {
      preserveToolPanic(stdoutResult.reason);
    }
    if (stderrResult.status === "rejected" && isPanic(stderrResult.reason)) {
      preserveToolPanic(stderrResult.reason);
    }
    if (exitResult.status === "rejected" && isPanic(exitResult.reason)) {
      preserveToolPanic(exitResult.reason);
    }

    const stdoutCapture = stdoutResult.status === "fulfilled" ? stdoutResult.value : undefined;
    const stderrCapture = stderrResult.status === "fulfilled" ? stderrResult.value : undefined;
    const stdout = stdoutCapture?.text ?? "";
    const stderr = stderrCapture?.text ?? "";
    const exit = exitResult.status === "fulfilled" ? exitResult.value : undefined;
    const exitCode = exit?.exitCode ?? -1;
    const durationMs = Date.now() - startedAt;
    const output = await limitOutput(
      {
        text: redactSecrets(stdout),
        capped: stdoutCapture?.capped ?? false,
        wasStopped: stdoutCapture?.wasStopped,
        overflowPath: stdoutCapture?.overflowFilePath,
        totalBytes: stdoutCapture?.totalBytes,
      },
      {
        text: redactSecrets(stderr),
        capped: stderrCapture?.capped ?? false,
        wasStopped: stderrCapture?.wasStopped,
        overflowPath: stderrCapture?.overflowFilePath,
        totalBytes: stderrCapture?.totalBytes,
      },
      literalSecrets,
    );

    // A stop counts only when the host reported the end of the command.
    if (termination && !exit?.lost) {
      return Result.ok(
        finishTerminated(termination, output, {
          exitCode,
          durationMs,
          signal: exit?.signal ?? DEFAULT_KILL_SIGNAL,
        }),
      );
    }

    const failed = describeFailedRun(target, stdoutResult, stderrResult, exit, child);
    if (failed) {
      logBashError(failed.log, {
        durationMs,
        requestId: context?.requestId,
        toolCallId,
        ...failed.fields,
      });
      return Result.ok(
        withLimitedBashOutput(
          {
            stdout: output.stdout,
            stderr: output.stderr,
            exitCode: -1,
            executionError: failed.error,
          },
          output.limitOptions,
        ),
      );
    }

    return Result.ok(
      finishCompleted(output, {
        exitCode,
        durationMs,
        stdoutChars: stdout.length,
        stderrChars: stderr.length,
        stdoutTotalChars: stdoutCapture?.totalChars,
        stderrTotalChars: stderrCapture?.totalChars,
        stdoutCapped: stdoutCapture?.capped ?? false,
        stderrCapped: stderrCapture?.capped ?? false,
      }),
    );
  };
  const executed = await settleBashExecution(runExecution);
  const cleanup = await cleanupBashSpills(
    [truncatedOutputPaths.stdoutOverflowPath, truncatedOutputPaths.stderrOverflowPath],
    spillFileOperations,
  );
  stopWatchingExecution();
  if (!isDetached) await detachment?.candidate.discard();

  const executionFailure = executed.match({ ok: () => null, err: (error) => error });
  const cleanupFailure = cleanup.match({ ok: () => null, err: (error) => error });
  if (executionFailure && isPanic(executionFailure)) preserveToolPanic(executionFailure);
  if (cleanupFailure && isPanic(cleanupFailure)) preserveToolPanic(cleanupFailure);

  if (executionFailure) {
    const durationMs = Date.now() - startedAt;
    const startError = executionFailure.executionError;
    // Nobody knows whether a command ran whose cancellation the host did not confirm.
    const isUnconfirmed = startError?.type === "exception" && startError.code === "connection_lost";
    const executionError: BashExecutionError =
      termination && !isUnconfirmed
        ? toTerminatedError(termination)
        : (executionFailure.executionError ?? {
            type: "exception",
            code: "spawn_failed",
            phase: "spawn",
            message: "Bash process could not be started",
            ...(executionFailure.errno ? { errno: executionFailure.errno } : {}),
            cwd: place.cwd,
          });
    if (cleanupFailure) {
      const executionMessage =
        executionError.type === "exception" ? executionError.message : "Bash execution failed";
      const combined = new OperationAndCleanupFailed({
        message: "Bash execution failed and temporary output cleanup also failed",
      });
      logger.error("bash spawn and cleanup failed", {
        durationMs,
        requestId: context?.requestId,
        toolCallId,
        ...formatTaggedErrorForLog(combined),
      });
      return {
        stdout: "",
        stderr: `${executionMessage}. Bash temporary output cleanup failed.`,
        exitCode: -1,
        executionError,
      };
    }

    logger.error("bash spawn failed", {
      durationMs,
      requestId: context?.requestId,
      toolCallId,
      ...formatTaggedErrorForLog(executionFailure),
    });

    return {
      stdout: "",
      stderr: "",
      exitCode: -1,
      executionError,
    };
  }
  const output = adaptToolResultToHost(executed);
  if (cleanupFailure) {
    return surfaceBashCleanupFailure(output, cleanupFailure);
  }
  return output;
}
