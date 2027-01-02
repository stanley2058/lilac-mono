import type { Domain } from "../engine/decisions";
import { running, simulateServe } from "../engine/globals";
import type { Answer, Generation, Simulation } from "../engine/simulation";
import { RequestBody } from "./http-body";
import {
  Connection,
  ServerSocket,
  type SimulatedWebSocket,
  type SocketHandlers,
} from "./web-socket";

export const ORIGIN = "http://lilac.simulated";
/**
 * What becomes of the body of a request. Its second half can take a while. With `cut`, both ends learn that the
 * connection is gone. With `half-open`, only the client does, and the server goes on waiting.
 */
const BODY_FATES: Domain = ["whole", "slow/700", "slow/40000", "cut", "half-open"];

type ServerControl = {
  readonly url: URL;
  upgrade(request: Request, options: { readonly data: unknown }): boolean;
  requestIP(): { readonly address: string };
  stop(): Promise<void>;
};

type ServeOptions = {
  fetch(request: Request, server: ServerControl): Promise<Response | undefined> | Response;
  readonly websocket: SocketHandlers;
};

type LiveServer = {
  readonly generation: Generation;
  readonly options: ServeOptions;
  readonly sockets: Set<ServerSocket>;
};

/** What Bun's server keeps for a client that does not read, as the gateway configures it. */
export const SOCKET_BUFFER = 2 * 1024 * 1024;
const NO_NETWORK = "Failed to fetch";
const ABORTED = "The user aborted a request.";

export type HttpRequest = {
  /** Names the request in the trace. */
  readonly operation: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly method?: string;
  readonly body?: Uint8Array<ArrayBuffer>;
  readonly signal?: AbortSignal;
  /** Told how much of the body has left the client. */
  readonly onProgress?: (loaded: number) => void;
};

export type HttpReply = {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Uint8Array<ArrayBuffer>;
};

/** Sees each request when it reaches the server, and then what the server does about it. */
export type RequestObserver = (request: Request) => ObservedRequest;
export type ObservedRequest = {
  answered(status: number): void;
  /** The server sends a message over the socket that this request opened. */
  sends(data: unknown): void;
};
const UNOBSERVED: ObservedRequest = { answered() {}, sends() {} };

type Upgrade = (data: unknown, observed: ObservedRequest) => boolean;

/** Stands in for `Bun.serve` and for the network between it and the clients. */
export class SimulatedWebServer {
  #live: LiveServer | undefined;
  readonly #connections = new Map<string, Set<Connection>>();
  readonly #bodies = new Map<string, Set<RequestBody>>();
  readonly #offline = new Set<string>();
  observe: RequestObserver = () => UNOBSERVED;

  constructor(
    private readonly simulation: Simulation,
    private socketBuffer = SOCKET_BUFFER,
  ) {}

  /** The connections from now on are fast enough for all that Core sends at once. */
  speedUp(): void {
    this.socketBuffer = SOCKET_BUFFER;
  }

