import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { running, simulateProgram } from "../../engine/globals";
import type { Generation } from "../../engine/simulation";
import { ALIAS, type SshNetwork } from "./network";

/** What production remembers of its hosts lives as long as these modules. */
export type SshProduction = {
  readonly runners: {
    sshRunner(host: string): { close(): Promise<void> };
    resetSshRunner(host: string): Promise<void>;
  };
  readonly deploy: { invalidateRemoteRunner(host: string): void };
};

type Binaries = {
  readonly REMOTE_RUNNER_TARGETS: readonly string[];
  hostRunnerTarget(): string | undefined;
  remoteRunnerBinaryPath(target: string): string;
};
type LoadBinary = { loadRemoteRunnerBinary(target: string): Promise<unknown> };

/**
 * Production reads and packs each runner once in a process. It does that here, so that the first case is like the
 * others. The simulated machines start none of them, so most are stand-ins, and that of this host stays as it is for
 * other tests in this process.
 */
async function loadBinaries(binaries: Binaries, { loadRemoteRunnerBinary }: LoadBinary) {
  const { file } = Bun;
  const own = binaries.remoteRunnerBinaryPath(binaries.hostRunnerTarget() ?? "");
  const hasOwn = await file(own).exists();
  const bun = Bun as { file: unknown };
  bun.file = (...args: Parameters<typeof file>) => {
    const name = String(args[0]);
    if (path.basename(name) !== "lilac-remote" || (hasOwn && name === own)) return file(...args);
    return new Blob([name.split("/").at(-2)!]);
  };
  try {
    await Promise.all(binaries.REMOTE_RUNNER_TARGETS.map(loadRemoteRunnerBinary));
  } finally {
    bun.file = file;
  }
}

export async function loadSsh(root: string): Promise<SshProduction> {
  const execution = path.join(root, "packages/execution");
  const source = path.join(execution, "src/ssh");
  const binaries = await import(Bun.resolveSync("@stanley2058/lilac-remote-runner", execution));
  await loadBinaries(
    binaries as Binaries,
    (await import(path.join(source, "remote-runner-binaries.ts"))) as LoadBinary,
  );
  return {
    runners: await import(path.join(source, "ssh-runner.ts")),
    deploy: await import(path.join(source, "remote-runner-deploy.ts")),
  };
}

/** A new process knows no connection and no installed runner. */
function forget({ runners, deploy }: SshProduction): void {
  // The process that had opened the connection is gone, so nobody can close it.
  runners.sshRunner(ALIAS).close = () => Promise.resolve();
  void runners.resetSshRunner(ALIAS);
  deploy.invalidateRemoteRunner(ALIAS);
}

/** Connects the SSH client of production to the simulated machines. Install the runner first. */
export function installSsh(
  network: SshNetwork,
  production: SshProduction,
): Disposable & { begin(generation: Generation): void } {
  const { spawn } = childProcess;
  const { kill } = process;
  const configured = process.env.LILAC_SSH_CONFIG_PATH;
  process.env.LILAC_SSH_CONFIG_PATH = network.configFile;
  childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
    const generation = running.getStore();
    const [program, options] = args as unknown as [string, readonly string[]];
    if (!generation || program !== "ssh") return spawn(...args);
    generation.requireLive("spawn");
    return network.open(generation, options);
  }) as unknown as typeof spawn;
  process.kill = (pid, signal?: NodeJS.Signals | number) =>
    network.kill(pid, signal) || kill.call(process, pid, signal);
  syncBuiltinESMExports();
  return {
    begin(generation) {
      forget(production);
      simulateProgram(generation, "ssh", ([, ...args]) => network.run(generation, args));
    },
    [Symbol.dispose]() {
      forget(production);
      childProcess.spawn = spawn;
      process.kill = kill;
      if (configured === undefined) delete process.env.LILAC_SSH_CONFIG_PATH;
      else process.env.LILAC_SSH_CONFIG_PATH = configured;
      syncBuiltinESMExports();
    },
  };
}
