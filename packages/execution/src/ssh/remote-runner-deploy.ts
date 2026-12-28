import { REMOTE_RUNNER_TARGETS, RunnerFailure } from "@stanley2058/lilac-remote-runner";
import { createLogger } from "@stanley2058/lilac-utils";
import { Result, type Result as ResultType } from "better-result";

import {
  loadRemoteRunnerBinary,
  remoteRunnerTargetFor,
  type RemoteRunnerBinary,
} from "./remote-runner-binaries";
import { runSshCommand, type SshCommandOutcome } from "./ssh-command";
import { describeSshFailure } from "./ssh-failure";

const logger = createLogger({ module: "remote-runner-deploy" });

const UNSUPPORTED_RETRY_MS = 10 * 60 * 1000;
const DEPLOY_TIMEOUT_MS = 2 * 60 * 1000;
/** An older Core or another deployment can still use a version, so only unused ones go. */
const UNUSED_VERSION_DAYS = 30;

/** Remote command words that start the runner. The caller appends its missing-runner token. */
export type RemoteRunnerCommand = readonly string[];

type CachedDeployment = {
  readonly result: ResultType<RemoteRunnerCommand, RunnerFailure>;
  readonly expiresAt: number;
};

const deployments = new Map<string, CachedDeployment>();
/** Counts the invalidations of a host, so that a deployment from before one is not remembered. */
const invalidations = new Map<string, number>();

// The scripts reach the remote login shell, which may not be a POSIX shell, so they run under `sh`
// and are passed as single-quoted words without quotes or backslashes inside. The probe also removes
// unused versions. The launch script updates the time of a version's directory, which shows its last
// use.
const PROBE_SCRIPT = `
os=$(uname -s 2>/dev/null) || os=unknown
machine=$(uname -m 2>/dev/null) || machine=unknown
base="\${XDG_CACHE_HOME:-$HOME/.cache}/lilac/remote-runner"
echo "platform $os $machine"
echo "base $base"
if command -v gzip >/dev/null 2>&1; then echo gzip; fi
for hash in "$@"; do
  bin="$base/$hash/lilac-remote"
  if [ -x "$bin" ] && "$bin" --version >/dev/null 2>&1; then echo "installed $hash"; fi
done
for old in "$base"/*; do
  name=\${old##*/}
  case "$name" in *[!0-9a-f]*) continue ;; esac
  case " $* " in *" $name "*) continue ;; esac
  [ "\${#name}" = 64 ] || continue
  unused=$(find "$old" -prune -type d -mtime +${UNUSED_VERSION_DAYS} 2>/dev/null) || continue
  if [ -n "$unused" ]; then rm -rf "$old" 2>/dev/null || :; fi
done
exit 0
`;

const UPLOAD_SCRIPT = `
set -e
umask 077
base="\${XDG_CACHE_HOME:-$HOME/.cache}/lilac/remote-runner"
dir="$base/$1"
mkdir -p "$dir"
tmp=$(mktemp "$dir/upload.XXXXXX")
if [ "$2" = gzip ]; then
  gzip -dc >"$tmp" || { rm -f "$tmp"; exit 1; }
else
  cat >"$tmp" || { rm -f "$tmp"; exit 1; }
fi
chmod 700 "$tmp"
version=$("$tmp" --version) || { rm -f "$tmp"; exit 1; }
mv -f "$tmp" "$dir/lilac-remote"
echo "$version"
`;

/**
 * Printed with the call's token by the launch script when the cached binary is gone. The token is
 * unpredictable, so text from the host cannot imitate it.
 */
const REMOTE_RUNNER_MISSING_MARKER = "lilac-remote-runner-missing";

const LAUNCH_SCRIPT = `[ -x "$0" ] || { echo "${REMOTE_RUNNER_MISSING_MARKER}:$1" >&2; exit 127; }; touch -c "\${0%/*}" 2>/dev/null; exec "$0" serve --liveness-ms 30000`;

export function isMissingRunner(stderr: string, token: string): boolean {
  return stderr.includes(`${REMOTE_RUNNER_MISSING_MARKER}:${token}`);
}

export function quoteRemoteWord(value: string): string | undefined {
  if (value.includes("'") || value.includes("\\")) return undefined;
  return `'${value}'`;
}

type ProbeReport = {
  readonly os: string;
  readonly machine: string;
  readonly base: string;
  readonly gzip: boolean;
  readonly installed: ReadonlySet<string>;
};

function parseProbe(stdout: string): ProbeReport | undefined {
  let os: string | undefined;
  let machine: string | undefined;
  let base: string | undefined;
  let gzip = false;
  const installed = new Set<string>();
  for (const line of stdout.split("\n")) {
    const [kind, ...rest] = line.split(" ");
    if (kind === "platform") [os, machine] = rest;
    if (kind === "base") base = rest.join(" ");
    if (kind === "gzip") gzip = true;
    if (kind === "installed" && rest[0]) installed.add(rest[0]);
  }
  if (!os || !machine || !base) return undefined;
  return { os, machine, base, gzip, installed };
}

