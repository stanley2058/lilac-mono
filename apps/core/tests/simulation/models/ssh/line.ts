import type { Domain } from "../../engine/decisions";
import { running } from "../../engine/globals";
import type { Generation, Simulation } from "../../engine/simulation";
import { encodeHello, type ClientMessage } from "../runner/frames";
import { RunnerSession } from "../runner/session";
import type { Clock } from "../runner/clock";
import type { Machine } from "./machine";
import type { HostProgram } from "./programs";

/** What the one who started `ssh` gets from it. */
export type SshClient = {
  output(bytes: Buffer): void;
  errors(text: string): void;
  finish(code: number, signal: string | null): void;
};

/** `ConnectTimeout` in ssh-command.ts */
const CONNECT_TIMEOUT_MS = 10_000;
/** Longer than Core and the runner need to notice that the other side is silent. */
const NOTICED_MS = 45_000;
/** `DEPLOY_TIMEOUT_MS` in remote-runner-deploy.ts, with what it takes to end `ssh`. */
const DEPLOYED_MS = 125_000;
const SSH_FAILED = 255;
const CONNECTS: Domain = [
  "works",
  "refused",
  "denied",
  "unknown-key",
  "times-out",
  "resets",
  "freezes",
];
const SERVES: Domain = ["works", "missing", "broken", "other-version"];
/** Without it, Core cannot know what has happened on the host. A case can lose these more often than the rest. */
const TELLS_OF_EFFECT = /^(?:< (?:started|exit|replyEnd)|> (?:terminate|kill)) /u;
/** What can happen to a connection when a message arrives over it. */
const ON_THE_WAY: Domain = ["passes", "drops", "freezes", "reboots"];

const REFUSALS: Readonly<Record<string, (address: string) => string>> = {
  unnamed: () => "ssh: Could not resolve hostname box: Name or service not known",
  refused: (address) => `ssh: connect to host ${address} port 22: Connection refused`,
  denied: (address) => `agent@${address}: Permission denied (publickey).`,
  "unknown-key": () => "Host key verification failed.",
  resets: (address) => `Connection reset by ${address} port 22`,
  "times-out": (address) => `ssh: connect to host ${address} port 22: Connection timed out`,
};

/** One `ssh` process, its connection, and what it runs on the other side. */
export class SshLine {
  readonly name: string;
  /** Since when nothing that Core does can reach the other side. */
  lostAt: number | undefined;
  /** A fault has ended it, and not Core. */
  hasFailed = false;
  readonly #reported = new Set<string>();
  readonly #link: string;
  readonly #clock: Clock;
  #session: RunnerSession | undefined;
  #isConnected = false;
  #isFinishing = false;
  #isOver = false;
  #heardAt = 0;

  constructor(
    private readonly simulation: Simulation,
    private readonly generation: Generation,
    private readonly machine: Machine,
    /** Whether the configuration has the alias when `ssh` reads it. */
    private readonly isNamed: boolean,
    private readonly program: HostProgram,
    private readonly client: SshClient,
  ) {
    this.name = simulation.uniqueId("ssh");
    this.#link = this.name.replace("~", "/");
    this.#clock = machine.clock;
    generation.note(`${this.name} goes to ${machine.name} to ${program.kind}`);
    generation.onEnd(() => this.close());
    this.#connect();
  }

  /** Core has sent something to the runner. */
  send(label: string, message: ClientMessage): void {
    this.#toHost(label, () => this.#session?.receive(message));
  }

  /** Core has closed the input, or is gone. */
  close(): void {
    if (this.#isOver) return;
    this.lostAt ??= this.simulation.now;
    this.generation.hangUp(this.#link, () => this.#hearEnd());
  }

  kill(signal: "SIGTERM" | "SIGKILL"): void {
    this.close();
    this.#finish(signal === "SIGTERM" ? 143 : 137, signal);
  }

  /** Whether Core has heard from the host that the command is over. */
  hasReportedEnd(id: number): boolean {
    return this.#reported.has(`exit ${id}`);
  }

  /** The other side has lost its power. */
  loseMachine(): void {
    this.#breakOff();
    const session = this.#session;
    if (!session || session.isGone) return;
    session.die();
  }

  /** The machine knows nothing of the connection from before its start. */
  meetStranger(): void {
    this.#finish(
      SSH_FAILED,
      null,
      `Read from remote host ${this.machine.address}: Connection reset by peer`,
    );
  }

  #connect(): void {
    const { simulation, machine, program } = this;
    const chosen = String(simulation.choose(`ssh:${this.name} connects`, CONNECTS));
    const fate = this.isNamed ? (machine.isUp ? chosen : "times-out") : "unnamed";
    if (fate === "works") return this.#toHost("connects", () => this.#open(), true);
    if (fate === "freezes") {
      simulation.disturb(program.kind === "serve" ? NOTICED_MS : DEPLOYED_MS);
      return this.#breakOff();
    }
    this.#breakOff();
    const refuse = (): void => this.#finish(SSH_FAILED, null, REFUSALS[fate]!(machine.address));
    if (fate !== "times-out") return refuse();
    simulation.disturb(CONNECT_TIMEOUT_MS);
    this.#clock.after(`${this.name} times out`, CONNECT_TIMEOUT_MS, refuse);
  }

