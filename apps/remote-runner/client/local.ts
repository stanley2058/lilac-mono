import { existsSync } from "node:fs";

import { Result, type Result as ResultType } from "better-result";

import { hostRunnerTarget, remoteRunnerBinaryPath } from "../binaries";
import { RunnerConnection } from "./connection";
import { RunnerFailure } from "./failure";
import type { RunnerTransport } from "./session";
import { spawnTransport } from "./transport";

/** Longer than the runner waits for a file write in progress. */
const END_GRACE_MS = 40_000;

async function connectLocal(): Promise<ResultType<RunnerTransport, RunnerFailure>> {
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
      endGraceMs: END_GRACE_MS,
      explainEnd: ({ exitCode, stderr }) => ({
        message: [`The local runner ended with exit code ${exitCode}`, stderr.trim()]
          .filter(Boolean)
          .join(": "),
      }),
    }),
  );
}

function unavailable(reason: string): RunnerFailure {
  return new RunnerFailure({
    phase: "connect",
    code: "ERUNNER",
    message: `The local runner is unavailable: ${reason}`,
  });
}

/** The runner for Core's own host. */
export const localRunner = new RunnerConnection({ connect: connectLocal });
