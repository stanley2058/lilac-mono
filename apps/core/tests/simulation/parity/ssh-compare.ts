import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { sshExecBash } from "@stanley2058/lilac-execution/ssh/ssh-exec";
import { SeededChooser } from "../engine/decisions";
import { installVirtualGlobals } from "../engine/globals";
import { installFollowedFiles } from "../engine/host-files";
import { SimulatedProcess } from "../engine/process";
import { Simulation } from "../engine/simulation";
import { loadGuestShell } from "../models/runner/guest-shell";
import { installRunner, type RunnerModule } from "../models/runner/install";
import { CommandHost } from "../models/runner/process";
import { installSsh, loadSsh } from "../models/ssh/install";
import { ALIAS, SshNetwork } from "../models/ssh/network";
import { programOf } from "../models/ssh/programs";

const LIMITS = { events: 100_000, eventsPerInstant: 5_000, virtualMs: 60 * 60_000 };

/** A host that the client of production reaches, and what a case has to know of it. */
export type PlayedHost = {
  readonly name: string;
  readonly home: string;
  readonly exec: typeof sshExecBash;
  /** Ends the connection, as a long silence does. */
  disconnect(): Promise<void>;
  removeRunner(): Promise<void>;
};

/** Runs commands that end, fail, do not start and take too long. Returns what the client says of each. */
async function playHost(host: PlayedHost): Promise<readonly string[]> {
  const said: string[] = [];
  const run = async (cmd: string, options: { cwd?: string; timeoutMs?: number } = {}) => {
    const ran = await host.exec({ host: host.name, cmd, maxOutputChars: 1_000, ...options });
    const { durationMs: _durationMs, ...result } = ran;
    const text = JSON.stringify(result).replaceAll(host.home, "HOME").replaceAll(host.name, "HOST");
    said.push(`${cmd}: ${text}`);
  };
  await run("echo 'out'; echo 'err' >&2; exit 3");
  await run("echo 'mark' >> marks", { cwd: "~" });
  said.push(await Bun.file(path.join(host.home, "marks")).text());
  await run("echo 'never'", { cwd: "~/absent" });
  await run("echo 'first'; sleep 60; echo 'last'", { timeoutMs: 1_000 });
  await host.disconnect();
  await run("echo 'after a silence'");
  await host.disconnect();
  await host.removeRunner();
  await run("echo 'after the runner was removed'");
  return said;
}

function kindOfCall(script: string): string {
  return programOf(["sh", "-c", script, "", ""])?.kind ?? script;
}

async function playOnModel(root: string, exec: typeof sshExecBash): Promise<readonly string[]> {
  const execution = path.join(root, "packages/execution");
  const module = (await import(
    Bun.resolveSync("@stanley2058/lilac-remote-runner", execution)
  )) as RunnerModule;
  const production = await loadSsh(root);
  const guestShell = await loadGuestShell(execution);
  const directory = await mkdtemp(path.join(tmpdir(), "lilac-ssh-parity-"));
  try {
    const simulation = new Simulation(new SeededChooser(1, {}), LIMITS);
    const local = new CommandHost(simulation, directory);
    const network = new SshNetwork(simulation, directory, local);
    const [machine] = network.machines;
    let said: readonly string[] | undefined;
    using _runner = installRunner({ host: local, directory, module, guestShell });
    using ssh = installSsh(network, production);
    using _globals = installVirtualGlobals(() => {});
    using _files = installFollowedFiles(directory);
    const core = new SimulatedProcess(simulation, "core", (generation) => {
      ssh.begin(generation);
      return generation.task("plays", async () => {
        said = await playHost({
          name: ALIAS,
          home: machine!.home,
          exec,
          disconnect: () => production.runners.sshRunner(ALIAS).close(),
          removeRunner: async () => machine!.installed.clear(),
        });
      });
    });
    try {
      core.startAfter(0);
      while (!said) {
        const event = await simulation.step(core.generation ? [core.generation] : []);
        if (event === undefined)
          throw new Error(`The play stands still:\n${simulation.trace.at(-1)}`);
      }
    } finally {
      core.reclaim();
    }
    const programs = simulation.trace.flatMap(
      (line) => /ssh(?:~\d+)? goes to box-1 to (\w+)/u.exec(line)?.[1] ?? [],
    );
    return [...said, programs.join(", ")];
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Plays the same case on a simulated host and on the given one. */
export async function compareHosts(
  root: string,
  real: PlayedHost,
  callsOf: () => Promise<readonly string[]>,
): Promise<{ readonly model: readonly string[]; readonly real: readonly string[] }> {
  const model = await playOnModel(root, real.exec);
  const said = await playHost(real);
  return { model, real: [...said, (await callsOf()).map(kindOfCall).join(", ")] };
}