  #open(): void {
    const { machine, program } = this;
    this.#isConnected = true;
    machine.connect(this);
    switch (program.kind) {
      case "probe":
        return this.#print(machine.probe(program));
      case "upload":
        if (this.#choose("uploads", ["works", "fails"]) === "fails")
          return this.#exit(1, "mktemp: No space left on device");
        return this.#print(machine.install(program));
      case "serve":
        return this.#serve(program);
    }
  }

  #serve({ file, missing, livenessMs }: Extract<HostProgram, { kind: "serve" }>): void {
    const { generation, machine } = this;
    const fate = this.#choose("serves", SERVES);
    if (fate === "missing" || fate === "broken") machine.installed.delete(file);
    if (fate === "broken")
      return this.#exit(126, `sh: 1: exec: ${file}: cannot execute: required file not found`);
    if (!machine.installed.has(file)) return this.#exit(127, missing);
    if (fate === "other-version") {
      const hello = encodeHello(machine.home, 2);
      return this.#toClient("hello", () => this.client.output(hello));
    }
    this.#session = new RunnerSession(
      this.simulation.uniqueId("remote"),
      machine.hostFor(this, generation),
      {
        send: (what, bytes) => this.#toClient(what, () => this.client.output(bytes)),
        exit: (code) => {
          this.hasFailed ||= code === null;
          this.#exit(code ?? SSH_FAILED);
        },
        tools: () => this.simulation.defect("A host has no `tools` program"),
      },
    );
    if (livenessMs !== undefined) this.#watch(livenessMs);
  }

  /** `end_after_silence` in src/serve.rs */
  #watch(limitMs: number): void {
    const wait = this.#heardAt + limitMs - this.simulation.now;
    this.#clock.after(`${this.name} listens`, wait, () => {
      const session = this.#session!;
      if (session.isGone) return;
      if (this.simulation.now - this.#heardAt < limitMs) return this.#watch(limitMs);
      this.simulation.note(`${session.name} has heard nothing for ${limitMs} ms`);
      this.hasFailed = true;
      session.end();
    });
  }

  #hearEnd(): void {
    if (!this.#isConnected) return;
    if (this.#session) return this.#session.end();
    this.#exit(0);
  }

  #print(text: string): void {
    this.#toClient("output", () => this.client.output(Buffer.from(text)));
    this.#exit(0);
  }

  /** The program on the other side has ended. */
  #exit(code: number, errors?: string): void {
    this.#toClient("exit", () => this.#end(code, null, errors));
  }

  /** Whether a message gets through. What is on its way is gone with the connection. */
  #passes(label: string): boolean {
    if (!this.#isConnected) return false;
    const { simulation, machine, program } = this;
    const kind = TELLS_OF_EFFECT.test(label) ? "told" : "line";
    const fate = simulation.choose(
      `${kind}:${simulation.uniqueId(`${this.name} ${label}`)}`,
      ON_THE_WAY,
    );
    switch (fate) {
      case "drops": {
        const session = this.#session;
        this.#breakOff();
        this.#finish(SSH_FAILED, null, `Connection to ${machine.address} closed by remote host.`);
        session?.end();
        return false;
      }
      case "freezes":
        simulation.disturb(program.kind === "serve" ? NOTICED_MS : DEPLOYED_MS);
        this.#breakOff();
        return false;
      case "reboots":
        machine.reboot();
        return false;
      default:
        return true;
    }
  }

  #toHost(label: string, act: () => void, isFirst = false): void {
    this.generation.deliver(this.#link, ">", label, () => {
      if (!isFirst && !this.#passes(`> ${label}`)) return;
      this.#heardAt = this.simulation.now;
      act();
    });
  }

  #toClient(label: string, act: () => void): void {
    if (!this.#isConnected || !this.generation.alive) return;
    this.generation.deliver(this.#link, "<", label, () => {
      // The machine is another process, which the end of Core's turn does not concern.
      if (this.#isOver || !running.exit(() => this.#passes(`< ${label}`))) return;
      this.#reported.add(label);
      act();
    });
  }

  /** `ssh` itself ends, whatever the other side does. */
  #finish(code: number, signal: string | null, errors?: string): void {
    if (this.#isFinishing || this.#isOver || !this.generation.alive) return;
    this.#isFinishing = true;
    this.generation.deliver(this.#link, "<", "end", () => this.#end(code, signal, errors));
  }

  #end(code: number, signal: string | null, errors?: string): void {
    if (this.#isOver) return;
    this.#isOver = true;
    if (errors) this.client.errors(`${errors}\n`);
    this.client.finish(code, signal);
  }

  #breakOff(): void {
    this.simulation.disturb(0);
    this.hasFailed = true;
    this.#isConnected = false;
    this.lostAt ??= this.simulation.now;
  }

  #choose(what: string, domain: Domain): string {
    const fate = String(this.simulation.choose(`ssh:${this.name} ${what}`, domain));
    // Core may log what goes wrong at once.
    if (fate !== domain[0]) this.simulation.disturb(0);
    return fate;
  }
}
