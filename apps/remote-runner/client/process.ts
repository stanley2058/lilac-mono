import type { ReportedExit } from "./messages";

export type CommandSpec = {
  readonly args: readonly string[];
  /** A script passed as a file after `args`, because one argument cannot hold a long one. */
  readonly script?: string;
  /**
   * Files that the script names. The runner writes each one to a private temporary file, puts that
   * path into the script instead, and deletes it when the command ends.
   */
  readonly files?: readonly { readonly path: string; readonly content: string }[];
  /** `~` expands to the runner's home directory. */
  readonly cwd?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Adds `env` to the environment of the runner instead of replacing it. */
  readonly inheritEnv: boolean;
  /** Also ends descendants that left the command's process group. */
  readonly killTree: boolean;
};

export type ProcessExit = {
  /** A shell's exit code: 128 plus the signal number for a signalled command. */
  readonly exitCode: number;
  readonly signal: string | null;
  /** Nobody saw the command end, so it can still run. */
  readonly lost: boolean;
};

export type ProcessControls = {
  acknowledge(stream: OutputStreamName, bytes: number): void;
  terminate(): void;
  kill(): void;
  release(): void;
};

export type OutputStreamName = "stdout" | "stderr";

const LOST_EXIT: ProcessExit = { exitCode: -1, signal: null, lost: true };

/** Tells the runner that output was used only when a reader took it. */
class OutputStream {
  readonly readable: ReadableStream<Uint8Array>;
  readonly #chunks: Uint8Array[] = [];
  #controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  #wanted: PromiseWithResolvers<void> | undefined;
  #ended = false;
  #cancelled = false;

  get isEnded(): boolean {
    return this.#ended;
  }

  constructor(private readonly acknowledge: (bytes: number) => void) {
    this.readable = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.#controller = controller;
        },
        pull: () => {
          this.#wanted = Promise.withResolvers<void>();
          const { promise } = this.#wanted;
          this.#deliver();
          return promise;
        },
        cancel: () => {
          this.#cancelled = true;
          for (const chunk of this.#chunks.splice(0)) this.acknowledge(chunk.byteLength);
        },
      },
      { highWaterMark: 0 },
    );
  }

  push(chunk: Uint8Array): void {
    if (this.#cancelled) return this.acknowledge(chunk.byteLength);
    if (this.#ended) return;
    this.#chunks.push(chunk);
    this.#deliver();
  }

  end(): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#deliver();
  }

  #deliver(): void {
    const chunk = this.#wanted ? this.#chunks.shift() : undefined;
    if (chunk) {
      this.#controller?.enqueue(chunk);
      this.acknowledge(chunk.byteLength);
      this.#satisfy();
      return;
    }
    if (!this.#ended || this.#chunks.length > 0 || this.#cancelled) return;
    this.#cancelled = true;
    this.#controller?.close();
    this.#satisfy();
  }

  #satisfy(): void {
    this.#wanted?.resolve();
    this.#wanted = undefined;
  }
}

/** A command that a runner started. `release` it when nobody needs it anymore. */
export class RunnerProcess {
  readonly exited: Promise<ProcessExit>;
  readonly #exit = Promise.withResolvers<ProcessExit>();
  readonly #streams: Record<OutputStreamName, OutputStream>;
  #released = false;
  #hasExited = false;
  #exitLost = false;
  #outputLost = false;

  constructor(
    readonly pid: number,
    private readonly controls: ProcessControls,
    private readonly onRelease: () => void,
  ) {
    this.exited = this.#exit.promise;
    this.#streams = {
      stdout: new OutputStream((bytes) => controls.acknowledge("stdout", bytes)),
      stderr: new OutputStream((bytes) => controls.acknowledge("stderr", bytes)),
    };
  }

  /** The session ended before the command did, so nobody knows how it ended. False after `release`. */
  get exitLost(): boolean {
    return this.#exitLost;
  }

  /** The session ended while output was still to come, which can also be after the command's exit. */
  get outputLost(): boolean {
    return this.#outputLost;
  }

  get stdout(): ReadableStream<Uint8Array> {
    return this.#streams.stdout.readable;
  }

  get stderr(): ReadableStream<Uint8Array> {
    return this.#streams.stderr.readable;
  }

  /**
   * SIGTERM for the command's process group. With `killTree`, SIGKILL follows after the grace period
   * for everything that a still running command started. After the command exits, only its process
   * group gets the signal.
   */
  terminate(): void {
    this.controls.terminate();
  }

  kill(): void {
    this.controls.kill();
  }

  /**
   * Processes that an exited command left behind keep running without a reader. A command that still
   * runs is stopped, and `exited` reports it as lost.
   */
  release(): void {
    if (this.#released) return;
    this.#released = true;
    this.controls.release();
    this.#finish();
    this.onRelease();
  }

  receiveOutput(stream: OutputStreamName, chunk: Uint8Array): void {
    this.#streams[stream].push(chunk);
  }

  endOutput(stream: OutputStreamName): void {
    this.#streams[stream].end();
  }

  receiveExit(exit: ReportedExit): void {
    this.#hasExited = true;
    if (exit.code === null) return this.#exit.resolve(LOST_EXIT);
    this.#exit.resolve({ exitCode: exit.code, signal: exit.signal, lost: false });
  }

  lose(): void {
    this.#exitLost = !this.#hasExited;
    this.#outputLost = !this.#streams.stdout.isEnded || !this.#streams.stderr.isEnded;
    this.#finish();
  }

  #finish(): void {
    this.#exit.resolve(LOST_EXIT);
    this.#streams.stdout.end();
    this.#streams.stderr.end();
  }
}
