import { existsSync } from "node:fs";

import { Result, type Result as ResultType } from "better-result";

import { hostRunnerTarget, remoteRunnerBinaryPath } from "../binaries";
import { RunnerConnection } from "./connection";
import { RunnerFailure } from "./failure";
import type { CommandSpec, RunnerProcess } from "./process";
import type { RunnerTransport, TransportExit } from "./session";
import { spawnTransport } from "./transport";

const PING_INTERVAL_MS = 10_000;
/** Longer than the runner waits for a file write in progress, which a kill would leave half done. */
const FILES_END_GRACE_MS = 40_000;
/** Longer than the runner needs to end its command. A frozen runner keeps the command alive. */
const COMMAND_END_GRACE_MS = 8_000;

type LocalRunnerLimits = {
  readonly pingIntervalMs: number;
  readonly commandEndGraceMs: number;
};

async function connectLocal(
  endGraceMs: number,
): Promise<ResultType<RunnerTransport, RunnerFailure>> {
  const target = hostRunnerTarget();
  if (!target) return Result.err(unavailable(`${process.platform}-${process.arch} is unsupported`));
  const binary = remoteRunnerBinaryPath(target);
  if (!existsSync(binary))
    return Result.err(unavailable(`${binary} is missing. Run: bun run build:remote-runner`));
  return Result.ok(
    spawnTransport({
      command: binary,
      args: ["serve"],
      cwd: "/",
      endGraceMs,
      explainEnd: ({ stderr, ...exit }) => ({
        message: [describeExit(exit), stderr.trim()].filter(Boolean).join(": "),
        // Only counts before the session opens, when nothing ran yet.
        retryable: true,
      }),
    }),
  );
}

function describeExit({ exitCode, signal }: TransportExit): string {
  if (signal) return `The local runner was ended by ${signal}`;
  if (exitCode === null || exitCode < 0) return "The local runner could not be started";
  return `The local runner ended with exit code ${exitCode}`;
}

function unavailable(reason: string): RunnerFailure {
  return new RunnerFailure({
    phase: "connect",
    code: "ERUNNER",
    message: `The local runner is unavailable: ${reason}`,
  });
}

/**
 * The runner for Core's own host. File operations share one session. Each command gets its own, so
 * that losing one runner ends neither another command nor a file operation. `close` ends the
 * session for files only.
 */
export class LocalRunner extends RunnerConnection {
  readonly #commandLimits: LocalRunnerLimits;

  constructor({
    pingIntervalMs = PING_INTERVAL_MS,
    commandEndGraceMs = COMMAND_END_GRACE_MS,
  }: Partial<LocalRunnerLimits> = {}) {
    super({
      name: "local files",
      connect: () => connectLocal(FILES_END_GRACE_MS),
      pingIntervalMs,
    });
    this.#commandLimits = { pingIntervalMs, commandEndGraceMs };
  }

  override async spawn(
    spec: CommandSpec,
    signal?: AbortSignal,
  ): Promise<ResultType<RunnerProcess, RunnerFailure>> {
    const { pingIntervalMs, commandEndGraceMs } = this.#commandLimits;
    const connection = new RunnerConnection({
      name: "local command",
      connect: () => connectLocal(commandEndGraceMs),
      pingIntervalMs,
    });
    const started = await connection.spawn(spec, signal);
    return started
      .tap(() => {
        // The session closes when the command is released.
        connection.retire();
      })
      .tapError(() => {
        // A runner that still starts, or a start that nobody waits for anymore, ends too.
        void connection.close();
      });
  }
}

export const localRunner = new LocalRunner();
