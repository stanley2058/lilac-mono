import { createServer, connect, type AddressInfo, type Server, type Socket } from "node:net";

export type Direction = "sends" | "replies";

/**
 * Stands between a client and Redis. It can keep back what goes in one direction, and it can end every
 * connection and refuse new ones, as when Redis restarts. What it has kept back is then gone.
 */
export class CuttingProxy {
  readonly #sockets = new Set<Socket>();
  readonly #kept: Array<() => void> = [];
  #held: Direction | undefined;
  #server: Server | undefined;
  #port = 0;

  constructor(private readonly target: URL) {}

  get port(): number {
    return this.#port;
  }

  async open(): Promise<void> {
    const server = createServer((client) => this.#join(client));
    this.#server = server;
    await new Promise<void>((done) => server.listen(this.#port, "127.0.0.1", done));
    this.#port = (server.address() as AddressInfo).port;
  }

  #join(client: Socket): void {
    const upstream = connect({ host: this.target.hostname, port: Number(this.target.port) });
    for (const socket of [client, upstream]) {
      this.#sockets.add(socket);
      socket.on("error", () => {});
      socket.once("close", () => {
        this.#sockets.delete(socket);
        client.destroy();
        upstream.destroy();
      });
    }
    client.on("data", (bytes) => this.#pass("sends", () => upstream.write(bytes)));
    upstream.on("data", (bytes) => this.#pass("replies", () => client.write(bytes)));
  }

  #pass(direction: Direction, send: () => void): void {
    if (this.#held === direction) this.#kept.push(send);
    else send();
  }

  hold(direction: Direction): void {
    this.#held = direction;
  }

  release(): void {
    this.#held = undefined;
    for (const send of this.#kept.splice(0)) send();
  }

  async cut(): Promise<void> {
    this.#held = undefined;
    this.#kept.length = 0;
    const closed = new Promise((done) => this.#server!.close(done));
    for (const socket of this.#sockets) socket.destroy();
    await closed;
  }
}
