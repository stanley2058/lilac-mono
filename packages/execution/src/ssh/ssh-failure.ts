import { RunnerFailure } from "@stanley2058/lilac-remote-runner";

type SshEnd = {
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly timedOut?: boolean;
};

function inferTransportError(
  stderr: string,
): { readonly code: string; readonly message: string } | undefined {
  const text = stderr.toLowerCase();
  if (text.includes("host key verification failed"))
    return { code: "ESSHHOSTKEY", message: "Host key verification failed" };
  if (text.includes("permission denied")) return { code: "ESSHAUTH", message: "Permission denied" };
  if (
    text.includes("connection refused") ||
    text.includes("timed out") ||
    text.includes("could not resolve hostname")
  )
    return { code: "ESSHCONNECT", message: "Failed to connect" };
  return undefined;
}

function wasInterrupted(stderr: string): boolean {
  return /connection (?:reset|closed)|broken pipe/iu.test(stderr);
}

/** Why no session could be opened, so nothing ran on the host. */
export function describeSshFailure(host: string, end: SshEnd): RunnerFailure {
  const inferred = end.timedOut
    ? { code: "ETIMEDOUT", message: "the host did not answer in time" }
    : inferTransportError(end.stderr);
  const detail = end.stderr.trim().split("\n").at(-1)?.trim();
  const reason = [inferred?.message, detail === inferred?.message ? undefined : detail]
    .filter(Boolean)
    .join(": ");
  const exit = end.exitCode === null ? "ssh was killed" : `ssh exited with code ${end.exitCode}`;
  return new RunnerFailure({
    phase: "connect",
    code: inferred?.code ?? "ESSH",
    message: `Could not connect to ${host}: ${reason || exit}`,
    retryable: wasInterrupted(end.stderr),
  });
}
