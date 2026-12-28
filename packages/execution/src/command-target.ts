import {
  CANCEL_UNCONFIRMED,
  localRunner,
  type CommandSpec,
  type RunnerConnection,
  type RunnerFailure,
  type RunnerProcess,
} from "@stanley2058/lilac-remote-runner";

import { sshRunner } from "./ssh/ssh-runner";

/** Where a command runs. */
export type CommandTarget =
  | { readonly kind: "local" }
  | { readonly kind: "ssh"; readonly host: string };

export const LOCAL_TARGET: CommandTarget = { kind: "local" };

const HARD_KILL_DELAY_MS = 2_000;
/** A broken connection or an unkillable process must not hold the call open. */
const ABANDON_DELAY_MS = 5_000;

export function runnerFor(target: CommandTarget): RunnerConnection {
  return target.kind === "ssh" ? sshRunner(target.host) : localRunner;
}

/** The host keeps its own environment. `env` must not hold secrets that the host does not need. */
export function remoteCommandSpec(params: {
  readonly command: string;
  readonly cwd?: string;
  readonly env?: CommandSpec["env"];
  readonly files?: CommandSpec["files"];
}): CommandSpec {
  return {
    args: ["bash", "--noprofile", "--norc"],
    script: params.command,
    ...(params.files ? { files: params.files } : {}),
    ...(params.cwd === undefined ? {} : { cwd: params.cwd }),
    env: params.env ?? {},
    inheritEnv: true,
    killTree: true,
  };
}

export type CommandHandle = Pick<
  RunnerProcess,
  "pid" | "exited" | "exitLost" | "outputLost" | "terminate" | "kill" | "release"
>;

/**
 * SIGTERM, then SIGKILL, then release. `onKilled` runs after SIGKILL, because a writer in a separate
 * session can outlive both signals and keep the output open.
 */
export function stopCommand(command: CommandHandle, onKilled: () => void): void {
  command.terminate();
  const timer = setTimeout(() => {
    killCommand(command);
    onKilled();
  }, HARD_KILL_DELAY_MS);
  timer.unref?.();
}

export function killCommand(command: CommandHandle): void {
  command.kill();
  releaseIfStuck(command);
  void command.exited.then(() => command.release());
}

/** Gives up on a killed command that does not exit. */
export function releaseIfStuck(command: CommandHandle): void {
  const timer = setTimeout(() => command.release(), ABANDON_DELAY_MS);
  timer.unref?.();
  void command.exited.then(() => clearTimeout(timer));
}

const PARTLY_RUN_NOTE =
  "The command may have partly run. Its host stops what is unfinished. Check the state before you run it again.";

/** For a command that was stopped or lost without a report of its end. */
export function describeUnreportedEnd(target: CommandTarget, command: CommandHandle): string {
  if (command.exitLost || command.outputLost) return describeLostCommand(target);
  const host = target.kind === "ssh" ? target.host : "The local command runner";
  return `${host} did not confirm that the command ended. It may still run. Check the state before you run it again.`;
}

function describeLostCommand(target: CommandTarget): string {
  if (target.kind === "ssh")
    return `The connection to ${target.host} was lost while the command ran. ${PARTLY_RUN_NOTE}`;
  return `The local command runner ended while the command ran. ${PARTLY_RUN_NOTE}`;
}

export type StartFailure = {
  readonly kind: "cwd-missing" | "lost" | "not-started";
  readonly message: string;
  readonly errno?: string;
};

export function describeStartFailure(
  target: CommandTarget,
  cwd: string,
  failure: RunnerFailure,
): StartFailure {
  switch (failure.phase) {
    case "connect":
      return { kind: "not-started", message: failure.message };
    case "lost":
      return {
        kind: "lost",
        message:
          failure.code === CANCEL_UNCONFIRMED
            ? `${failure.message}. ${PARTLY_RUN_NOTE}`
            : describeLostCommand(target),
      };
    case "reply":
      break;
  }
  const [stage, errno] = failure.code.split(":");
  if (stage !== "cwd" && stage !== "spawn")
    return { kind: "not-started", message: failure.message };
  if (stage === "cwd" && (errno === "ENOENT" || errno === "ENOTDIR")) {
    const place = target.kind === "ssh" ? `Remote cwd on ${target.host}` : "Bash cwd";
    return {
      kind: "cwd-missing",
      message: `${place} does not exist or is not a directory: ${cwd}`,
      errno,
    };
  }
  return {
    kind: "not-started",
    message: "Bash process could not be started",
    ...(errno === undefined ? {} : { errno }),
  };
}
