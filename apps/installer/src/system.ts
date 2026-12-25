import { Result, TaggedError } from "better-result";

export class InstallerSystemFailed extends TaggedError("InstallerSystemFailed")<{
  readonly message: string;
}> {}

// A Docker plugin can outlive the SIGTERM its parent received and hold the output pipes open.
const STOP_GRACE_MS = 2_000;

export async function command(
  args: string[],
  options: { cwd?: string; inherit?: boolean; stdin?: Blob; timeoutMs?: number } = {},
) {
  const name = args[0] ?? "command";
  const timeoutMs = options.timeoutMs ?? 30_000;
  const stop = AbortSignal.timeout(timeoutMs);
  const abandon = AbortSignal.timeout(timeoutMs + STOP_GRACE_MS);
  const timedOut = () => new InstallerSystemFailed({ message: `${name} timed out.` });
  const readText = (stream: ReadableStream<Uint8Array>) =>
    new Response(stream.pipeThrough(new TransformStream(), { signal: abandon })).text();
  const finished = await Result.tryPromise({
    try: async () => {
      const child = Bun.spawn(args, {
        cwd: options.cwd,
        stdin: options.stdin ?? "ignore",
        stdout: options.inherit ? "inherit" : "pipe",
        stderr: options.inherit ? "inherit" : "pipe",
        env: { ...process.env, COMPOSE_IGNORE_ORPHANS: "true" },
        signal: stop,
      });
      abandon.addEventListener("abort", () => child.kill("SIGKILL"));
      const [code, stdout] = await Promise.all([
        child.exited,
        child.stdout instanceof ReadableStream ? readText(child.stdout) : Promise.resolve(""),
        child.stderr instanceof ReadableStream ? readText(child.stderr) : Promise.resolve(""),
      ]);
      return { code, stdout };
    },
    catch: () =>
      abandon.aborted
        ? timedOut()
        : new InstallerSystemFailed({ message: `Could not run ${name}.` }),
  });
  return finished.andThen((result) =>
    stop.aborted && result.code !== 0 ? Result.err(timedOut()) : Result.ok(result),
  );
}

export async function checkMachine() {
  return Result.gen(async function* () {
    if (
      !["linux", "darwin"].includes(process.platform) ||
      !["x64", "arm64"].includes(process.arch)
    ) {
      return Result.err(
        new InstallerSystemFailed({
          message: "Lilac setup supports Linux and macOS on x64 and ARM64.",
        }),
      );
    }
    if (!Bun.which("docker"))
      return Result.err(
        new InstallerSystemFailed({
          message: "Docker is missing. Install Docker, then rerun setup.",
        }),
      );
    const compose = yield* Result.await(command(["docker", "compose", "version", "--short"]));
    const version = compose.stdout.trim().replace(/^v/, "").split(".").map(Number);
    if (
      compose.code !== 0 ||
      (version[0] ?? 0) < 2 ||
      (version[0] === 2 && (version[1] ?? 0) < 30)
    ) {
      return Result.err(
        new InstallerSystemFailed({
          message:
            "Docker Compose 2.30 or newer is required. Update the Compose plugin, then rerun setup.",
        }),
      );
    }
    const daemon = yield* Result.await(command(["docker", "info", "--format", "{{.OSType}}"]));
    if (daemon.code !== 0)
      return Result.err(
        new InstallerSystemFailed({
          message:
            "Cannot access the Docker daemon. Start Docker and check your user's Docker permissions.",
        }),
      );
    if (daemon.stdout.trim() !== "linux")
      return Result.err(
        new InstallerSystemFailed({ message: "Docker must be running Linux containers." }),
      );
    return Result.ok(undefined);
  });
}

export async function runOperatorConsole(root: string, compose: readonly string[]) {
  const launched = await Result.tryPromise({
    try: async () => {
      const child = Bun.spawn([...compose, "exec", "--user", "root", "lilac", "lilac-tui"], {
        cwd: root,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });
      return await child.exited;
    },
    catch: () => new InstallerSystemFailed({ message: "Could not launch the terminal console." }),
  });
  return launched.andThen((code) =>
    code === 0
      ? Result.ok()
      : Result.err(
          new InstallerSystemFailed({ message: "The terminal console exited unsuccessfully." }),
        ),
  );
}
