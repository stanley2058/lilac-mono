import fs from "node:fs";
import type { DecisionValue, Domain } from "../../engine/decisions";
import type { Simulation } from "../../engine/simulation";
import type { Clock } from "./clock";
import { Command, type Exit, type StreamName, type Surroundings } from "./command";
import {
  CHUNK_BYTES,
  decodeAck,
  encodeHello,
  encodeReply,
  encodeServerFrame,
  WINDOW_BYTES,
  type ClientMessage,
  type Request,
  type ServerKind,
} from "./frames";
import {
  planAnchoredEdit,
  planEdit,
  type AnchoredEditRequest,
  type EditRequest,
  type PlannedEdit,
} from "./edit";
import { applyPatch, describePatch, type PatchRequest } from "./patch";
import { aborted, RunnerError } from "./paths";
import {
  grep,
  readFile,
  readFileBytes,
  type GrepRequest,
  type ReadBytesRequest,
  type ReadRequest,
} from "./read";
import type { ToolAnswer, ToolUse } from "./tool-client";

/** How long the host needs. A cancelled change is given up after 10 s, and a silent runner after 30 to 40 s. */
const WORK: Domain = [0, 5, 1_500, 12_000, 45_000];
/** The runner is killed, as by a host that is out of memory. */
const FATES: Domain = ["works", "dies-before", "dies-after"];
const COMMAND_FATES: Domain = ["works", "dies-before", 0, 500, 30_000];
const COMMANDS_END_MS = 5_000;

type Spawn = {
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly script?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly killTree: boolean;
};

/** Its host: the time, the choices of the case, and what is left when the runner ends. */
export type Host = {
  readonly clock: Clock;
  readonly simulation: Simulation;
  readonly home: string;
  nextPid(): number;
  started(command: Command, env: Spawn["env"], id: number): void;
  /** Puts a script that only this host gets into the words that the model of the shell knows. */
  translate?(script: string): string;
  unsupported(what: string): never;
};

type Wire = {
  send(label: string, bytes: Buffer): void;
  exit(code: number | null, signal: string | null): void;
  /** Brings a call of the `tools` program to the Core that started the runner. */
  readonly tools: (use: ToolUse, answered: (answer: ToolAnswer | undefined) => void) => () => void;
};

type FileCall = { readonly kind: "files"; isCancelled: boolean };
type StartingCall = { readonly kind: "starting"; isCancelled: boolean };
type ProcessCall = {
  readonly kind: "process";
  readonly command: Command;
  readonly killTree: boolean;
  readonly credit: Record<StreamName, number>;
  readonly waiting: Record<StreamName, Buffer>;
  readonly ended: Set<StreamName>;
  isReleased: boolean;
  isClosed: boolean;
};

/** One `lilac-remote serve`, as src/serve.rs and src/process.rs behave. */
export class RunnerSession {
  readonly #calls = new Map<number, FileCall | StartingCall | ProcessCall>();
  #isEnding = false;
  #isGone = false;

  constructor(
    readonly name: string,
    private readonly host: Host,
    private readonly wire: Wire,
  ) {
    wire.send("hello", encodeHello(host.home));
  }

  get isGone(): boolean {
    return this.#isGone;
  }

