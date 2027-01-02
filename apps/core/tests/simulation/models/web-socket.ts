import type { Domain } from "../engine/decisions";
import { running } from "../engine/globals";
import type { Generation, Simulation } from "../engine/simulation";

/** What Bun's server allows between two signs of life, as the gateway configures it. */
const IDLE_MS = 120_000;
/** Browsers stop waiting for the other side of a close after about this time. */
const CLOSE_TIMEOUT_MS = 2_000;
const LOST = 1006;
/** What happens to a message: it arrives, the connection breaks, or the path goes silent without a sign. */
const MESSAGE_FATES: Domain = ["ok", "cut", "silent"];

export type SocketHandlers = {
  open(socket: ServerSocket): void;
  message(socket: ServerSocket, message: string): unknown;
  close(socket: ServerSocket, code: number, reason: string): void;
};

/** What a server socket needs of the server that it belongs to. */
type SocketHost = {
  readonly generation: Generation;
  readonly options: { readonly websocket: SocketHandlers };
  readonly sockets: Set<ServerSocket>;
};

/** One WebSocket with its two ends and the path between them. */
export class Connection {
  readonly socket: SimulatedWebSocket;
  #server: ServerSocket | undefined;
  #path: "up" | "silent" | "down" = "up";
  /** What the server sent and the client has not received. */
  #waiting = 0;

  constructor(
    private readonly simulation: Simulation,
    private readonly client: Generation,
    private readonly link: string,
    private readonly buffer: number,
  ) {
    this.socket = new SimulatedWebSocket(this);
    client.onEnd(() => this.#clientEnded());
  }

  accept(server: ServerSocket): void {
    if (this.socket.readyState > 1 || !this.client.alive) return;
    this.#server = server;
    running.run(server.live.generation, () => server.open());
  }

  answered(accepted: boolean): void {
    if (this.socket.readyState > 1) return this.#dropServer(1001);
    if (accepted) return this.socket.opened();
    this.#dropServer(LOST);
    this.socket.closed(LOST);
  }

  #dropServer(code: number): void {
    this.client.hangUp(this.link, () => this.#server?.drop(code));
  }

  toServer(message: string): void {
    this.#carry(">", () => this.#server?.receive(message));
  }

  /** As the server's `send`: the length, -1 when the message has to wait, and 0 when it is dropped. */
  toClient(message: string): number {
    if (this.#waiting > this.buffer) {
      this.#overflow();
      return 0;
    }
    const mustWait = this.#waiting > this.buffer / 8;
    this.#waiting += message.length;
    this.#carry("<", () => {
      this.#waiting -= message.length;
      this.socket.receive(message);
    });
    return mustWait ? -1 : message.length;
  }

  #overflow(): void {
    const server = this.#server;
    if (!server) return;
    const { simulation, client, link } = this;
    simulation.schedule({
      id: simulation.uniqueId(`${client.id} ${link} is too slow`),
      at: simulation.now,
      owner: server.live.generation,
      run: () => {
        if (this.#path === "up") this.#cut();
        else server.drop(LOST);
      },
    });
  }

  get isSilent(): boolean {
    return this.#path === "silent";
  }

  unplug(): void {
    if (this.#path === "up") this.#silence();
  }

  #carry(direction: ">" | "<", receive: () => void): void {
    if (this.#path !== "up" || !this.client.alive) return;
    const { simulation, client, link } = this;
    const id = simulation.uniqueId(`${client.id}${direction}${link} carries`);
    const fate = simulation.choose(`net:${id}`, MESSAGE_FATES);
    if (fate === "ok") return client.deliver(link, direction, "message", receive);
    simulation.note(`${id} is lost, its connection is ${fate}`);
    if (fate === "cut") return this.#cut();
    this.#silence();
  }

  #cut(): void {
    this.#path = "down";
    this.client.hangUp(
      this.link,
      () => this.#server?.drop(LOST),
      () => this.socket.closed(LOST),
    );
  }

  /** No end learns of it. The server gives up on its own, and a client only when it asks for an answer. */
  #silence(): void {
    this.#path = "silent";
    const server = this.#server;
    if (!server) return;
    this.simulation.schedule({
      id: `${this.client.id} ${this.link} is idle`,
      at: this.simulation.now + IDLE_MS,
      owner: server.live.generation,
      run: () => server.drop(LOST),
    });
  }

  closeFromClient(): void {
    if (this.#path === "up") {
      this.#path = "down";
      this.client.hangUp(
        this.link,
        () => this.#server?.drop(1005),
        () => this.socket.closed(1005),
      );
      return;
    }
    this.client.after("socket close", CLOSE_TIMEOUT_MS, () => this.socket.closed(LOST));
  }

  closeFromServer(code: number): void {
    if (this.#path !== "up") return;
    this.#path = "down";
    this.client.deliver(this.link, "<", "close", () => this.socket.closed(code));
  }

  serverEnded(): void {
    if (this.#path !== "up") return;
    const { simulation, client, link } = this;
    this.#path = "down";
    simulation.schedule({
      id: `${client.id} ${link} loses its server`,
      at: simulation.now,
      owner: client,
      run: () => {
        const fate = simulation.choose(`lost:${client.id}/${link}`, ["closed", "silent"]);
        if (fate === "silent") {
          this.#path = "silent";
          return simulation.note(`${client.id} ${link} is silent`);
        }
        client.deliver(link, "<", "close", () => this.socket.closed(LOST));
      },
    });
  }

  #clientEnded(): void {
    if (this.#path !== "up") return;
    this.#path = "down";
    this.#dropServer(1001);
  }
}

/** The side of `Bun.serve`. */
export class ServerSocket {
  #open = true;

  constructor(
    readonly data: unknown,
    readonly connection: Connection,
    readonly live: SocketHost,
    private readonly onSend: (data: unknown) => void,
  ) {}

  open(): void {
    this.live.sockets.add(this);
    this.live.options.websocket.open(this);
  }

  receive(message: string): void {
    if (!this.#open || !this.live.generation.alive) return;
    running.run(this.live.generation, () => {
      void this.live.options.websocket.message(this, message);
    });
  }

  send(message: string): number {
    if (!this.#open) return 0;
    this.onSend(this.data);
    return this.connection.toClient(message);
  }

  close(code = 1000): void {
    if (!this.#open) return;
    this.connection.closeFromServer(code);
    this.drop(code);
  }

  /** The server learns that the connection is gone. */
  drop(code: number): void {
    if (!this.#open || !this.live.generation.alive) return;
    this.#open = false;
    this.live.sockets.delete(this);
    running.run(this.live.generation, () => this.live.options.websocket.close(this, code, ""));
  }
}

/** The side of the browser, as far as oRPC and the client use it. */
export class SimulatedWebSocket extends EventTarget {
  readyState = 0;

  constructor(private readonly connection: Connection) {
    super();
  }

  opened(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }

  receive(data: string): void {
    if (this.readyState !== 1) return;
    this.dispatchEvent(Object.assign(new Event("message"), { data }));
  }

  send(message: string): void {
    if (this.readyState === 1) this.connection.toServer(message);
  }

  close(): void {
    if (this.readyState > 1) return;
    this.readyState = 2;
    this.connection.closeFromClient();
  }

  closed(code: number): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code }));
  }
}
