import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";
import { running } from "../../engine/globals";
import type { Generation, Simulation } from "../../engine/simulation";
import { Clock } from "./clock";
import type { Command } from "./command";
import { decodeClientFrame, type ClientMessage } from "./frames";
import { RunnerSession, type Host } from "./session";
import { ToolClient } from "./tool-client";

/** Above the largest process ID of Linux, so that no signal for one can reach a real process. */
const FIRST_PID = 5_000_000;

/** A command and the life of Core that started it. */
export type StartedCommand = { readonly command: Command; readonly generation: Generation };

/** What Core gets from `spawn` for `lilac-remote serve`. Each write and each frame is one message. */
export class RunnerProcess extends EventEmitter {
  readonly stdin: Writable;
  readonly stdout = new Readable({ read() {} });
  readonly stderr = new Readable({ read() {} });

  constructor(
    readonly pid: number,
    send: (message: ClientMessage) => void,
    hangUp: () => void,
    private readonly killRunner: () => void,
  ) {
    super();
    this.stdin = new Writable({
      write(chunk: Buffer, _encoding, written) {
        send(decodeClientFrame(chunk));
        written();
      },
      final(finished) {
        hangUp();
        finished();
      },
    });
  }

  finish(code: number | null, signal: string | null): void {
    this.stdout.push(null);
    this.stderr.push(null);
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
  }

  kill(signal?: string): boolean {
    if (signal !== "SIGKILL") return running.getStore()!.unsupported(`${signal} for a runner`);
    this.killRunner();
    return true;
  }

  ref(): void {}

  unref(): void {}
}

/** The host on which Core runs, as far as it runs commands and changes files for the agent. */
export class CommandHost implements Host {
  readonly clock: Clock;
  readonly commands: StartedCommand[] = [];
  readonly tools = new ToolClient();
  readonly #sessions: Array<{ readonly session: RunnerSession; readonly generation: Generation }> =
    [];
  #pid = FIRST_PID;
  #starting: Generation | undefined;

  constructor(
    readonly simulation: Simulation,
    readonly home: string,
  ) {
    this.clock = new Clock(simulation);
  }

  nextPid(): number {
    this.#pid += 1;
    return this.#pid;
  }

  started(command: Command): void {
    this.commands.push({ command, generation: this.#starting! });
  }

  readonly unsupported = (what: string): never =>
    this.simulation.defect(`The runner needs something that is not simulated: ${what}`);

  /** The runners of this life of Core that have not ended. */
  sessionsOf(generation: Generation): readonly RunnerSession[] {
    return this.#sessions
      .filter((open) => open.generation === generation && !open.session.isGone)
      .map(({ session }) => session);
  }

  /** Starts a runner for the life of Core that asks for it. */
  open(generation: Generation): RunnerProcess {
    const name = this.simulation.uniqueId("runner");
    const link = name.replace("~", "/");
    let hasEnded = false;
    const act = (work: () => void): void => {
      this.#starting = generation;
      work();
    };
    const child = new RunnerProcess(
      this.nextPid(),
      (message) =>
        generation.deliver(link, ">", label(message), () => act(() => session.receive(message))),
      () => this.#hangUp(generation, link, () => session.end()),
      () => this.clock.after(`${name} is killed`, 0, () => session.die()),
    );
    const session = new RunnerSession(name, this, {
      send(what, bytes) {
        if (!generation.alive) return;
        generation.deliver(link, "<", what, () => void child.stdout.push(bytes));
      },
      exit(code, signal) {
        hasEnded = true;
        if (generation.alive)
          generation.deliver(link, "<", "exit", () => child.finish(code, signal));
      },
      tools: (use, answered) => this.tools.use(generation, use, answered),
    });
    this.#sessions.push({ session, generation });
    if (this.simulation.choose(`runner:${name} starts`, ["works", "dies"]) === "dies")
      session.die();
    generation.onEnd(() => {
      if (!hasEnded) this.#hangUp(generation, link, () => session.end());
    });
    return child;
  }

  #hangUp(generation: Generation, link: string, end: () => void): void {
    generation.hangUp(link, end);
  }
}

export function label({ kind, id, payload }: ClientMessage): string {
  if (kind !== "request") return id === 0 ? kind : `${kind} ${id}`;
  return `${(JSON.parse(payload.toString()) as { op: string }).op} ${id}`;
}
