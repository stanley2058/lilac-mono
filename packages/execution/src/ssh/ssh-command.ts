import { createLogger, formatTaggedErrorForLog } from "@stanley2058/lilac-utils";
import { Result, TaggedError, type Result as ResultType } from "better-result";

import {
  captureToolOperation,
  captureToolPromise,
} from "@stanley2058/lilac-utils/tool-result-adapters";

const DEFAULT_CONNECT_TIMEOUT_SECS = 10;
const HARD_KILL_DELAY_MS = 2000;
const OUTPUT_DRAIN_AFTER_TERMINATION_MS = 2000;
const logger = createLogger({ module: "ssh-command" });

export class SshProcessSignalError extends TaggedError("SshProcessSignalError")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

export class SshProcessCleanupError extends TaggedError("SshProcessCleanupError")<{
  readonly message: string;
}> {}

export class SshCommandError extends TaggedError("SshCommandError")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

export type SshCommandOutcome = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly timedOut: boolean;
};

/**
 * Each connection is its own, because a shared one that stalls also blocks the attempt to replace
 * it. Core needs few of them: one runner session serves every call for a host.
 */
export function buildSshArgs(host: string, remoteArgs: readonly string[]): string[] {
  return [
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ForwardAgent=no",
    "-o",
    `ConnectTimeout=${DEFAULT_CONNECT_TIMEOUT_SECS}`,
    "-o",
    "LogLevel=ERROR",
    host,
    ...remoteArgs,
  ];
}

export function buildSshChildEnv(): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
  };

  delete childEnv.FORCE_COLOR;
  childEnv.NO_COLOR = "1";

  return childEnv;
}

function signalSshProcess(
  pid: number,
  signal: "SIGTERM" | "SIGKILL",
  target: "group" | "process",
): ResultType<void, SshProcessSignalError> {
  const signalPid = target === "group" ? -pid : pid;
  return captureToolOperation({
    run: () => {
      process.kill(signalPid, signal);
    },
    fallback: `Opaque SSH ${target} signal failure`,
    mapError: (cause) =>
      new SshProcessSignalError({
        cause,
        message: `Failed to signal SSH ${target}`,
      }),
  });
}

function killProcessGroupBestEffort(
  pid: number,
  signal: "SIGTERM" | "SIGKILL",
): ResultType<void, SshProcessCleanupError> {
  const failures: SshProcessSignalError[] = [];
  const group = signalSshProcess(pid, signal, "group");
  group.match({ ok: () => undefined, err: (error) => failures.push(error) });
  const processResult = signalSshProcess(pid, signal, "process");
  processResult.match({ ok: () => undefined, err: (error) => failures.push(error) });
  if (failures.length === 0) return Result.ok();
  return Result.err(
    new SshProcessCleanupError({
      message: `Failed to fully signal SSH process group with ${signal}`,
    }),
  );
}

function observeBestEffortProcessCleanup(cleanup: ResultType<void, SshProcessCleanupError>): void {
  cleanup.match({
    ok: () => undefined,
    err: (error) =>
      logger.debug("SSH process-group cleanup incomplete", formatTaggedErrorForLog(error)),
  });
}

function spawnSshCommand(
  args: readonly string[],
  stdin: Blob,
): ResultType<ReturnType<typeof Bun.spawn>, SshCommandError> {
  return captureToolOperation({
    run: () =>
      Bun.spawn(["ssh", ...args], {
        stdin,
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
        env: buildSshChildEnv(),
      }),
    fallback: "Opaque SSH spawn failure",
    mapError: (cause) => new SshCommandError({ cause, message: "Failed to start ssh" }),
  });
}

function cancelOutputReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  void captureToolPromise({
    run: () => reader.cancel(),
    fallback: "Opaque SSH output cancellation failure",
    mapError: (cause) =>
      new SshCommandError({
        cause,
        message: "Failed to cancel ssh output",
      }),
  }).then((cancelled) =>
    cancelled.match({
      ok: () => undefined,
      err: (error) =>
        logger.debug("SSH output cancellation failed", formatTaggedErrorForLog(error)),
    }),
  );
}

async function readOutputText(
  stream: ReadableStream<Uint8Array>,
  stop: AbortSignal,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  // A cancelled reader resolves its pending read as done, so the text read so far is returned.
  const onStop = () => cancelOutputReader(reader);
  if (stop.aborted) onStop();
  stop.addEventListener("abort", onStop, { once: true });
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  stop.removeEventListener("abort", onStop);
  return text + decoder.decode();
}

function readCommandOutput(
  stream: ReadableStream<Uint8Array> | number | undefined,
  stop: AbortSignal,
): Promise<ResultType<string, SshCommandError>> {
  return captureToolPromise({
    run: async () => (stream instanceof ReadableStream ? await readOutputText(stream, stop) : ""),
    fallback: "Opaque SSH output read failure",
    mapError: (cause) =>
      new SshCommandError({
        cause,
        message: "Failed to read ssh output",
      }),
  });
}

function waitForCommandExit(exit: Promise<number>): Promise<ResultType<number, SshCommandError>> {
  return captureToolPromise({
    run: () => exit,
    fallback: "Opaque SSH exit wait failure",
    mapError: (cause) => new SshCommandError({ cause, message: "Failed to wait for ssh" }),
  });
}

/** For runner deployment, where outputs are a few lines. */
export async function runSshCommand(params: {
  readonly host: string;
  readonly remoteArgs: readonly string[];
  readonly stdin: Blob;
  readonly timeoutMs: number;
}): Promise<ResultType<SshCommandOutcome, SshCommandError>> {
  const args = buildSshArgs(params.host, params.remoteArgs);
  const spawned = spawnSshCommand(args, params.stdin);
  if (spawned.isErr()) return Result.err(spawned.error);
  const child = spawned.value;

  let timedOut = false;
  let hardKill: ReturnType<typeof setTimeout> | undefined;
  let exited = false;
  let drain: ReturnType<typeof setTimeout> | undefined;
  const outputStop = new AbortController();
  // A helper such as a proxy command can hold a killed client's output open.
  const scheduleOutputStop = () => {
    if (!timedOut || !exited || drain) return;
    drain = setTimeout(() => outputStop.abort(), OUTPUT_DRAIN_AFTER_TERMINATION_MS);
    drain.unref?.();
  };
  const terminate = () => {
    timedOut = true;
    scheduleOutputStop();
    observeBestEffortProcessCleanup(killProcessGroupBestEffort(child.pid, "SIGTERM"));
    hardKill = setTimeout(
      () => observeBestEffortProcessCleanup(killProcessGroupBestEffort(child.pid, "SIGKILL")),
      HARD_KILL_DELAY_MS,
    );
    hardKill.unref?.();
  };
  const timer = setTimeout(terminate, params.timeoutMs);
  timer.unref?.();

  const [stdout, stderr, exit] = await Promise.all([
    readCommandOutput(child.stdout, outputStop.signal),
    readCommandOutput(child.stderr, outputStop.signal),
    waitForCommandExit(child.exited).then((result) => {
      exited = true;
      scheduleOutputStop();
      return result;
    }),
  ]);
  clearTimeout(timer);
  if (drain) clearTimeout(drain);

  return Result.all([stdout, stderr, exit]).map(([stdoutText, stderrText, exitCode]) => ({
    stdout: stdoutText,
    stderr: stderrText,
    exitCode,
    timedOut,
  }));
}
