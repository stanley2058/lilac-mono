import { TaggedError } from "better-result";

/**
 * - `connect`: no session could be opened, so nothing ran.
 * - `lost`: the session ended during the call, so the call may have had part of its effect.
 * - `reply`: the runner answered with an error.
 */
export type RunnerFailurePhase = "connect" | "lost" | "reply";

export class RunnerFailure extends TaggedError("RunnerFailure")<{
  readonly phase: RunnerFailurePhase;
  /** An errno name such as `ENOENT` when the phase is `reply`. */
  readonly code: string;
  readonly message: string;
  /** Nothing was sent, and a new connection attempt can succeed at once. */
  readonly retryable?: boolean;
  /** What the call's `input` threw. */
  readonly cause?: unknown;
}> {}

/** The code of a call that a bug in the runner ended. */
export const RUNNER_INTERNAL_ERROR = "EINTERNAL";

/** For a failed write: it may have had part of its effect. */
export function mayHaveChanged(failure: RunnerFailure): boolean {
  return failure.phase === "lost" || failure.code === RUNNER_INTERNAL_ERROR;
}

export function abortedFailure(): RunnerFailure {
  return new RunnerFailure({
    phase: "reply",
    code: "ABORT_ERR",
    message: "The operation was aborted",
  });
}
