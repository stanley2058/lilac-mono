import path from "node:path";

/** `scripts/build-remote-runner.ts` builds each one. */
export const REMOTE_RUNNER_TARGETS = [
  "x86_64-unknown-linux-musl",
  "aarch64-unknown-linux-musl",
  "x86_64-apple-darwin",
  "aarch64-apple-darwin",
] as const;

export type RemoteRunnerTarget = (typeof REMOTE_RUNNER_TARGETS)[number];

export const REMOTE_RUNNER_BINARY_NAME = "lilac-remote";

/** The layout is the same in a checkout and in the image. */
export const REMOTE_RUNNER_DIST_DIR = path.join(import.meta.dir, "dist");

export function remoteRunnerBinaryPath(target: RemoteRunnerTarget): string {
  return path.join(REMOTE_RUNNER_DIST_DIR, target, REMOTE_RUNNER_BINARY_NAME);
}

/** Undefined when no runner is built for this machine. */
export function hostRunnerTarget(): RemoteRunnerTarget | undefined {
  switch (`${process.platform}-${process.arch}`) {
    case "linux-x64":
      return "x86_64-unknown-linux-musl";
    case "linux-arm64":
      return "aarch64-unknown-linux-musl";
    case "darwin-x64":
      return "x86_64-apple-darwin";
    case "darwin-arm64":
      return "aarch64-apple-darwin";
  }
}
