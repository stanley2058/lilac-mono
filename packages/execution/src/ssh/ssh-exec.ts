import { normalizeRemoteCwd } from "./ssh-cwd";

import { createLogger, formatTaggedErrorForLog } from "@stanley2058/lilac-utils";
import { Result, TaggedError, type Result as ResultType } from "better-result";

import {
  readSanitizedStreamTextCappedResult,
  type BashOutputReadError,
  type BashOutputSanitizer,
  type SanitizedStreamTextResult,
} from "../bash-output-sanitizer";
import {
  invalidateRemoteRunner,
  REMOTE_RUNNER_MISSING_MARKER,
  resolveRemoteRunner,
  type RemoteRunnerDeployFailure,
  type RemoteRunnerDeployment,
} from "./remote-runner-deploy";
import {
  buildSshArgs,
  buildSshChildEnv,
  killProcessGroupBestEffort,
  observeBestEffortProcessCleanup,
  waitForCommandExit,
} from "./ssh-command";
import { requireConfiguredSshHost, requireConfiguredSshHostResult } from "./ssh-config";
import { captureToolOperation } from "@stanley2058/lilac-utils/tool-result-adapters";

const logger = createLogger({ module: "ssh-exec" });

export type SshExecResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
  capped: { stdout: boolean; stderr: boolean };
  overflowPaths: { stdout?: string; stderr?: string };
  errors?: { stdoutRead?: string; stderrRead?: string; exitRead?: string };
};

class SshStdinError extends TaggedError("SshStdinError")<{
  readonly operation: "close_stdin" | "write_stdin";
  readonly cause: unknown;
  readonly message: string;
}> {}

/** The caller redacts, so this only decodes. Unlike `StringDecoder`, it drops a byte order mark. */
function createPlainOutputDecoder(): BashOutputSanitizer {
  const decoder = new TextDecoder();
  return {
    write: (chunk) => decoder.decode(chunk, { stream: true }),
    end: () => decoder.decode(),
  };
}

export function readStreamTextCapped(
  stream: Parameters<typeof readSanitizedStreamTextCappedResult>[0],
  maxChars: number,
  options?: { overflowFilePath?: string; onActivity?: () => void; stopSignal?: AbortSignal },
): Promise<ResultType<SanitizedStreamTextResult, BashOutputReadError>> {
  return readSanitizedStreamTextCappedResult(stream, maxChars, {
    ...options,
    sanitizer: createPlainOutputDecoder(),
    onSpillFailure: (error) =>
      logger.debug("SSH overflow retention unavailable", formatTaggedErrorForLog(error)),
  });
}

function describeReadFailure(error: BashOutputReadError): string {
  const failure = error._tag === "BashOutputStreamAndCleanupError" ? error.primary : error;
  return failure._tag === "BashOutputStreamError"
    ? (failure.detail ?? failure.message)
    : failure.message;
}

function inferTransportError(
  stderr: string,
): { type: "hostkey" | "auth" | "connect" | "unknown"; message: string } | undefined {
  const s = stderr.toLowerCase();
  if (s.includes("host key verification failed")) {
    return { type: "hostkey", message: "Host key verification failed" };
  }
  if (s.includes("permission denied")) {
    return { type: "auth", message: "Permission denied" };
  }
  if (
    s.includes("connection refused") ||
    s.includes("timed out") ||
    s.includes("could not resolve hostname")
  ) {
    return { type: "connect", message: "Failed to connect" };
  }
  return undefined;
}

/**
 * Shell fallback for hosts the native runner does not support. Core keeps stdin open while the call
 * runs and closes it to cancel, so the command gets `/dev/null` as stdin in both stdin modes. The
 * whole script is one brace group: bash reads all of it before running anything, which leaves
 * nothing on stdin for the watcher to consume.
 */
export function buildRemoteScript(params: { cmd: string; cwd?: string }) {
  const fields = [params.cwd ?? "", params.cmd];
  const payload = Buffer.from(
    JSON.stringify(fields.map((field) => Buffer.from(field).toString("base64"))),
  ).toString("base64");
  return `{
set -euo pipefail
IFS='"' read -r _ CWD64 _ CMD64 _ <<< "$(printf '%s' '${payload}' | base64 -d)"
CWD=$(printf '%s' "$CWD64" | base64 -d)
TMP_CMD=$(mktemp)
trap 'rm -f "$TMP_CMD"' EXIT
printf '%s' "$CMD64" | base64 -d >"$TMP_CMD"
if [ "$CWD" = "~" ]; then
  CWD="$HOME"
elif [[ "$CWD" == "~/"* ]]; then
  CWD="$HOME/\${CWD:2}"
fi
if [ -n "$CWD" ] && ! cd -- "$CWD"; then
  echo "Remote cwd does not exist or is not a directory" >&2
  exit 1
fi
set -m
bash --noprofile --norc "$TMP_CMD" </dev/null &
JOB=$!
{ cat >/dev/null; trap '' TERM; kill -TERM -- "-$JOB" 2>/dev/null; sleep 2; kill -KILL -- "-$JOB" 2>/dev/null; } &
WATCHER=$!
# bash 3.2, the macOS /bin/bash, reports the watcher's termination on stderr unless it is disowned.
disown "$WATCHER"
CODE=0
wait "$JOB" 2>/dev/null || CODE=$?
kill -- "-$WATCHER" 2>/dev/null || true
exit "$CODE"
}
`;
}

