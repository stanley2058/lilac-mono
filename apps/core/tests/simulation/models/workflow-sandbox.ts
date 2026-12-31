import { AsyncLocalStorage } from "node:async_hooks";
import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { Result } from "better-result";
import { ProgramRejection } from "../engine/run-case";
import type { Generation } from "../engine/simulation";
import { Pipe, type SandboxFaults, type SandboxStart } from "./workflow-sandbox-faults";

const START_MS = 30;
const DEATH_MS = 50;
/** As a program ends that the system kills for its memory. */
const KILLED = 137;
const HEALTHY: SandboxStart = { name: "sandbox", fault: "none" };
/** It freezes the built-in objects of its process, which is this one. */
const LOCK_DOWN = "\n  lockDownPrimordials();\n";
const AsyncFunction = (async () => {}).constructor as new (
  ...parts: string[]
) => (...values: unknown[]) => Promise<void>;

/** Runs production's sandbox program inside this process, with pipes instead of a subprocess. */
export async function loadWorkflowSandbox(child: string, faults?: SandboxFaults) {
  const program = (await Bun.file(child).text()).replace(/^import .*$/gmu, "");
  if (program.split(LOCK_DOWN).length !== 2) throw new Error(`${child} has changed its lock down`);
  const run = new AsyncFunction(
    "AsyncLocalStorage",
    "captureError",
    "Result",
    "Bun",
    "process",
    "Error",
    program.replace(LOCK_DOWN, "\n"),
  );
  return (generation: Generation) => (command: readonly string[]) => {
    if (command.at(-1) !== child)
      return generation.unsupported(`Bun.spawn of ${command.join(" ")}`);
    const { name, fault } = faults?.start(generation) ?? HEALTHY;
    const stdin = new Pipe(generation, fault);
    const stdout = new Pipe(generation, fault);
    const stderr = new Pipe(generation);
    const exited = Promise.withResolvers<number>();
    let hangs = false;
    let dying = false;
    const exit = (code: number): void => {
      faults?.ended(name);
      stdin.close();
      stdout.end();
      stderr.end();
      exited.resolve(code);
    };
    const process = { exitCode: 0 };
    /** Its first call is the last thing that it writes, or half of that. */
    const die = (text: string): void => {
      dying = true;
      faults?.deaths.push(name);
      stdout.write(fault === "tears" ? text.slice(0, text.length / 2) : text);
      generation.after(`${name} dies`, DEATH_MS, () => exit(KILLED));
    };
    const write = (text: string): void => {
      if (hangs || dying) return;
      if (fault === "dies" || fault === "tears") die(text);
      else stdout.write(text);
    };
    const start = generation.after("sandbox starts", START_MS, () => {
      const writer = { write, flush() {}, end() {} };
      const bun = { stdin: { stream: () => stdin }, stdout: { writer: () => writer } };
      // An unhandled rejection does not end a Bun program, but the program then exits with 1.
      class ChildError extends ProgramRejection {
        constructor(message: string) {
          super(message, () => {
            stderr.write(message);
            process.exitCode = 1;
          });
        }

        static override [Symbol.hasInstance](value: unknown): boolean {
          return Object(value) instanceof Error;
        }
      }
      const finish = (code: number): void => {
        if (!hangs && !dying) exit(code);
      };
      void run(AsyncLocalStorage, captureError, Result, bun, process, ChildError).then(
        () => finish(process.exitCode),
        (error: Error) => {
          stderr.write(error.message);
          finish(1);
        },
      );
    });
    return {
      stdin,
      stdout,
      stderr,
      exited: exited.promise,
      kill(signal: string) {
        if (fault === "ignores SIGTERM" && signal === "SIGTERM") {
          hangs = true;
          return;
        }
        start.cancel();
        exit(signal === "SIGKILL" ? KILLED : 143);
      },
    };
  };
}
