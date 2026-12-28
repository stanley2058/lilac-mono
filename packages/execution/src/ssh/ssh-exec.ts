import type { Result as ResultType } from "better-result";

import {
  readSanitizedStreamTextCappedResult,
  type BashOutputReadError,
  type BashOutputSanitizer,
  type SanitizedStreamTextResult,
} from "../bash-output-sanitizer";
import {
  describeUnreportedEnd,
  describeStartFailure,
  remoteCommandSpec,
  runnerFor,
  stopCommand,
} from "../command-target";
import { normalizeRemoteCwd } from "./ssh-cwd";

export type SshExecResult = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly capped: { readonly stdout: boolean; readonly stderr: boolean };
  /** Why the command did not start, or why its output is missing. */
  readonly errors?: {
    readonly start?: string;
    readonly stdoutRead?: string;
    readonly stderrRead?: string;
    readonly connection?: string;
  };
};

/** The caller redacts, so this only decodes. Unlike `StringDecoder`, it drops a byte order mark. */
function createPlainOutputDecoder(): BashOutputSanitizer {
  const decoder = new TextDecoder();
  return {
    write: (chunk) => decoder.decode(chunk, { stream: true }),
    end: () => decoder.decode(),
  };
}

function capturedText(captured: ResultType<SanitizedStreamTextResult, BashOutputReadError>): {
  readonly text: string;
  readonly capped: boolean;
  readonly failure?: string;
} {
  return captured.match<ReturnType<typeof capturedText>>({
    ok: ({ text, capped }) => ({ text, capped }),
    err: (error) => ({ text: "", capped: false, failure: error.message }),
  });
}

/** Runs a script that Core wrote on an SSH host and collects its output. */
export async function sshExecBash(params: {
  readonly host: string;
  readonly cmd: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly maxOutputChars: number;
  readonly onActivity?: () => void;
}): Promise<SshExecResult> {
  const target = { kind: "ssh", host: params.host } as const;
  const cwd = params.cwd === undefined ? "~" : normalizeRemoteCwd(params.cwd);
  const startedAt = Date.now();
  let termination: "timeout" | "aborted" | undefined;
  const stopped = new AbortController();
  const stop = (reason: "timeout" | "aborted") => {
    termination ??= reason;
    stopped.abort();
  };
  const onAbort = () => stop("aborted");
  if (params.signal?.aborted) onAbort();
  params.signal?.addEventListener("abort", onAbort, { once: true });
  const timer =
    params.timeoutMs === undefined
      ? undefined
      : setTimeout(() => stop("timeout"), params.timeoutMs);
  const finish = (
    result: Pick<SshExecResult, "stdout" | "stderr" | "exitCode" | "capped" | "errors">,
    isEndKnown: boolean,
  ): SshExecResult => {
    clearTimeout(timer);
    params.signal?.removeEventListener("abort", onAbort);
    return {
      ...result,
      durationMs: Date.now() - startedAt,
      // A stop counts only when the host reported the end of the command.
      timedOut: isEndKnown && termination === "timeout",
      aborted: isEndKnown && termination === "aborted",
    };
  };

  const started = await runnerFor(target).spawn(
    remoteCommandSpec({ command: params.cmd, cwd }),
    stopped.signal,
  );
  if (started.isErr()) {
    const failure = describeStartFailure(target, cwd, started.error);
    return finish(notStarted(failure.message), failure.kind !== "lost");
  }
  const command = started.value;

  const outputStop = new AbortController();
  const onStop = () => stopCommand(command, () => outputStop.abort());
  if (stopped.signal.aborted) onStop();
  stopped.signal.addEventListener("abort", onStop, { once: true });
  const read = async (stream: ReadableStream<Uint8Array>) =>
    capturedText(
      await readSanitizedStreamTextCappedResult(stream, params.maxOutputChars, {
        sanitizer: createPlainOutputDecoder(),
        stopSignal: outputStop.signal,
        ...(params.onActivity ? { onActivity: params.onActivity } : {}),
      }),
    );
  const [stdout, stderr, exit] = await Promise.all([
    read(command.stdout),
    read(command.stderr),
    command.exited,
  ]);
  stopped.signal.removeEventListener("abort", onStop);
  command.release();
  const isLost = exit.lost || (command.outputLost && termination === undefined);
  return finish(
    {
      stdout: stdout.text,
      stderr: stderr.text,
      exitCode: exit.exitCode,
      capped: { stdout: stdout.capped, stderr: stderr.capped },
      errors: {
        ...(stdout.failure === undefined ? {} : { stdoutRead: stdout.failure }),
        ...(stderr.failure === undefined ? {} : { stderrRead: stderr.failure }),
        ...(isLost ? { connection: describeUnreportedEnd(target, command) } : {}),
      },
    },
    !exit.lost,
  );
}

function notStarted(
  message: string,
): Pick<SshExecResult, "stdout" | "stderr" | "exitCode" | "capped" | "errors"> {
  return {
    stdout: "",
    stderr: "",
    exitCode: -1,
    capped: { stdout: false, stderr: false },
    errors: { start: message },
  };
}
