import { type ChildProcess, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import type {
  RunnerTransport,
  TransportEnd,
  TransportEndExplanation,
  TransportExit,
} from "./session";

const STDERR_TAIL_CHARS = 4_000;
const DRAIN_AFTER_EXIT_MS = 1_000;

const NOT_STARTED: TransportExit = { exitCode: -1, signal: null };

type Referenced = { ref?(): void; unref?(): void };
/** Without file descriptors to spare there are no streams, only an `error` event. */
type StartedChild = Omit<ChildProcess, "stdin" | "stdout" | "stderr"> & {
  readonly stdin: Writable | undefined;
  readonly stdout: Readable | undefined;
  readonly stderr: Readable | undefined;
};

/**
 * Starts a process that runs `lilac-remote serve`. Bun keeps running while it reads a `Bun.spawn`
 * pipe, even after `unref`, so this uses `node:child_process`.
 */
export function spawnTransport(params: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** How long the process can take to exit after its stdin closed. */
  readonly endGraceMs: number;
  /** `stderr` is the end of what the process printed there. */
  readonly explainEnd: (end: TransportEnd & { readonly stderr: string }) => TransportEndExplanation;
}): RunnerTransport {
  const child: StartedChild = spawn(params.command, [...params.args], {
    ...(params.cwd === undefined ? {} : { cwd: params.cwd }),
    ...(params.env === undefined ? {} : { env: params.env }),
    stdio: ["pipe", "pipe", "pipe"],
    // Its own session keeps a Ctrl-C for Core away from it. It ends when its stdin does.
    detached: true,
  });
  const exited = Promise.withResolvers<TransportExit>();
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (text: string) => {
    stderr = `${stderr}${text}`.slice(-STDERR_TAIL_CHARS);
  });
  child.on("error", (error) => {
    stderr = `${stderr}${error.message}`;
    exited.resolve(NOT_STARTED);
  });
  // `close` comes after the end of stderr, which explains the exit.
  child.on("close", (exitCode, signal) => exited.resolve({ exitCode, signal }));
  child.on("exit", () => {
    // A helper that `ssh` started can keep the pipes open after it.
    const drained = setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, DRAIN_AFTER_EXIT_MS);
    drained.unref();
    void exited.promise.then(() => clearTimeout(drained));
  });
  // A runner that is gone reports itself through `exited`.
  child.stdin?.on("error", () => {});
  let endTimer: ReturnType<typeof setTimeout> | undefined;
  void exited.promise.then(() => clearTimeout(endTimer));
  const end = () => {
    child.stdin?.end();
    endTimer ??= setTimeout(() => child.kill("SIGKILL"), params.endGraceMs);
    endTimer.unref();
  };
  return {
    write: (bytes) => void child.stdin?.write(bytes),
    end,
    output: child.stdout ?? noOutput(),
    exited: exited.promise,
    ref: () => forEachHandle(child, (handle) => handle.ref?.()),
    unref: () => forEachHandle(child, (handle) => handle.unref?.()),
    explainEnd: (ended) => params.explainEnd({ ...ended, stderr }),
  };
}

async function* noOutput(): AsyncGenerator<Uint8Array> {}

function forEachHandle(child: StartedChild, use: (handle: Referenced) => void): void {
  const handles: (StartedChild | Readable | Writable | undefined)[] = [
    child,
    child.stdin,
    child.stdout,
    child.stderr,
  ];
  for (const handle of handles) if (handle) use(handle as Referenced);
}