  /** Core has asked for a command, and has not heard yet whether it runs. */
  get isStartingCommand(): boolean {
    return [...this.#calls.values()].some(({ kind }) => kind === "starting");
  }

  receive({ kind, id, payload }: ClientMessage): void {
    if (this.#isGone || this.#isEnding) return;
    if (kind === "ping") return this.#send("pong", 0);
    if (kind === "request") return this.#start(id, JSON.parse(payload.toString()) as Request);
    const call = this.#calls.get(id);
    // It can cross the reply that ended its call.
    if (!call) return;
    if (call.kind !== "process") {
      if (kind === "cancel") call.isCancelled = true;
      else this.host.unsupported(`${kind} for a call of the runner`);
      return;
    }
    switch (kind) {
      case "ack": {
        const { stream, bytes } = decodeAck(payload);
        call.credit[stream] += bytes;
        return this.#flush(id, call, stream);
      }
      case "cancel":
      case "terminate":
        if (call.killTree && call.command.isRunning) return call.command.stop();
        return call.command.signal("SIGTERM");
      case "kill":
        return call.command.signal("SIGKILL");
      case "release":
        return this.#release(id, call);
      default:
        return this.host.unsupported(`${kind} for a command`);
    }
  }

  /** Core has closed the input, or is gone. Files change no more, and commands that run end. */
  end(): void {
    if (this.#isGone || this.#isEnding) return;
    this.#isEnding = true;
    this.#disconnect();
    if (this.#hasCommands()) {
      this.host.clock.after(`${this.name} waits no longer`, COMMANDS_END_MS, () =>
        this.#exit(0, null),
      );
      return;
    }
    this.#exit(0, null);
  }

  /** Its supervisors notice, and end the commands. */
  die(): void {
    if (this.#isGone) return;
    this.host.simulation.note(`${this.name} dies`);
    // It says nothing of what happens to its commands from here on.
    this.#isGone = true;
    this.#disconnect();
    this.wire.exit(null, "SIGKILL");
  }

  #disconnect(): void {
    for (const call of this.#calls.values()) {
      if (call.kind !== "process") call.isCancelled = true;
      else if (!call.isClosed) call.command.stop();
    }
  }

  #hasCommands(): boolean {
    return [...this.#calls.values()].some((call) => call.kind === "process" && !call.isClosed);
  }

  #exit(code: number | null, signal: string | null): void {
    if (this.#isGone) return;
    this.#isGone = true;
    this.wire.exit(code, signal);
  }

  #send(kind: ServerKind, id: number, payload: Uint8Array = Buffer.alloc(0)): void {
    if (!this.#isGone) this.wire.send(`${kind} ${id}`, encodeServerFrame(kind, id, payload));
  }

  #reply(
    id: number,
    reply: { readonly value: unknown } | { readonly error: object },
    bytes?: Uint8Array,
  ): void {
    this.#calls.delete(id);
    this.#send("replyPart", id, encodeReply(reply, bytes));
    this.#send("replyEnd", id);
  }

  #fail(id: number, { code, message }: RunnerError): void {
    this.#reply(id, { error: { code, message } });
  }

  #choose(kind: string, id: number, domain: Domain, about = ""): DecisionValue {
    return this.host.simulation.choose(`${kind}:${this.name}.${id}${about}`, domain);
  }