  /** The device of this client has no network. Its connections go silent, and new ones fail at once. */
  unplug(process: string): void {
    this.#offline.add(process);
    for (const connection of this.#connections.get(process) ?? []) connection.unplug();
    for (const body of this.#bodies.get(process) ?? []) body.lose();
  }

  get isServing(): boolean {
    return this.#live !== undefined;
  }

  get wallNow(): number {
    return this.#live?.generation.wallNow() ?? this.simulation.wallNow;
  }

  /** Until when the server does not notice that a connection is gone. */
  get pausedUntil(): number {
    return this.#live?.generation.pausedUntil ?? 0;
  }

  isUnplugged(process: string): boolean {
    return this.#offline.has(process);
  }

  /** Whether nothing reaches this client over its last connection any more, not even that it was closed. */
  isSilent(process: string): boolean {
    return [...(this.#connections.get(process) ?? [])].at(-1)?.isSilent === true;
  }

  plugIn(process: string): void {
    this.#offline.delete(process);
  }

  /** Lets this instance start the server. */
  host(generation: Generation): void {
    simulateServe(generation, (options) => this.#listen(generation, options as ServeOptions));
  }

  #listen(generation: Generation, options: ServeOptions): ServerControl {
    const live: LiveServer = { generation, options, sockets: new Set() };
    this.#live = live;
    const end = (): void => {
      if (this.#live === live) this.#live = undefined;
      for (const socket of live.sockets) socket.connection.serverEnded();
      live.sockets.clear();
    };
    generation.onEnd(end);
    const stop = async (): Promise<void> => end();
    return { ...this.#control(() => false), stop };
  }

  #control(upgrade: (data: unknown) => boolean): ServerControl {
    return {
      url: new URL(ORIGIN),
      upgrade: (_, { data }) => upgrade(data),
      requestIP: () => ({ address: "127.0.0.1" }),
      stop: () => Promise.resolve(),
    };
  }

  request(client: Generation, input: HttpRequest): Promise<HttpReply> {
    if (input.signal?.aborted) return Promise.reject(new DOMException(ABORTED, "AbortError"));
    if (this.#offline.has(client.process)) return Promise.reject(new TypeError(NO_NETWORK));
    const canceled = new AbortController();
    const body = input.body && this.#bodyOf(client, input.operation, input.body, canceled);
    const request = new Request(new URL(input.url, ORIGIN), {
      method: input.method,
      headers: { ...input.headers },
      signal: canceled.signal,
      ...(body ? { body: body.stream, duplex: "half" } : {}),
    });
    const exchange = client.exchange<HttpReply>(
      "http",
      input.operation,
      (answer) => {
        const live = this.#live;
        this.#serve(request, () => false, answer);
        if (live) body?.begin(live.generation, input.onProgress);
      },
      { describe: (reply) => String((reply as HttpReply).status) },
    );
    const abort = (): void => {
      exchange.abandon(new DOMException(ABORTED, "AbortError"));
      client.hangUp("http", () => canceled.abort());
      body?.leave();
    };
    input.signal?.addEventListener("abort", abort, { once: true });
    if (body) body.onLoss = () => exchange.abandon(new TypeError(NO_NETWORK));
    return exchange.answer.finally(() => {
      input.signal?.removeEventListener("abort", abort);
      body?.answered();
    });
  }

  #bodyOf(
    client: Generation,
    operation: string,
    bytes: Uint8Array<ArrayBuffer>,
    canceled: AbortController,
  ): RequestBody {
    const { simulation } = this;
    const id = simulation.uniqueId(`${client.id}>http.${operation} body`);
    const fate = String(simulation.choose(`body:${id}`, BODY_FATES));
    const bodies = this.#bodies.get(client.process) ?? new Set();
    this.#bodies.set(client.process, bodies);
    const body = new RequestBody({ simulation, client, id, bytes, fate, canceled }, () =>
      bodies.delete(body),
    );
    bodies.add(body);
    return body;
  }

  connect(client: Generation, headers: Readonly<Record<string, string>>): SimulatedWebSocket {
    const link = this.simulation.uniqueId(`${client.id}/socket`).slice(client.id.length + 1);
    const connection = new Connection(this.simulation, client, link, this.socketBuffer);
    if (this.#offline.has(client.process)) {
      client.after("finds no network", 0, () => connection.answered(false));
      return connection.socket;
    }
    const connections = this.#connections.get(client.process) ?? new Set();
    this.#connections.set(client.process, connections);
    connections.add(connection);
    client.onEnd(() => connections.delete(connection));
    const request = new Request(new URL("/api/socket", ORIGIN), { headers: { ...headers } });
    void client
      .exchange<boolean>(link, "open", (answer) => {
        const live = this.#live;
        let peer: ServerSocket | undefined;
        this.#serve(
          request,
          (data, { sends }) => {
            if (!live) return false;
            peer = new ServerSocket(data, connection, live, sends);
            return true;
          },
          (result) => {
            if ("error" in result || !peer || !live) return answer({ value: false });
            answer({ value: true });
            connection.accept(peer);
          },
        );
      })
      .answer.then(
        (accepted) => connection.answered(accepted),
        () => connection.answered(false),
      );
    return connection.socket;
  }

  #serve(request: Request, upgrade: Upgrade, answer: (result: Answer<HttpReply>) => void): void {
    const live = this.#live;
    if (!live) return answer({ error: new Error("Unable to connect.") });
    const { generation, options } = live;
    const observed = this.observe(request);
    let open = true;
    const settle = (result: Answer<HttpReply>): void => {
      if (!open) return;
      open = false;
      if ("value" in result) observed.answered(result.value.status);
      answer(result);
    };
    const closed = { error: new Error("The connection was closed.") };
    generation.onEnd(() => {
      if (!open) return;
      this.simulation.schedule({
        id: this.simulation.uniqueId(`${generation.id} drops a request`),
        at: this.simulation.now,
        owner: undefined,
        run: () => settle(closed),
      });
    });
    void running.run(generation, async () => {
      const response = await options.fetch(
        request,
        this.#control((data) => upgrade(data, observed)),
      );
      const { status = 101, headers = new Headers() } = response ?? {};
      // The server cannot take back its status when the body fails later, so it cuts the connection.
      const body = await response?.arrayBuffer().catch(() => undefined);
      if (response && !body) return settle(closed);
      settle({ value: { status, headers, body: new Uint8Array(body ?? new ArrayBuffer(0)) } });
    });
  }
}
