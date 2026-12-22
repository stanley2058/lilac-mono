import net from "node:net";
import path from "node:path";
import { caseDirectory } from "./core";

const HOST = "cdn.discordapp.com";

type Hosted = { readonly body: Uint8Array<ArrayBuffer>; readonly durationMs: number };

/**
 * Serves files at the address that Discord uses for attachments, which Core checks. Core reaches it
 * through a proxy, so the name in the address stays real.
 */
export class FakeCdn {
  private readonly files = new Map<string, Hosted>();
  private active = 0;
  /** The most downloads that ran at the same time. */
  peak = 0;

  private proxyUrl = "";

  private constructor(
    private readonly certificate: string,
    private readonly key: string,
    private readonly cleanup: AsyncDisposableStack,
  ) {}

  static async start(): Promise<FakeCdn> {
    const cleanup = new AsyncDisposableStack();
    const directory = await caseDirectory(cleanup);
    const certificate = path.join(directory, "cdn.pem");
    const key = path.join(directory, "cdn.key");
    const made =
      await Bun.$`openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
      -days 2 -subj /CN=${HOST} -addext subjectAltName=DNS:${HOST} -keyout ${key} -out ${certificate}`
        .quiet()
        .nothrow();
    if (made.exitCode) throw new Error(`No certificate: ${made.stderr}`);
    const cdn = new FakeCdn(certificate, key, cleanup);
    await cdn.listen();
    return cdn;
  }

  private async listen(): Promise<void> {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      tls: { cert: Bun.file(this.certificate), key: Bun.file(this.key) },
      fetch: (request) => this.serve(new URL(request.url).pathname),
    });
    this.cleanup.defer(() => server.stop(true));
    const sockets = new Set<net.Socket>();
    const proxy = net.createServer((client) => {
      sockets.add(client);
      client.on("error", () => client.destroy()).on("close", () => sockets.delete(client));
      // The first data is the CONNECT request. The client waits for the answer before it sends more.
      client.once("data", () => {
        const target = net.connect(server.port!, "127.0.0.1", () => {
          client.write("HTTP/1.1 200 OK\r\n\r\n");
          client.pipe(target).pipe(client);
        });
        target.on("error", () => client.destroy());
        client.on("close", () => target.destroy());
      });
    });
    const { promise, resolve } = Promise.withResolvers<void>();
    proxy.listen(0, "127.0.0.1", resolve);
    await promise;
    this.cleanup.defer(() => {
      proxy.close();
      for (const socket of sockets) socket.destroy();
    });
    this.proxyUrl = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
  }

  stop(): Promise<void> {
    return this.cleanup.disposeAsync();
  }

  coreEnv(): Record<string, string> {
    return { HTTPS_PROXY: this.proxyUrl, NODE_EXTRA_CA_CERTS: this.certificate };
  }

  /** Returns the address of a file that takes `durationMs` to arrive. */
  host(name: string, body: Uint8Array<ArrayBuffer>, durationMs = 0): string {
    const pathname = `/attachments/${this.files.size + 1}/${name}`;
    this.files.set(pathname, { body, durationMs });
    return `https://${HOST}${pathname}`;
  }

  private serve(pathname: string): Response {
    const file = this.files.get(pathname);
    if (!file) return new Response(null, { status: 404 });
    this.active += 1;
    this.peak = Math.max(this.peak, this.active);
    const { body, durationMs } = file;
    const size = Math.ceil(body.length / 100);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        // test-wait-justification: the pause is the speed of the download, which is what the case tests
        if (durationMs) await Bun.sleep(durationMs / 100);
        controller.enqueue(body.subarray(sent, sent + size));
        sent += size;
        if (sent < body.length) return;
        this.active -= 1;
        controller.close();
      },
      cancel: () => void (this.active -= 1),
    });
    return new Response(stream, { headers: { "content-length": String(body.length) } });
  }
}
