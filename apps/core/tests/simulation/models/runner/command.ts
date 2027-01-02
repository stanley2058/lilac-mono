import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Clock } from "./clock";
import type { Unsupported } from "./read";
import type { ToolAnswer, ToolUse } from "./tool-client";

export type StreamName = "stdout" | "stderr";
export type Exit = { readonly code: number | null; readonly signal: string | null };

/** What the runner hears of a command. */
export type CommandListener = {
  output(stream: StreamName, bytes: Buffer): void;
  exited(exit: Exit): void;
  /** Every process that could still write is gone. */
  closed(): void;
};

/** What a command runs in. */
export type Surroundings = {
  readonly cwd: string;
  readonly clock: Clock;
  readonly unsupported: Unsupported;
  /** Runs the `tools` program with the environment of the command. */
  tools(
    use: Pick<ToolUse, "callable" | "input">,
    answered: (answer: ToolAnswer | undefined) => void,
  ): () => void;
};

/** Prints the file, its digest, or what a server that it signs in to says. That server knows a digest too. */
type FileUse = "prints" | "digests" | "signs in";

type Step =
  | { readonly kind: "print"; readonly stream: StreamName; readonly text: string }
  | { readonly kind: "append"; readonly file: string; readonly text: string }
  | { readonly kind: "repeat"; readonly text: string; readonly times: number }
  | { readonly kind: "sleep"; readonly ms: number; readonly behind: boolean }
  | { readonly kind: "ignore" }
  | { readonly kind: "file"; readonly file: string; readonly how: FileUse }
  | { readonly kind: "tools"; readonly callable: string; readonly input: string }
  | { readonly kind: "exit"; readonly code: number };