  /** Goes on now, or after the time that the case chose. */
  #work(id: number, about: string, next: () => void): void {
    const ms = Number(this.#choose("work", id, WORK, about));
    const go = (): void => {
      if (!this.#isGone) next();
    };
    if (ms === 0) go();
    else this.host.clock.after(`${this.name}.${id}${about} is done`, ms, go);
  }

  #start(id: number, request: Request): void {
    if (request.op === "spawn") return this.#spawn(id, request as unknown as Spawn);
    const call: FileCall = { kind: "files", isCancelled: false };
    this.#calls.set(id, call);
    const fate = this.#choose("runner", id, FATES);
    if (fate === "dies-before") return this.die();
    const reply = (value: unknown, bytes?: Uint8Array): void => {
      if (fate === "dies-after") this.die();
      else this.#reply(id, { value }, bytes);
    };
    this.#work(id, "", () => {
      if (call.isCancelled) return this.#fail(id, aborted());
      this.#operate(id, call, request, reply);
    });
  }

  #operate(
    id: number,
    call: FileCall,
    request: Request,
    reply: (value: unknown, bytes?: Uint8Array) => void,
  ): void {
    const { unsupported } = this.host;
    const fields: unknown = request;
    switch (request.op) {
      case "read_file":
        return reply(readFile(fields as ReadRequest, unsupported));
      case "read_file_bytes": {
        const { value, bytes } = readFileBytes(fields as ReadBytesRequest);
        return reply(value, bytes);
      }
      case "grep":
        return reply(grep(fields as GrepRequest, unsupported));
      case "parse_patch":
        return reply(describePatch((fields as PatchRequest).patchText));
      case "edit_file":
        return this.#edit(id, call, planEdit(fields as EditRequest, unsupported), reply);
      case "hashline_edit_file":
        return this.#edit(
          id,
          call,
          planAnchoredEdit(fields as AnchoredEditRequest, unsupported),
          reply,
        );
      case "apply_patch": {
        const steps = applyPatch(fields as PatchRequest, () => call.isCancelled, unsupported);
        return this.#patch(id, steps, reply);
      }
      default:
        return unsupported(`the operation ${request.op} of the runner`);
    }
  }

  #edit(
    id: number,
    call: FileCall,
    { write, reply: result }: PlannedEdit,
    reply: (value: unknown) => void,
  ): void {
    if (!write) return reply(result());
    this.#work(id, " writes", () => {
      if (call.isCancelled) return this.#fail(id, aborted());
      write();
      reply(result());
    });
  }

  #patch(
    id: number,
    steps: Generator<string, object>,
    reply: (value: unknown) => void,
    index = 1,
  ): void {
    const { done, value } = steps.next();
    if (done) return reply(value);
    const about = ` changes ${index}`;
    if (this.#choose("runner", id, ["works", "dies"], about) === "dies") return this.die();
    this.#work(id, about, () => this.#patch(id, steps, reply, index + 1));
  }

  #spawn(id: number, spec: Spawn): void {
    const starting: StartingCall = { kind: "starting", isCancelled: false };
    this.#calls.set(id, starting);
    const fate = this.#choose("runner", id, COMMAND_FATES);
    if (fate === "dies-before") return this.die();
    this.#work(id, "", () => {
      if (starting.isCancelled) return this.#fail(id, aborted());
      const cwd = (spec.cwd ?? "~").replace(/^~(?=\/|$)/u, this.host.home);
      if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
        return this.#fail(
          id,
          new RunnerError("cwd:ENOENT", "No such file or directory (os error 2)"),
        );
      this.#run(id, spec, cwd);
      if (typeof fate === "number")
        this.host.clock.after(`${this.name}.${id} takes its runner down`, fate, () => this.die());
    });
  }

  #run(id: number, { args, script, env, killTree }: Spawn, cwd: string): void {
    const pid = this.host.nextPid();
    const listener = {
      output: (stream: StreamName, bytes: Buffer) => {
        if (call.isReleased) return;
        call.waiting[stream] = Buffer.concat([call.waiting[stream], bytes]);
        this.#flush(id, call, stream);
      },
      exited: (exit: Exit) => this.#send("exit", id, Buffer.from(JSON.stringify(exit))),
      closed: () => {
        call.isClosed = true;
        this.#flush(id, call, "stdout");
        this.#flush(id, call, "stderr");
        if (call.isReleased) this.#calls.delete(id);
        if (this.#isEnding && !this.#hasCommands()) this.#exit(0, null);
      },
    };
    const { clock, unsupported } = this.host;
    const surroundings: Surroundings = {
      cwd,
      clock,
      unsupported,
      tools: (use, answered) => this.wire.tools({ ...use, cwd, env }, answered),
    };
    const given = script ?? args.at(-1)!;
    const understood = this.host.translate?.(given) ?? given;
    const command = new Command(pid, understood, surroundings, listener);
    const call: ProcessCall = {
      kind: "process",
      command,
      killTree,
      credit: { stdout: WINDOW_BYTES, stderr: WINDOW_BYTES },
      waiting: { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) },
      ended: new Set(),
      isReleased: false,
      isClosed: false,
    };
    this.#calls.set(id, call);
    this.host.started(command, env, id);
    this.#send("started", id, Buffer.from(JSON.stringify({ pid })));
    command.run();
  }

  #flush(id: number, call: ProcessCall, stream: StreamName): void {
    if (call.isReleased) return;
    while (call.waiting[stream].byteLength > 0 && call.credit[stream] > 0) {
      const chunk = call.waiting[stream].subarray(0, Math.min(CHUNK_BYTES, call.credit[stream]));
      call.waiting[stream] = call.waiting[stream].subarray(chunk.byteLength);
      call.credit[stream] -= chunk.byteLength;
      this.#send(stream, id, chunk);
    }
    if (call.isClosed && call.waiting[stream].byteLength === 0 && !call.ended.has(stream)) {
      call.ended.add(stream);
      this.#send(stream === "stdout" ? "stdoutEnd" : "stderrEnd", id);
    }
  }

  /** Core needs the command no more. One that runs ends, and one that has exited leaves its children. */
  #release(id: number, call: ProcessCall): void {
    call.isReleased = true;
    if (call.command.isRunning) call.command.stop();
    if (call.isClosed || !call.command.isRunning) this.#calls.delete(id);
  }
}