function projectStreamCapture(
  streamName: "stdout" | "stderr",
  captured: ResultType<SanitizedStreamTextResult, BashOutputReadError>,
): SanitizedStreamTextResult {
  return captured.match({
    ok: (value) => value,
    err: (error) => {
      logger.debug(`SSH ${streamName} capture failed`, formatTaggedErrorForLog(error));
      return { text: "", totalChars: 0, totalBytes: 0, capped: false };
    },
  });
}

type SshExecBashParams = {
  host: string;
  cmd: string;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxOutputChars: number;
  overflowOutputPath?: string;
  onActivity?: () => void;
};

export type SshExecBashResult = SshExecResult & {
  transportError?: { type: "hostkey" | "auth" | "connect" | "unknown"; message: string };
};

/** Deployment has no wall-clock limit from a call without a timeout, so it gets this one. */
const UNBOUNDED_CALL_DEPLOY_WAIT_MS = 2 * 60 * 1000;

function emptyExecResult(
  startedAt: number,
  overrides: Partial<SshExecBashResult>,
): SshExecBashResult {
  return {
    stdout: "",
    stderr: "",
    exitCode: -1,
    durationMs: Date.now() - startedAt,
    timedOut: false,
    aborted: false,
    capped: { stdout: false, stderr: false },
    overflowPaths: {},
    ...overrides,
  };
}

function deployFailureResult(
  startedAt: number,
  failure: RemoteRunnerDeployFailure,
): SshExecBashResult {
  switch (failure.kind) {
    case "aborted":
      return emptyExecResult(startedAt, { aborted: true });
    case "timed_out":
      return emptyExecResult(startedAt, { timedOut: true });
    case "command":
      return emptyExecResult(startedAt, {
        stderr: failure.error.message,
        errors: { exitRead: failure.error.message },
      });
    case "ssh": {
      const { outcome } = failure;
      return emptyExecResult(startedAt, {
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        exitCode: outcome.exitCode,
        timedOut: outcome.timedOut,
        aborted: outcome.aborted,
        transportError: outcome.exitCode === 255 ? inferTransportError(outcome.stderr) : undefined,
      });
    }
  }
}

export async function sshExecBash(params: SshExecBashParams): Promise<SshExecBashResult> {
  if (params.cwd !== undefined) normalizeRemoteCwd(params.cwd);
  await requireConfiguredSshHost(params.host);

  const startedAt = Date.now();
  if (params.signal?.aborted) return emptyExecResult(startedAt, { aborted: true });
  const outcome = await runWithRunner(params, startedAt, (deployment) =>
    remoteJobInvocation(params, deployment),
  );
  return outcome.kind === "completed" ? outcome.result : emptyExecResult(startedAt, {});
}

export type SshRunnerCallOutcome =
  | { readonly kind: "completed"; readonly result: SshExecBashResult }
  | { readonly kind: "unsupported"; readonly reason: string }
  | { readonly kind: "rejected"; readonly message: string };

/** Unlike `sshExecBash`, it has no shell fallback: hosts without a runner report `unsupported`. */
export async function sshCallRunner(params: {
  readonly host: string;
  readonly request: Readonly<Record<string, unknown>>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly maxOutputChars: number;
}): Promise<SshRunnerCallOutcome> {
  const configured = await requireConfiguredSshHostResult(params.host);
  const hostError = configured.match({ ok: () => null, err: (error) => error });
  if (hostError) return { kind: "rejected", message: hostError.message };
  const startedAt = Date.now();
  if (params.signal?.aborted) {
    return { kind: "completed", result: emptyExecResult(startedAt, { aborted: true }) };
  }
  const requestLine = `${JSON.stringify(params.request)}\n`;
  return await runWithRunner(
    {
      host: params.host,
      cmd: "",
      timeoutMs: params.timeoutMs,
      signal: params.signal,
      maxOutputChars: params.maxOutputChars,
    },
    startedAt,
    (deployment) =>
      deployment.kind === "runner"
        ? { remoteArgs: deployment.command, stdin: requestLine }
        : undefined,
  );
}

