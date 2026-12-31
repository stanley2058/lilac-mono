import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import type { JobProcessLaunch } from "@stanley2058/lilac-execution/jobs/job-service";
import type { Result as ResultType } from "better-result";
import { running } from "../engine/globals";
import type { Generation, Simulation } from "../engine/simulation";
import type { Production } from "../production";

export type CommandSpec = JobProcessLaunch["spec"];
type Stream = "stdout" | "stderr";
type Controls = {
  acknowledge(stream: Stream, bytes: number): void;
  terminate(): void;
  kill(): void;
  release(): void;
};
type RunnerProcess = {
  receiveOutput(stream: Stream, chunk: Uint8Array): void;
  endOutput(stream: Stream): void;
  receiveExit(exit: { readonly code: number | null; readonly signal: string | null }): void;
  lose(): void;
};
type Failure = { readonly phase: "reply"; readonly code: string; readonly message: string };
type Spawned = ResultType<RunnerProcess, Error>;
/** What is used here of @stanley2058/lilac-remote-runner, on which only packages/execution depends. */
export type RemoteRunner = {
  readonly localRunner: { spawn(spec: CommandSpec, signal?: AbortSignal): Promise<Spawned> };
  readonly RunnerProcess: new (
    pid: number,
    controls: Controls,
    onRelease: () => void,
  ) => RunnerProcess;
  readonly RunnerFailure: new (failure: Failure) => Error;
};

const FIRST_PID = 5_000;
const TERMINATED = 143;
const KILLED = 137;

/** What a command does when it runs. */
export type Program = {
  /** What decisions, the trace and the scenario call it. */
  readonly name: string;
  /** How long the host takes to start it, or that it cannot. */
  readonly startsAfter: number | "never";
  /** How long it runs when nobody ends it. Without a number it goes on for ever. */
  readonly ms: number | undefined;
  readonly exitCode: number;
  /** What it writes, spread over its time. The last piece comes with its end. */
  readonly output: readonly string[];
  readonly heedsSigterm: boolean;
  /** How long it outlives a Core that ends without stopping it. A runner that is frozen never ends it. */
  readonly outlivesCore: number | "for ever";
  /** The runner of the command breaks down after this. Nobody then learns how the command ends. */
  readonly runnerLostAfter: number | undefined;
};

export type ChildProcess = {
  readonly pid: number;
  readonly program: Program;
  /** The life of Core that started it. */
  readonly generation: Generation;
  readonly startedAt: number;
  endedAt: number | undefined;
  /** 128 plus the signal, when a signal has ended it. */
  exitCode: number | undefined;
  /** Whether Core has heard how it ended. */
  isReported: boolean;
};

