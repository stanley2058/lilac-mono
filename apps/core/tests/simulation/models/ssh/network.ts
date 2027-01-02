import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Domain } from "../../engine/decisions";
import type { Generation, Simulation } from "../../engine/simulation";
import { label, RunnerProcess, type CommandHost } from "../runner/process";
import { SshLine, type SshClient } from "./line";
import { Machine, type RemoteCommand } from "./machine";
import { destinationOf, programOf } from "./programs";

/** What the configuration calls the host. Which machine that is can change. */
export const ALIAS = "box";

/** What a user does with the configuration in the middle of the work. */
const EDITS: Domain = ["none", "moves", "leaves", "is-described"];
const EDITED_AFTER: Domain = [3_000, 0, 20_000, 60_000, 100_000];

type Target = { readonly machine: Machine | undefined; readonly from: number };
type Running = { readonly line: SshLine; isRunning: boolean };

/** The machines that the alias can name, and every `ssh` that Core starts. */
export class SshNetwork {
  readonly machines: readonly Machine[];
  readonly commands: RemoteCommand[] = [];
  /** What a runner has to print when it is missing. Nobody else may see them. */
  readonly tokens = new Set<string>();
  readonly configFile: string;
  readonly #targets: Target[] = [];
  readonly #programs = new Map<number, Running>();
  #isUsed = false;

  constructor(
    private readonly simulation: Simulation,
    private readonly directory: string,
    private readonly local: CommandHost,
  ) {
    const system = {
      nextPid: () => local.nextPid(),
      started: (command: RemoteCommand) => {
        this.commands.push(command);
        // For the checks that hold wherever a command runs.
        local.commands.push(command);
      },
    };
    this.machines = [1, 2].map(
      (number) =>
        new Machine(
          simulation,
          `box-${number}`,
          `10.0.0.${number}`,
          path.join(directory, "machines", `box-${number}`),
          system,
        ),
    );
    this.configFile = path.join(directory, "ssh-config");
    this.#name(this.machines[0], "");
  }

  /** Whether the alias has named the machine at some time since then. */
  hasBeen(machine: string, since: number): boolean {
    return this.#targets.some(
      (target, index) =>
        target.machine?.name === machine && (this.#targets[index + 1]?.from ?? Infinity) >= since,
    );
  }

  /** Starts `ssh` for a session of the runner. */
  open(generation: Generation, args: readonly string[]): RunnerProcess {
    const pid = this.local.nextPid();
    const child: RunnerProcess = new RunnerProcess(
      pid,
      (message) => line.send(label(message), message),
      () => line.close(),
      () => line.kill("SIGKILL"),
    );
    const line = this.#start(generation, pid, args, {
      output: (bytes) => void child.stdout.push(bytes),
      errors: (text) => void child.stderr.push(text),
      finish: (code, signal) => child.finish(signal ? null : code, signal),
    });
    return child;
  }

  /** Starts `ssh` for one command, as `Bun.spawn` does. */
  run(generation: Generation, args: readonly string[]): object {
    const pid = this.local.nextPid();
    const exited = Promise.withResolvers<number>();
    const [stdout, output] = pipe();
    const [stderr, errors] = pipe();
    this.#start(generation, pid, args, {
      output: (bytes) => output.enqueue(bytes),
      errors: (text) => errors.enqueue(Buffer.from(text)),
      finish(code) {
        output.close();
        errors.close();
        exited.resolve(code);
      },
    });
    return { pid, stdout, stderr, exited: exited.promise };
  }

  /** Sends a signal to an `ssh` or its group. False when it is none of them. */
  kill(pid: number, signal: NodeJS.Signals | number | undefined): boolean {
    const program = this.#programs.get(Math.abs(pid));
    if (!program) return false;
    if (!program.isRunning) throw Object.assign(new Error("kill() failed"), { code: "ESRCH" });
    if (signal !== "SIGTERM" && signal !== "SIGKILL")
      return this.simulation.defect(`${signal} for ssh is not simulated`);
    program.line.kill(signal);
    return true;
  }

  #start(generation: Generation, pid: number, args: readonly string[], client: SshClient): SshLine {
    const { alias, words } = destinationOf(args);
    const program = programOf(words);
    if (alias !== ALIAS || !program)
      return generation.unsupported(`ssh to ${alias} with ${words.slice(0, 2).join(" ")}`);
    if (program.kind === "serve") this.tokens.add(program.token);
    this.#expectEdit();
    const running = { isRunning: true };
    // `ssh` reads the configuration itself. An alias that is gone is looked up in the DNS, which does not know it.
    const { machine } = this.#targets.at(-1)!;
    const line = new SshLine(
      this.simulation,
      generation,
      machine ?? this.machines[0]!,
      machine !== undefined,
      program,
      {
        ...client,
        finish(code, signal) {
          running.isRunning = false;
          client.finish(code, signal);
        },
      },
    );
    this.#programs.set(pid, Object.assign(running, { line }));
    return line;
  }

  #expectEdit(): void {
    if (this.#isUsed) return;
    this.#isUsed = true;
    const { simulation } = this;
    const edit = simulation.choose("alias:edit", EDITS);
    if (edit === "none") return;
    const after = Number(simulation.choose("alias:after", EDITED_AFTER));
    this.local.clock.after("a user edits the SSH config", after, () => {
      if (edit === "moves") this.#name(this.machines[1], "");
      if (edit === "leaves") {
        // Core logs what then fails.
        simulation.disturb(0);
        this.#name(undefined, "");
      }
      if (edit === "is-described") this.#name(this.machines[0], "# the same machine\n");
    });
  }

  #name(machine: Machine | undefined, comment: string): void {
    this.#targets.push({ machine, from: this.simulation.now });
    const host = machine
      ? `Host ${ALIAS}\n  HostName ${machine.address}\n`
      : "Host another\n  HostName 10.0.0.9\n";
    writeFileSync(this.configFile, `${comment}${host}`);
  }
}

function pipe(): readonly [
  ReadableStream<Uint8Array>,
  ReadableStreamDefaultController<Uint8Array>,
] {
  let writer!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => void (writer = controller),
  });
  return [stream, writer];
}
