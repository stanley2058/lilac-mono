import { Result, type Result as ResultType } from "better-result";

import { abortedFailure, RunnerFailure } from "./failure";
import {
  ClientFrame,
  type ClientFrameKind,
  encodeFrame,
  encodeJson,
  type Frame,
  FrameDecoder,
  joinBytes,
  readUint32,
  ServerFrame,
  STREAM_WINDOW_BYTES,
} from "./frames";
import {
  decodeExit,
  decodeHello,
  decodeReply,
  decodeStarted,
  malformedReply,
  type RunnerReply,
} from "./messages";
import { type CommandSpec, type OutputStreamName, RunnerProcess } from "./process";

/** A process that runs `lilac-remote serve`, directly or through `ssh`. */
export type RunnerTransport = {
  write(bytes: Uint8Array): void;
  /** Closes the runner's stdin, which ends the session, and kills the process if it stays. */
  end(): void;
  readonly output: AsyncIterable<Uint8Array>;
  readonly exited: Promise<TransportExit>;
  ref(): void;
  unref(): void;
  explainEnd(end: TransportEnd): TransportEndExplanation;
};

export type TransportExit = {
  /** Negative when the process did not start, and null when a signal ended it. */
  readonly exitCode: number | null;
  readonly signal: string | null;
};

export type TransportEnd = TransportExit & {
  /** False when the runner never introduced itself. */
  readonly opened: boolean;
  /** What came before the session on stdout. */
  readonly preamble: string;
};

export type TransportEndExplanation = {
  readonly message: string;
  readonly code?: string;
  readonly retryable?: boolean;
};

/** An open session that ended by itself. */
export type SessionLoss = {
  readonly failure: RunnerFailure;
  /** Undefined when Core gave the session up while its process still ran. */
  readonly exit?: TransportExit;
  /** The operations that were running. */
  readonly operations: readonly string[];
};

export type RunnerRequest = { readonly op: string; readonly [field: string]: unknown };

export type RunnerCallOptions = {
  readonly signal?: AbortSignal;
  readonly input?: AsyncIterable<Uint8Array>;
  /**
   * A `read` returns at once when it is cancelled. A `write` waits up to 10 seconds for the runner,
   * which knows what was already changed.
   */
  readonly effect: "read" | "write";
};

type ReplyResult = ResultType<RunnerReply<unknown>, RunnerFailure>;

type PendingReply = {
  readonly kind: "reply";
  readonly op: string;
  readonly parts: Uint8Array[];
  readonly finish: (result: ReplyResult) => void;
  readonly acknowledgeInput: (bytes: number) => void;
};

type StartingProcess = {
  readonly kind: "starting";
  /** The runner took too long to confirm a cancellation, so nobody waits for the start anymore. */
  isAbandoned: boolean;
  readonly parts: Uint8Array[];
  readonly finish: (result: ResultType<RunnerProcess, RunnerFailure>) => void;
};

type ActiveCall =
  | PendingReply
  | StartingProcess
  | { readonly kind: "process"; readonly process: RunnerProcess };

/** The failure of a cancelled call that the runner did not answer in time. */
export const CANCEL_UNCONFIRMED = "ECANCELUNCONFIRMED";
const MISSED_PINGS = 3;
/** A cancelled call that hangs, for example on a dead network mount, must not hold its caller. */
const CANCEL_CONFIRMATION_LIMIT_MS = 10_000;

export class RunnerSession {
  readonly closed: Promise<void>;
  readonly #closed = Promise.withResolvers<void>();
  readonly #calls = new Map<number, ActiveCall>();
  readonly #decoder = new FrameDecoder();
  readonly #hello = Promise.withResolvers<ResultType<string, RunnerFailure>>();
  #home: string | undefined;
  #nextId = 1;
  #lost: RunnerFailure | undefined;
  #receivedSincePing = true;
  #missedPings = 0;
  #pingTimer: ReturnType<typeof setInterval> | undefined;

  private constructor(
    private readonly transport: RunnerTransport,
    private readonly onIdleChange: (idle: boolean) => void,
    private readonly onLost: (loss: SessionLoss) => void,
  ) {
    this.closed = this.#closed.promise;
  }