export async function loadRemoteRunner({ root }: Production): Promise<RemoteRunner> {
  const execution = path.join(root, "packages/execution");
  return import(Bun.resolveSync("@stanley2058/lilac-remote-runner", execution));
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * The processes of the host that Core starts for its commands. Each has a runner of its own between them, as
 * apps/remote-runner gives it one. They outlive a Core that ends, for as long as their program says.
 *
 * Whatever production starts over the local runner comes here, so a real tool can take the place of a simulated one.
 */
export class SimulatedProcesses implements Disposable {
  readonly all: ChildProcess[] = [];
  readonly #release: () => void;

  constructor(
    private readonly simulation: Simulation,
    private readonly runner: RemoteRunner,
    private readonly Result: Production["Result"],
    private readonly programOf: (spec: CommandSpec) => Program,
  ) {
    this.#release = this.#install();
  }

  /** The processes that still run. */
  get alive(): readonly ChildProcess[] {
    return this.all.filter(({ endedAt }) => endedAt === undefined);
  }

  [Symbol.dispose](): void {
    this.#release();
  }

  /** Production asks the host about its processes over these. */
  #install(): () => void {
    const { localRunner } = this.runner;
    const host = { read: fs.readFileSync, kill: process.kill };
    const { spawn } = localRunner;
    localRunner.spawn = (spec, signal) => {
      const generation = running.getStore();
      if (!generation) return Reflect.apply(spawn, localRunner, [spec, signal]);
      return this.#spawn(generation, spec, signal);
    };
    fs.readFileSync = ((file: string, options: "utf8") => {
      const pid = running.getStore() && /^\/proc\/(\d+)\/stat$/u.exec(String(file))?.[1];
      return pid ? this.#stat(Number(pid)) : host.read(file, options);
    }) as typeof fs.readFileSync;
    process.kill = (pid, signal) => {
      if (!running.getStore()) return host.kill.call(process, pid, signal);
      return this.#killGroup(-pid, String(signal));
    };
    syncBuiltinESMExports();
    return () => {
      Reflect.deleteProperty(localRunner, "spawn");
      fs.readFileSync = host.read;
      process.kill = host.kill;
      syncBuiltinESMExports();
    };
  }

  #find(pid: number): ChildProcess {
    const child = this.alive.find((candidate) => candidate.pid === pid);
    if (!child) throw Object.assign(new Error("ESRCH: no such process"), { code: "ESRCH" });
    return child;
  }

  /** As in proc(5). The time of the start is field 22. */
  #stat(pid: number): string {
    const { startedAt } = this.#find(pid);
    return `${pid} (bash) S ${Array.from({ length: 18 }, () => 0).join(" ")} ${startedAt} 0`;
  }

  #killGroup(pid: number, signal: string): true {
    this.#signal(this.#find(pid), signal);
    return true;
  }

  #signal(child: ChildProcess, signal: string): void {
    if (child.endedAt !== undefined) return;
    const { name, heedsSigterm } = child.program;
    this.simulation.note(`${name} gets ${signal}`);
    if (signal === "SIGKILL") this.#end(child, KILLED);
    else if (heedsSigterm) this.#end(child, TERMINATED);
  }

  #end(child: ChildProcess, exitCode: number): void {
    child.endedAt = this.simulation.now;
    child.exitCode = exitCode;
    this.simulation.note(`${child.program.name} ends with ${exitCode}`);
  }

  /** The host does something in its own time, whether Core is there or not. */
  #later(child: ChildProcess, what: string, ms: number, act: () => void): void {
    this.simulation.schedule({
      id: `${child.program.name} ${what}`,
      at: this.simulation.now + ms,
      owner: undefined,
      run: () => {
        if (child.endedAt === undefined) act();
      },
    });
  }

  #spawn(generation: Generation, spec: CommandSpec, signal?: AbortSignal): Promise<Spawned> {
    const { runner, simulation, Result } = this;
    const program = this.programOf(spec);
    const { name, startsAfter } = program;
    const started = Promise.withResolvers<Spawned>();
    const fail = (code: string, message: string): void =>
      started.resolve(Result.err(new runner.RunnerFailure({ phase: "reply", code, message })));
    const starting = generation.after(
      `${name} starts`,
      startsAfter === "never" ? 0 : startsAfter,
      () => {
        signal?.removeEventListener("abort", abort);
        if (startsAfter === "never") {
          fail("spawn:EAGAIN", "Resource temporarily unavailable");
          return;
        }
        const child: ChildProcess = {
          pid: FIRST_PID + this.all.length,
          program,
          generation,
          startedAt: simulation.now,
          endedAt: undefined,
          exitCode: undefined,
          isReported: false,
        };
        this.all.push(child);
        simulation.note(`${name} runs`);
        generation.onEnd(() => {
          if (program.outlivesCore !== "for ever")
            this.#later(child, "loses its runner", program.outlivesCore, () =>
              this.#end(child, KILLED),
            );
        });
        started.resolve(Result.ok(this.#connect(child)));
      },
    );
    const abort = (): void => {
      starting.cancel();
      fail("ABORT_ERR", "The operation was aborted");
    };
    signal?.addEventListener("abort", abort, { once: true });
    return started.promise;
  }

  /** What Core holds of a process: its output, its end, and the means to end it. */
  #connect(child: ChildProcess): RunnerProcess {
    const { simulation } = this;
    const { generation, program } = child;
    const { name, ms, output, exitCode, runnerLostAfter } = program;
    let isOpen = true;
    const tell = (what: string, receive: () => void): void => {
      simulation.schedule({
        id: `${generation.id}<${name} ${what}`,
        at: simulation.now,
        owner: generation,
        channel: `${generation.id}<${name}`,
        run: () => {
          if (isOpen) receive();
        },
      });
    };
    const signalled = (signal: string) => (): void => {
      this.#signal(child, signal);
      report();
    };
    let isTold = false;
    const report = (): void => {
      if (child.endedAt === undefined || isTold) return;
      isTold = true;
      tell("has ended", () => {
        child.isReported = true;
        command.endOutput("stdout");
        command.endOutput("stderr");
        command.receiveExit({ code: child.exitCode!, signal: null });
      });
    };
    const command = new this.runner.RunnerProcess(
      child.pid,
      {
        acknowledge() {},
        terminate: signalled("SIGTERM"),
        kill: signalled("SIGKILL"),
        release: signalled("SIGKILL"),
      },
      () => {
        isOpen = false;
      },
    );
    const last = output.length - 1;
    for (const [index, text] of output.entries()) {
      if (index === last && ms === undefined) break;
      const at = index === 0 ? 0 : Math.floor(((ms ?? 1_000) * index) / last);
      this.#later(child, `writes ${index + 1}`, at, () => {
        tell(`says ${index + 1}`, () => command.receiveOutput("stdout", encode(text)));
        if (index < last) return;
        this.#end(child, exitCode);
        report();
      });
    }
    if (runnerLostAfter !== undefined)
      this.#later(child, "breaks its runner", runnerLostAfter, () => {
        this.#end(child, KILLED);
        isTold = true;
        tell("is lost", () => command.lose());
      });
    return command;
  }
}