async function runWithRunner(
  params: SshExecBashParams,
  startedAt: number,
  invocationFor: (
    deployment: RemoteRunnerDeployment,
  ) => { readonly remoteArgs: readonly string[]; readonly stdin: string } | undefined,
): Promise<SshRunnerCallOutcome> {
  const deadline =
    params.timeoutMs === undefined
      ? startedAt + UNBOUNDED_CALL_DEPLOY_WAIT_MS
      : startedAt + params.timeoutMs;
  for (let attempt = 0; ; attempt++) {
    const resolved = await resolveRemoteRunner({
      host: params.host,
      deadline,
      signal: params.signal,
    });
    if (resolved.isErr()) {
      return { kind: "completed", result: deployFailureResult(startedAt, resolved.error) };
    }
    const deployment = resolved.value;
    const invocation = invocationFor(deployment);
    if (!invocation) {
      return {
        kind: "unsupported",
        reason: deployment.kind === "unsupported" ? deployment.reason : "unsupported host",
      };
    }
    const remainingMs =
      params.timeoutMs === undefined ? undefined : Math.max(1, deadline - Date.now());
    const token = crypto.randomUUID();
    const launch =
      deployment.kind === "runner"
        ? { ...invocation, remoteArgs: [...invocation.remoteArgs, token] }
        : invocation;
    const result = await runRemoteJob(params, launch, startedAt, remainingMs);
    if (attempt === 0 && deployment.kind === "runner" && runnerWentMissing(result, token)) {
      // The cached binary was removed after deployment, so the command never ran; redeploy once.
      invalidateRemoteRunner(params.host);
      continue;
    }
    return { kind: "completed", result };
  }
}

function runnerWentMissing(result: SshExecBashResult, token: string): boolean {
  if (result.timedOut || result.aborted || result.exitCode !== 127) return false;
  return result.stderr.trim() === `${REMOTE_RUNNER_MISSING_MARKER}:${token}`;
}

function remoteJobInvocation(
  params: SshExecBashParams,
  deployment: RemoteRunnerDeployment,
): { readonly remoteArgs: readonly string[]; readonly stdin: string } {
  if (deployment.kind === "runner") {
    const request = { op: "exec", cwd: params.cwd ?? null, script: params.cmd };
    return { remoteArgs: deployment.command, stdin: `${JSON.stringify(request)}\n` };
  }
  return {
    remoteArgs: ["bash", "--noprofile", "--norc", "-s"],
    stdin: buildRemoteScript({ cmd: params.cmd, cwd: params.cwd }),
  };
}

function closeJobStdin(child: ReturnType<typeof Bun.spawn> | null): void {
  const stdin = child?.stdin;
  if (!stdin || typeof stdin === "number") return;
  const closed = captureToolOperation({
    run: () => {
      void stdin.end();
    },
    fallback: "Opaque SSH stdin close failure",
    mapError: (cause) =>
      new SshStdinError({
        operation: "close_stdin",
        cause,
        message: "Failed to close SSH stdin",
      }),
  });
  closed.match({
    ok: () => undefined,
    err: (error) => logger.debug("SSH stdin close failed", formatTaggedErrorForLog(error)),
  });
}

function writeJobRequest(
  child: ReturnType<typeof Bun.spawn>,
  text: string,
): ResultType<void, SshStdinError> {
  const stdin = child.stdin;
  if (!stdin || typeof stdin === "number") {
    return Result.err(
      new SshStdinError({
        operation: "write_stdin",
        cause: undefined,
        message: "SSH stdin is not a pipe",
      }),
    );
  }
  return captureToolOperation({
    run: () => {
      void stdin.write(text);
      void stdin.flush();
    },
    fallback: "Opaque SSH stdin write failure",
    mapError: (cause) =>
      new SshStdinError({
        operation: "write_stdin",
        cause,
        message: "Failed to send the remote command",
      }),
  });
}