  /** Resolves when the runner has introduced itself. */
  static async open(
    transport: RunnerTransport,
    options: {
      /** Needed when a broken connection would otherwise go unnoticed. */
      readonly pingIntervalMs?: number;
      readonly onIdleChange?: (idle: boolean) => void;
      /** Runs once, unless Core closed the session. */
      readonly onLost?: (loss: SessionLoss) => void;
    } = {},
  ): Promise<ResultType<RunnerSession, RunnerFailure>> {
    const session = new RunnerSession(
      transport,
      options.onIdleChange ?? (() => {}),
      options.onLost ?? (() => {}),
    );
    void session.#receive();
    if (options.pingIntervalMs !== undefined) session.#watch(options.pingIntervalMs);
    const hello = await session.#hello.promise;
    if (hello.isErr()) return Result.err(hello.error);
    if (session.#calls.size === 0) transport.unref();
    return Result.ok(session);
  }

  get home(): string {
    return this.#home ?? "";
  }

  get isClosed(): boolean {
    return this.#lost !== undefined;
  }

  get idle(): boolean {
    return this.#calls.size === 0;
  }

  async call(request: RunnerRequest, options: RunnerCallOptions): Promise<ReplyResult> {
    if (options.signal?.aborted) return Result.err(abortedFailure());
    if (this.#lost) return Result.err(nothingSent(this.#lost));
    const id = this.#nextId++;
    const reply = Promise.withResolvers<ReplyResult>();
    const input = new InputWindow();
    this.#add(id, {
      kind: "reply",
      op: request.op,
      parts: [],
      finish: reply.resolve,
      acknowledgeInput: (bytes) => input.acknowledge(bytes),
    });
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      this.#send(ClientFrame.cancel, id);
      if (options.effect === "read") return reply.resolve(Result.err(abortedFailure()));
      cancelTimer = setTimeout(
        () => reply.resolve(Result.err(cancellationUnconfirmed())),
        CANCEL_CONFIRMATION_LIMIT_MS,
      );
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    this.#send(ClientFrame.request, id, encodeJson(request));
    if (options.input) {
      void this.#sendInput(id, options.input, input).then((failure) => {
        if (!failure) return;
        this.#send(ClientFrame.cancel, id);
        reply.resolve(Result.err(failure));
      });
    }
    const result = await reply.promise;
    clearTimeout(cancelTimer);
    options.signal?.removeEventListener("abort", onAbort);
    input.close();
    this.#remove(id);
    return result;
  }

  /**
   * A cancelled start waits up to 10 seconds for the runner. The command can have started by then, so
   * the result can still be a process, which the caller has to stop.
   */
  async spawn(
    spec: CommandSpec,
    signal?: AbortSignal,
  ): Promise<ResultType<RunnerProcess, RunnerFailure>> {
    if (signal?.aborted) return Result.err(abortedFailure());
    if (this.#lost) return Result.err(nothingSent(this.#lost));
    const id = this.#nextId++;
    const started = Promise.withResolvers<ResultType<RunnerProcess, RunnerFailure>>();
    const call: StartingProcess = {
      kind: "starting",
      isAbandoned: false,
      parts: [],
      finish: started.resolve,
    };
    this.#add(id, call);
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      this.#send(ClientFrame.cancel, id);
      cancelTimer = setTimeout(() => {
        call.isAbandoned = true;
        started.resolve(Result.err(cancellationUnconfirmed()));
      }, CANCEL_CONFIRMATION_LIMIT_MS);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    this.#send(ClientFrame.request, id, encodeJson({ op: "spawn", ...spec }));
    const result = await started.promise;
    clearTimeout(cancelTimer);
    signal?.removeEventListener("abort", onAbort);
    return result;
  }

  /** Ends the session and every command that still runs in it. */
  close(): void {
    this.#end(sessionLost("The runner session was closed"));
  }

  #add(id: number, call: ActiveCall): void {
    if (this.#calls.size === 0) {
      this.transport.ref();
      this.onIdleChange(false);
    }
    this.#calls.set(id, call);
  }

  #remove(id: number): void {
    if (!this.#calls.delete(id) || this.#calls.size > 0 || this.#lost) return;
    this.transport.unref();
    this.onIdleChange(true);
  }

  #send(kind: ClientFrameKind, id: number, payload?: Uint8Array): void {
    if (this.#lost) return;
    this.transport.write(encodeFrame(kind, id, payload));
  }

  async #sendInput(
    id: number,
    chunks: AsyncIterable<Uint8Array>,
    window: InputWindow,
  ): Promise<RunnerFailure | undefined> {
    const sent = await Result.tryPromise({
      try: async () => {
        for await (const chunk of chunks) {
          if (!(await this.#sendChunk(id, chunk, window))) return;
        }
        this.#send(ClientFrame.inputEnd, id);
      },
      catch: (cause) =>
        new RunnerFailure({
          phase: "reply",
          code: "EINPUT",
          message: "The input of the call could not be read",
          cause,
        }),
    });
    return sent.match<RunnerFailure | undefined>({
      ok: () => undefined,
      err: (failure) => failure,
    });
  }

  /** False when the call ended first. */
  async #sendChunk(id: number, chunk: Uint8Array, window: InputWindow): Promise<boolean> {
    for (let offset = 0; offset < chunk.byteLength;) {
      const allowed = await window.wait();
      if (allowed === 0) return false;
      const part = chunk.subarray(offset, offset + allowed);
      window.use(part.byteLength);
      this.#send(ClientFrame.input, id, part);
      offset += part.byteLength;
    }
    return true;
  }

  async #receive(): Promise<void> {
    await Result.tryPromise({
      try: async () => {
        for await (const chunk of this.transport.output) {
          this.#receivedSincePing = true;
          const frames = this.#decoder.push(chunk);
          if (frames.isErr()) return;
          for (const frame of frames.value) this.#handle(frame);
        }
      },
      catch: () => sessionLost("The output of the runner could not be read"),
    });
    if (this.#lost) return;
    this.transport.end();
    const exit = await this.transport.exited;
    const explained = this.transport.explainEnd({
      ...exit,
      opened: this.#home !== undefined,
      preamble: this.#decoder.preamble,
    });
    this.#lose(
      new RunnerFailure({ phase: "lost", code: explained.code ?? "ECONNLOST", ...explained }),
      exit,
    );
  }

  #lose(failure: RunnerFailure, exit?: TransportExit): void {
    if (this.#lost) return;
    const operations = [...this.#calls.values()].map((call) =>
      call.kind === "reply" ? call.op : "spawn",
    );
    const wasOpen = this.#home !== undefined;
    this.#end(failure);
    if (wasOpen) this.onLost({ failure, exit, operations });
  }

  #watch(intervalMs: number): void {
    this.#pingTimer = setInterval(() => {
      this.#missedPings = this.#receivedSincePing ? 0 : this.#missedPings + 1;
      this.#receivedSincePing = false;
      if (this.#missedPings >= MISSED_PINGS) {
        this.#lose(sessionLost("The runner stopped answering"));
        return;
      }
      this.#send(ClientFrame.ping, 0);
    }, intervalMs);
    this.#pingTimer.unref();
  }

  #end(failure: RunnerFailure): void {
    if (this.#lost) return;
    this.#lost = failure;
    clearInterval(this.#pingTimer);
    this.#hello.resolve(
      Result.err(
        new RunnerFailure({
          phase: "connect",
          code: failure.code,
          message: failure.message,
          retryable: failure.retryable,
        }),
      ),
    );
    for (const call of this.#calls.values()) {
      if (call.kind === "process") call.process.lose();
      else call.finish(Result.err(failure));
    }
    this.#calls.clear();
    this.transport.end();
    this.transport.unref();
    this.#closed.resolve();
  }

  #handle(frame: Frame): void {
    if (frame.kind === ServerFrame.hello) return this.#greet(frame.payload);
    const call = this.#calls.get(frame.id);
    switch (call?.kind) {
      case "reply":
        return this.#receiveReply(call, frame);
      case "starting":
        return this.#receiveStart(call, frame);
      case "process":
        return this.#receiveProcess(call.process, frame);
    }
  }

  #greet(payload: Uint8Array): void {
    const home = decodeHello(payload);
    if (home === undefined)
      return this.#end(sessionLost("The runner speaks another protocol version. Build it again"));
    this.#home = home;
    this.#hello.resolve(Result.ok(home));
  }

  #receiveReply(call: PendingReply, frame: Frame): void {
    switch (frame.kind) {
      case ServerFrame.replyPart:
        call.parts.push(frame.payload);
        return;
      case ServerFrame.inputAck:
        call.acknowledgeInput(readUint32(frame.payload, 0));
        return;
      case ServerFrame.replyEnd:
        call.finish(decodeReply(joinBytes(call.parts)));
    }
  }

  #receiveStart(call: StartingProcess, frame: Frame): void {
    switch (frame.kind) {
      case ServerFrame.replyPart:
        call.parts.push(frame.payload);
        return;
      case ServerFrame.replyEnd: {
        const reply = decodeReply(joinBytes(call.parts));
        this.#remove(frame.id);
        call.finish(reply.andThen(() => Result.err(malformedReply())));
        return;
      }
      case ServerFrame.started: {
        const pid = decodeStarted(frame.payload);
        if (pid === undefined) {
          this.#remove(frame.id);
          return call.finish(Result.err(malformedReply()));
        }
        const process = this.#createProcess(frame.id, pid);
        this.#calls.set(frame.id, { kind: "process", process });
        // The runner stops a released command that still runs.
        if (call.isAbandoned) return process.release();
        call.finish(Result.ok(process));
      }
    }
  }

  #createProcess(id: number, pid: number): RunnerProcess {
    return new RunnerProcess(
      pid,
      {
        acknowledge: (stream, bytes) => this.#send(ClientFrame.ack, id, encodeAck(stream, bytes)),
        terminate: () => this.#send(ClientFrame.terminate, id),
        kill: () => this.#send(ClientFrame.kill, id),
        release: () => this.#send(ClientFrame.release, id),
      },
      () => this.#remove(id),
    );
  }

  #receiveProcess(process: RunnerProcess, frame: Frame): void {
    switch (frame.kind) {
      case ServerFrame.stdout:
        return process.receiveOutput("stdout", frame.payload);
      case ServerFrame.stderr:
        return process.receiveOutput("stderr", frame.payload);
      case ServerFrame.stdoutEnd:
        return process.endOutput("stdout");
      case ServerFrame.stderrEnd:
        return process.endOutput("stderr");
      case ServerFrame.exit:
        return process.receiveExit(decodeExit(frame.payload));
    }
  }
}