function unsupported(host: string, reason: string): RunnerFailure {
  return new RunnerFailure({
    phase: "connect",
    code: "EUNSUPPORTED",
    message: `Commands and file tools cannot run on ${host}: ${reason}`,
  });
}

async function runDeployCommand(params: {
  readonly host: string;
  readonly deadline: number;
  readonly script: string;
  readonly args: readonly string[];
  readonly stdin: Blob;
}): Promise<ResultType<SshCommandOutcome, RunnerFailure>> {
  const { host } = params;
  const ran = await runSshCommand({
    host,
    remoteArgs: ["sh", "-c", quoteRemoteWord(params.script) ?? "", ...params.args],
    stdin: params.stdin,
    timeoutMs: Math.max(1, params.deadline - Date.now()),
  });
  return ran
    .mapError((error) => describeSshFailure(host, { exitCode: -1, stderr: error.message }))
    .andThen((outcome) =>
      outcome.timedOut || outcome.exitCode === 255
        ? Result.err(describeSshFailure(host, outcome))
        : Result.ok(outcome),
    );
}

async function chooseBinary(
  host: string,
  report: ProbeReport,
): Promise<ResultType<RemoteRunnerBinary, RunnerFailure>> {
  const platform = `${report.os} ${report.machine}`;
  const target = remoteRunnerTargetFor(report.os, report.machine);
  if (!target) {
    const reason = `its platform is ${platform}, and only Linux and macOS on x86_64 or arm64 are supported`;
    return Result.err(unsupported(host, reason));
  }
  return (await loadRemoteRunnerBinary(target)).mapError((error) =>
    unsupported(host, `its platform is ${platform}. ${error.message}`),
  );
}

async function availableHashes(): Promise<readonly string[]> {
  const loaded = await Promise.all(REMOTE_RUNNER_TARGETS.map(loadRemoteRunnerBinary));
  return loaded.flatMap((binary) => binary.match({ ok: ({ hash }) => [hash], err: () => [] }));
}

async function upload(params: {
  readonly host: string;
  readonly deadline: number;
  readonly binary: RemoteRunnerBinary;
  readonly gzip: boolean;
}): Promise<ResultType<void, RunnerFailure>> {
  const { host, deadline, binary, gzip } = params;
  const uploaded = await runDeployCommand({
    host,
    deadline,
    script: UPLOAD_SCRIPT,
    args: ["lilac-upload", binary.hash, gzip ? "gzip" : "raw"],
    stdin: new Blob([gzip ? binary.gzipped : binary.raw]),
  });
  return uploaded.andThen(({ exitCode, stdout, stderr }) => {
    if (exitCode === 0 && /^lilac-remote /mu.test(stdout)) return Result.ok();
    const detail = stderr.trim().split("\n").at(-1);
    return Result.err(
      unsupported(
        host,
        `the runner could not be installed or started${detail ? `: ${detail}` : ""}`,
      ),
    );
  });
}

async function deploy(host: string): Promise<ResultType<RemoteRunnerCommand, RunnerFailure>> {
  const deadline = Date.now() + DEPLOY_TIMEOUT_MS;
  return Result.gen(async function* () {
    const probed = yield* await runDeployCommand({
      host,
      deadline,
      script: PROBE_SCRIPT,
      args: ["lilac-probe", ...(await availableHashes())],
      stdin: new Blob([]),
    });
    if (probed.exitCode !== 0) return Result.err(describeSshFailure(host, probed));
    const report = parseProbe(probed.stdout);
    if (!report) return Result.err(unsupported(host, "it did not answer the platform probe"));
    const binary = yield* await chooseBinary(host, report);
    const runnerPath = quoteRemoteWord(`${report.base}/${binary.hash}/lilac-remote`);
    if (!runnerPath) return Result.err(unsupported(host, "its cache path cannot be quoted"));
    if (!report.installed.has(binary.hash)) {
      yield* await upload({ host, deadline, binary, gzip: report.gzip });
      logger.info("remote runner installed", { host });
    }
    return Result.ok(["sh", "-c", quoteRemoteWord(LAUNCH_SCRIPT) ?? "", runnerPath]);
  });
}

/**
 * Callers for one host share a runner connection, so only one deployment runs for it at a time.
 * Failures that come from SSH itself are not cached.
 */
export async function resolveRemoteRunner(
  host: string,
): Promise<ResultType<RemoteRunnerCommand, RunnerFailure>> {
  const cached = deployments.get(host);
  if (cached && cached.expiresAt > Date.now()) return cached.result;
  const invalidationsBefore = invalidations.get(host);
  const result = await deploy(host);
  if (invalidations.get(host) !== invalidationsBefore) return result;
  const reuseMs = result.match({
    ok: () => Number.POSITIVE_INFINITY,
    err: ({ code }) => (code === "EUNSUPPORTED" ? UNSUPPORTED_RETRY_MS : 0),
  });
  if (reuseMs > 0) deployments.set(host, { result, expiresAt: Date.now() + reuseMs });
  return result;
}

export function invalidateRemoteRunner(host: string): void {
  deployments.delete(host);
  invalidations.set(host, (invalidations.get(host) ?? 0) + 1);
}
