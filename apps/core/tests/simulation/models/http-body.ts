import type { Generation, Simulation } from "../engine/simulation";

/** What Bun's server allows between two parts of a request, as the gateway configures it. */
const REQUEST_IDLE_MS = 60_000;

export type BodyInput = {
  readonly simulation: Simulation;
  readonly client: Generation;
  readonly id: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly fate: string;
  /** Tells the server that the client is gone. */
  readonly canceled: AbortController;
};

/** The body of one request on its way to the server. It arrives in two halves. */
export class RequestBody {
  readonly stream: ReadableStream<Uint8Array<ArrayBuffer>>;
  /** Fails the request at the client. */
  onLoss = (): void => {};
  #sink!: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
  #server: Generation | undefined;
  #path: "up" | "left" | "lost" | "ended" = "up";

  constructor(
    private readonly input: BodyInput,
    private readonly ended: () => void,
  ) {
    this.stream = new ReadableStream({
      start: (sink: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>) =>
        void (this.#sink = sink),
      // A server that has read enough leaves the rest alone.
      cancel: () => {
        if (this.#path === "up") this.#end();
      },
    });
    input.client.onEnd(() => this.leave());
  }

  /** The request reaches the server, with the first half of its body. */
  begin(server: Generation, onProgress: (loaded: number) => void = () => {}): void {
    const { bytes, fate, simulation, client, id } = this.input;
    this.#server = server;
    const half = Math.ceil(bytes.byteLength / 2);
    server.onEnd(() => this.#end());
    this.#sink.enqueue(bytes.slice(0, half));
    if (this.#path === "left") return this.#break(0);
    if (this.#path === "lost") return this.#break(REQUEST_IDLE_MS);
    simulation.schedule({
      id: `${id} is half sent`,
      at: simulation.now,
      owner: client,
      run: () => this.#path === "up" && onProgress(half),
    });
    const finish = (): void => {
      if (this.#path !== "up") return;
      this.#sink.enqueue(bytes.slice(half));
      this.#sink.close();
      this.#end();
    };
    if (fate === "whole") return finish();
    simulation.note(`${id} is ${fate}`);
    if (fate === "cut") {
      this.#path = "left";
      this.#fail();
      return this.#break(0);
    }
    if (fate === "half-open") return this.lose();
    const delay = Number(fate.slice("slow/".length));
    simulation.disturb(delay);
    server.wait(`${id} goes on`, delay, finish);
  }

  /** The client ends, or gives the request up. The server learns of it. */
  leave(): void {
    if (this.#path !== "up") return;
    this.#path = "left";
    this.#break(0);
  }

  /** The client has no network any more. The server learns of it when it has waited long enough. */
  lose(): void {
    if (this.#path !== "up") return;
    this.#path = "lost";
    this.#fail();
    this.#break(REQUEST_IDLE_MS);
  }

  /** A server can answer before it has read everything. Nobody sends the rest then. */
  answered(): void {
    if (this.#path === "up") this.leave();
  }

  #fail(): void {
    const { simulation, client, id } = this.input;
    simulation.disturb(0);
    simulation.schedule({
      id: `${id} is lost`,
      at: simulation.now,
      owner: client,
      run: () => this.onLoss(),
    });
  }

  #break(delay: number): void {
    const server = this.#server;
    if (!server?.alive) return;
    const { simulation, id, canceled } = this.input;
    simulation.schedule({
      id: `${id} breaks off`,
      at: simulation.now + delay,
      owner: server,
      run: () => {
        if (this.#path === "ended") return;
        this.#end();
        this.#sink.error(new Error("The connection was closed."));
        canceled.abort();
      },
    });
  }

  #end(): void {
    this.#path = "ended";
    this.ended();
  }
}
