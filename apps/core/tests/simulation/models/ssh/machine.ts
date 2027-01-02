import path from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import type { Generation, Simulation } from "../../engine/simulation";
import { Clock } from "../runner/clock";
import type { Command } from "../runner/command";
import type { Host } from "../runner/session";
import { createWorkspace, NOTES } from "../tools/workspace";
import type { SshLine } from "./line";
import { runnersIn, translateProbe, type HostProgram } from "./programs";

/** A command on a host and the connection over which it was asked for. */
export type RemoteCommand = {
  readonly command: Command;
  /** What the connection calls it. */
  readonly id: number;
  readonly machine: Machine;
  readonly line: SshLine;
  readonly generation: Generation;
  readonly env: Readonly<Record<string, string | undefined>>;
};

const BOOTS_AFTER: readonly [number, ...number[]] = [20_000, 3_000, 90_000];

/** A computer that Core reaches over SSH, with files and processes of its own. */
export class Machine {
  readonly clock: Clock;
  readonly workspace: string;
  /** The files of the runners that are installed here. */
  readonly installed = new Set<string>();
  readonly #lines = new Set<SshLine>();
  readonly #commands = new Set<Command>();
  #isUp = true;

  constructor(
    private readonly simulation: Simulation,
    readonly name: string,
    readonly address: string,
    readonly home: string,
    private readonly system: {
      nextPid(): number;
      started(command: RemoteCommand): void;
    },
  ) {
    this.clock = new Clock(simulation);
    this.workspace = createWorkspace(home);
    // Its files tell which machine they are on.
    const notes = path.join(this.workspace, NOTES);
    const text = readFileSync(notes, "utf8");
    writeFileSync(notes, text.replaceAll(/^line \d+$/gmu, `$& on ${name}`));
  }

  get isUp(): boolean {
    return this.#isUp;
  }

  connect(line: SshLine): void {
    this.#lines.add(line);
  }

  /** What the runner behind this connection finds on the machine. */
  hostFor(line: SshLine, generation: Generation): Host {
    const { clock, home, name, simulation, system } = this;
    return {
      clock,
      home,
      simulation,
      nextPid: () => system.nextPid(),
      started: (command, env, id) => {
        this.#commands.add(command);
        system.started({ command, id, machine: this, line, generation, env });
      },
      translate: (script) => translateProbe(script, home, name),
      unsupported: (what) => simulation.defect(`${name} needs what is not simulated: ${what}`),
    };
  }

  probe({ hashes }: Extract<HostProgram, { kind: "probe" }>): string {
    const base = runnersIn(this.home);
    const found = hashes.filter((hash) => this.installed.has(this.#fileOf(hash)));
    return [
      "platform Linux x86_64",
      `base ${base}`,
      "gzip",
      ...found.map((hash) => `installed ${hash}`),
      "",
    ].join("\n");
  }

  install({ hash }: Extract<HostProgram, { kind: "upload" }>): string {
    this.installed.add(this.#fileOf(hash));
    return "lilac-remote 0.1.0\n";
  }

  /** Everything that runs is gone at once. Who is connected hears of it only when the machine is back. */
  reboot(): void {
    const { simulation, name } = this;
    const ms = Number(simulation.choose(`ssh:${simulation.uniqueId(name)} boots`, BOOTS_AFTER));
    simulation.note(`${name} loses its power for ${ms} ms`);
    simulation.disturb(ms);
    this.#isUp = false;
    const lines = [...this.#lines];
    this.#lines.clear();
    for (const line of lines) line.loseMachine();
    for (const command of this.#commands) if (command.isAlive) command.signal("SIGKILL");
    this.#commands.clear();
    this.clock.after(`${name} is back`, ms, () => {
      this.#isUp = true;
      for (const line of lines) line.meetStranger();
    });
  }

  #fileOf(hash: string): string {
    return path.join(runnersIn(this.home), hash, "lilac-remote");
  }
}