async function runRemoteJob(
  params: SshExecBashParams,
  invocation: { readonly remoteArgs: readonly string[]; readonly stdin: string },
  startedAt: number,
  timeoutMs: number | undefined,
): Promise<SshExecBashResult> {
  let termination: "timeout" | "aborted" | undefined;
  let child: ReturnType<typeof Bun.spawn> | null = null;

  // Closing stdin asks the remote side to stop the job; the runner waits two seconds before SIGKILL.
  // The local client is signalled only if the remote side has not finished by then.
  const LOCAL_TERM_DELAY_MS = 5000;
  const HARD_KILL_DELAY_MS = 2000;
  // An OpenSSH ControlMaster holds the client's stdio descriptors in its own session, so they can
  // stay open until the remote command ends even after the terminated client has exited.
  const OUTPUT_DRAIN_AFTER_TERMINATION_MS = 2000;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const schedule = (delayMs: number, run: () => void) => {
    const timer = setTimeout(run, delayMs);
    timer.unref?.();
    timers.push(timer);
  };
  let childExited = false;
  let outputDrainScheduled = false;
  const outputStop = new AbortController();
  const scheduleOutputStop = () => {
    if (!termination || !childExited || outputDrainScheduled) return;
    outputDrainScheduled = true;
    schedule(OUTPUT_DRAIN_AFTER_TERMINATION_MS, () => {
      logger.debug("SSH output stayed open after the terminated client exited; stopping capture", {
        termination,
      });
      outputStop.abort();
    });
  };
  const signalLocalClient = (signal: "SIGTERM" | "SIGKILL") => {
    const pid = child?.pid;
    if (typeof pid === "number" && pid > 0 && !childExited) {
      observeBestEffortProcessCleanup(killProcessGroupBestEffort(pid, signal));
    }
  };

  const terminate = (reason: "timeout" | "aborted") => {
    if (termination) return;
    termination = reason;
    closeJobStdin(child);
    schedule(LOCAL_TERM_DELAY_MS, () => {
      signalLocalClient("SIGTERM");
      schedule(HARD_KILL_DELAY_MS, () => signalLocalClient("SIGKILL"));
    });
    scheduleOutputStop();
  };

  let abortListener: (() => void) | null = null;
  if (params.signal) {
    const onAbort = () => terminate("aborted");
    if (params.signal.aborted) {
      onAbort();
    } else {
      params.signal.addEventListener("abort", onAbort, { once: true });
      abortListener = () => params.signal?.removeEventListener("abort", onAbort);
    }
  }
  if (timeoutMs !== undefined) schedule(timeoutMs, () => terminate("timeout"));
  const stopWatchingExecution = () => {
    abortListener?.();
    abortListener = null;
    if (termination) return;
    for (const timer of timers) clearTimeout(timer);
  };

  return (async () => {
    const sshArgs = await buildSshArgs(params.host, invocation.remoteArgs);

    child = Bun.spawn(["ssh", ...sshArgs], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "pipe",
      detached: true,
      env: buildSshChildEnv(),
    });
    const written = writeJobRequest(child, invocation.stdin);
    written.match({
      ok: () => undefined,
      err: (error) => logger.debug("SSH request write failed", formatTaggedErrorForLog(error)),
    });
    if (termination) closeJobStdin(child);

    const [stdoutCapture, stderrCapture, exitResult] = await Promise.all([
      readStreamTextCapped(child.stdout, params.maxOutputChars, {
        overflowFilePath: params.overflowOutputPath
          ? `${params.overflowOutputPath}.stdout.part`
          : undefined,
        onActivity: params.onActivity,
        stopSignal: outputStop.signal,
      }),
      readStreamTextCapped(child.stderr, params.maxOutputChars, {
        overflowFilePath: params.overflowOutputPath
          ? `${params.overflowOutputPath}.stderr.part`
          : undefined,
        onActivity: params.onActivity,
        stopSignal: outputStop.signal,
      }),
      waitForCommandExit(child.exited).then((exit) => {
        childExited = true;
        scheduleOutputStop();
        return exit;
      }),
    ]);
    stopWatchingExecution();
    closeJobStdin(child);

    const stdoutResult = projectStreamCapture("stdout", stdoutCapture);
    const stderrResult = projectStreamCapture("stderr", stderrCapture);
    const stdout = stdoutResult.text;
    const stderr = stderrResult.text;
    const exit = exitResult.match<{ readonly code: number; readonly readFailure?: string }>({
      ok: (code) => ({ code }),
      err: (error) => {
        logger.debug("SSH subprocess exit wait failed", formatTaggedErrorForLog(error));
        return { code: -1, readFailure: "exit status read failed" };
      },
    });
    const exitCode = exit.code;

    const transportError = exitCode === 255 ? inferTransportError(stderr) : undefined;

    return {
      stdout,
      stderr,
      exitCode,
      durationMs: Date.now() - startedAt,
      timedOut: termination === "timeout",
      aborted: termination === "aborted",
      capped: {
        stdout: stdoutResult.capped,
        stderr: stderrResult.capped,
      },
      overflowPaths: {
        stdout: stdoutResult.overflowFilePath,
        stderr: stderrResult.overflowFilePath,
      },
      transportError,
      errors: {
        stdoutRead: stdoutCapture.match({ ok: () => undefined, err: describeReadFailure }),
        stderrRead: stderrCapture.match({ ok: () => undefined, err: describeReadFailure }),
        exitRead: exit.readFailure,
      },
    };
  })().finally(() => {
    stopWatchingExecution();
    for (const timer of timers) clearTimeout(timer);
  });
}