/** Limits how much input is on its way to the runner. */
class InputWindow {
  #available = STREAM_WINDOW_BYTES;
  #closed = false;
  #waiting: PromiseWithResolvers<void> | undefined;

  acknowledge(bytes: number): void {
    this.#available += bytes;
    this.#waiting?.resolve();
  }

  close(): void {
    this.#closed = true;
    this.#waiting?.resolve();
  }

  use(bytes: number): void {
    this.#available -= bytes;
  }

  /** Resolves with the number of bytes that can be sent, or 0 when the call has ended. */
  async wait(): Promise<number> {
    while (this.#available === 0 && !this.#closed) {
      this.#waiting = Promise.withResolvers<void>();
      await this.#waiting.promise;
    }
    return this.#closed ? 0 : this.#available;
  }
}

function sessionLost(message: string): RunnerFailure {
  return new RunnerFailure({ phase: "lost", code: "ECONNLOST", message });
}

function cancellationUnconfirmed(): RunnerFailure {
  return new RunnerFailure({
    phase: "lost",
    code: CANCEL_UNCONFIRMED,
    message: "The host did not confirm the cancellation",
  });
}

/** For a call that found the session already gone. */
function nothingSent({ code, message }: RunnerFailure): RunnerFailure {
  return new RunnerFailure({ phase: "connect", code, message, retryable: true });
}

function encodeAck(stream: OutputStreamName, bytes: number): Uint8Array {
  const payload = new Uint8Array(5);
  payload[0] = stream === "stdout" ? 0 : 1;
  new DataView(payload.buffer).setUint32(1, bytes);
  return payload;
}