/** The local wrapper that keeps a command from reading the input of the runner. */
const PREFIX = "exec 0>/dev/null; ";
const FORMS: ReadonlyArray<readonly [RegExp, (match: RegExpExecArray) => Step]> = [
  [/^echo '([^']*)'$/u, ([, text]) => ({ kind: "print", stream: "stdout", text: text! })],
  [/^echo '([^']*)' >&2$/u, ([, text]) => ({ kind: "print", stream: "stderr", text: text! })],
  [
    /^echo '([^']*)' >> (\S+)$/u,
    ([, text, file]) => ({ kind: "append", file: file!, text: text! }),
  ],
  [
    /^yes '([^']*)' \| head -n (\d+)$/u,
    ([, text, times]) => ({ kind: "repeat", text: text!, times: Number(times) }),
  ],
  [/^sleep ([\d.]+)$/u, ([, s]) => ({ kind: "sleep", ms: Number(s) * 1_000, behind: false })],
  [/^\(sleep ([\d.]+) &\)$/u, ([, s]) => ({ kind: "sleep", ms: Number(s) * 1_000, behind: true })],
  [/^trap '' TERM$/u, () => ({ kind: "ignore" })],
  [
    /^tools (\S+) --input='([^']*)'$/u,
    ([, callable, input]) => ({ kind: "tools", callable: callable!, input: input! }),
  ],
  [/^cat ([^\s'"]+)$/u, ([, file]) => ({ kind: "file", file: file!, how: "prints" })],
  [/^sha256sum < (\S+)$/u, ([, file]) => ({ kind: "file", file: file!, how: "digests" })],
  [
    /^curl -sH "Authorization: Bearer \$\(cat (\S+)\)" https:\/\/\S+$/u,
    ([, file]) => ({ kind: "file", file: file!, how: "signs in" }),
  ],
  [/^exit (\d+)$/u, ([, code]) => ({ kind: "exit", code: Number(code) })],
];

/** Reads the small part of the shell that the model of the language model uses. */
function parse(script: string, unsupported: Unsupported): Step[] {
  const body = script.startsWith(PREFIX) ? script.slice(PREFIX.length) : script;
  return body.split("; ").map((text) => {
    for (const [form, build] of FORMS) {
      const match = form.exec(text);
      if (match) return build(match);
    }
    return unsupported(`the command ${text}`);
  });
}

/** A shell with what it started. Its processes share one group, which a signal reaches as a whole. */
export class Command {
  readonly #steps: Step[];
  /** The processes that the shell has left behind, each with its end. */
  readonly #children = new Set<() => void>();
  #ignoresTerm = false;
  #exit: Exit | undefined;
  /** Of the last program. A script ends with it. */
  #code = 0;
  #cancelStep: () => void = () => {};
  #isClosed = false;

  constructor(
    readonly pid: number,
    readonly script: string,
    private readonly surroundings: Surroundings,
    private readonly listener: CommandListener,
  ) {
    this.#steps = parse(script, surroundings.unsupported);
  }

  /** Whether the shell itself still runs. */
  get isRunning(): boolean {
    return this.#exit === undefined;
  }

  /** How the shell has ended. */
  get exit(): Exit | undefined {
    return this.#exit;
  }

  /** Whether any process of it is left. */
  get isAlive(): boolean {
    return !this.#isClosed;
  }

  run(): void {
    for (;;) {
      const step = this.#steps.shift();
      if (!step) return this.#end({ code: this.#code, signal: null });
      this.#code = 0;
      switch (step.kind) {
        case "print":
          this.listener.output(step.stream, Buffer.from(`${step.text}\n`));
          break;
        case "append":
          fs.appendFileSync(path.resolve(this.surroundings.cwd, step.file), `${step.text}\n`);
          break;
        case "repeat":
          this.listener.output("stdout", Buffer.from(`${step.text}\n`.repeat(step.times)));
          break;
        case "ignore":
          this.#ignoresTerm = true;
          break;
        case "file":
          this.#useFile(step.file, step.how);
          break;
        case "tools":
          this.#cancelStep = this.surroundings.tools(step, (answer) => this.#hear(answer));
          return;
        case "exit":
          return this.#end({ code: step.code, signal: null });
        case "sleep":
          if (step.behind) {
            this.#leave(step.ms);
            break;
          }
          this.#cancelStep = this.surroundings.clock.after(
            `command ${this.pid} goes on`,
            step.ms,
            () => this.run(),
          );
          return;
      }
    }
  }

  #useFile(file: string, how: FileUse): void {
    const { cwd } = this.surroundings;
    const place = path.resolve(cwd, file);
    if (!fs.existsSync(place)) {
      const missing = `bash: ${file}: No such file or directory\n`;
      this.#code = how === "signs in" ? 0 : 1;
      return this.listener.output("stderr", Buffer.from(missing));
    }
    const content = fs.readFileSync(place);
    if (how === "prints") return this.listener.output("stdout", content);
    const digest = createHash("sha256").update(content).digest("hex");
    const said = how === "digests" ? `${digest}  -\n` : `{"account":"${digest}"}\n`;
    this.listener.output("stdout", Buffer.from(said));
  }

  signal(name: "SIGTERM" | "SIGKILL"): void {
    if (name === "SIGTERM" && this.#ignoresTerm) return;
    for (const cancel of this.#children) cancel();
    this.#children.clear();
    this.#cancelStep();
    if (this.isRunning) this.#end({ code: name === "SIGTERM" ? 143 : 137, signal: name });
    else this.#close();
  }

  /** SIGTERM, and SIGKILL when that has not helped after two seconds. */
  stop(): void {
    if (!this.isAlive) return;
    this.signal("SIGTERM");
    if (this.isAlive)
      this.surroundings.clock.after(`command ${this.pid} is killed`, 2_000, () =>
        this.signal("SIGKILL"),
      );
  }

  /** Prints an answer as the `tools` program does. The script goes on whether it failed or not. */
  #hear(answer: ToolAnswer | undefined): void {
    this.#cancelStep = () => {};
    const gone = { status: "error", error: { message: "The tool server is gone" } } as const;
    const { status, ...rest } = answer ?? gone;
    const [stream, said] =
      status === "ok"
        ? (["stdout", Object.values(rest)[0]] as const)
        : (["stderr", { status, ...rest }] as const);
    this.listener.output(stream, Buffer.from(`${JSON.stringify(said)}\n`));
    this.#code = status === "ok" ? 0 : 1;
    this.run();
  }

  #leave(ms: number): void {
    const cancel = this.surroundings.clock.after(`a child of command ${this.pid} ends`, ms, () => {
      this.#children.delete(cancel);
      this.#close();
    });
    this.#children.add(cancel);
  }

  #end(exit: Exit): void {
    this.#exit = exit;
    this.listener.exited(exit);
    this.#close();
  }

  #close(): void {
    if (this.#isClosed || this.isRunning || this.#children.size > 0) return;
    this.#isClosed = true;
    this.listener.closed();
  }
}
