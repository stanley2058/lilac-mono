import { ClientFrame, SESSION_MAGIC } from "../client/frames";
import type { RunnerTransport, TransportExit } from "../client/session";

export type SentFrame = { readonly kind: number; readonly id: number; readonly payload: Buffer };

/** Stands in for `lilac-remote serve`. A test reads what Core sent and decides what comes back. */
export class FakeRunner implements RunnerTransport {
  readonly sent: SentFrame[] = [];
  readonly output: ReadableStream<Uint8Array>;
  readonly exited: Promise<TransportExit>;
  readonly ended: Promise<void>;
  isReferenced = true;
  readonly #exit = Promise.withResolvers<TransportExit>();
  readonly #end = Promise.withResolvers<void>();
  readonly #waiting: (() => void)[] = [];
  #controller!: ReadableStreamDefaultController<Uint8Array>;

  constructor(
    private readonly explanation: ReturnType<RunnerTransport["explainEnd"]> = {
      message: "the fake runner ended",
    },
  ) {
    this.exited = this.#exit.promise;
    this.ended = this.#end.promise;
    this.output = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.#controller = controller;
      },
    });
  }

  static ready(): FakeRunner {
    const runner = new FakeRunner();
    runner.greet();
    return runner;
  }

  greet(hello: object = { protocol: 1, home: "/home/fake" }): void {
    this.print(SESSION_MAGIC);
    this.sendJson(64, 0, hello);
  }

  print(bytes: Uint8Array | string): void {
    this.#controller.enqueue(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes);
  }

  send(kind: number, id: number, payload: Uint8Array = new Uint8Array()): void {
    const header = Buffer.alloc(9);
    header.writeUInt32BE(payload.byteLength, 0);
    header.writeUInt8(kind, 4);
    header.writeUInt32BE(id, 5);
    this.print(Buffer.concat([header, payload]));
  }

  sendJson(kind: number, id: number, value: unknown): void {
    this.send(kind, id, new TextEncoder().encode(JSON.stringify(value)));
  }

  reply(id: number, reply: { readonly value: unknown } | { readonly error: object }): void {
    const json = Buffer.from(JSON.stringify(reply));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(json.byteLength);
    this.send(65, id, Buffer.concat([length, json]));
    this.send(66, id);
  }

  /** The connection breaks without a word. */
  drop(exitCode = 255): void {
    this.#controller.close();
    this.#exit.resolve({ exitCode, signal: null });
  }

  /** The next frame of this kind that the test has not taken yet. */
  async take(kind: number): Promise<SentFrame> {
    while (true) {
      const index = this.sent.findIndex((frame) => frame.kind === kind);
      if (index >= 0) return this.sent.splice(index, 1)[0]!;
      const { promise, resolve } = Promise.withResolvers<void>();
      this.#waiting.push(resolve);
      await promise;
    }
  }

  write(bytes: Uint8Array): void {
    const frame = Buffer.from(bytes);
    this.sent.push({
      kind: frame.readUInt8(4),
      id: frame.readUInt32BE(5),
      payload: frame.subarray(9),
    });
    for (const resolve of this.#waiting.splice(0)) resolve();
  }

  end(): void {
    this.#end.resolve();
    this.#exit.resolve({ exitCode: 0, signal: null });
  }

  ref(): void {
    this.isReferenced = true;
  }

  unref(): void {
    this.isReferenced = false;
  }

  explainEnd() {
    return this.explanation;
  }

  takeRequest(): Promise<SentFrame> {
    return this.take(ClientFrame.request);
  }
}
