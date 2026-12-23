import { createServer, type Server } from "node:net";

/**
 * A server uses the port seconds later, and again after each restart. The system gives out ports from
 * 32768 up for connections and for listeners without a port of their own, so this one stays below. The
 * listener on the port above it claims both until this process ends, so that no other test process takes
 * them.
 */
export async function unusedPort(): Promise<number> {
  for (;;) {
    const port = 20_000 + 2 * Math.floor(Math.random() * 6_000);
    const claim = await listen(port + 1);
    if (!claim) continue;
    claim.unref();
    const server = await listen(port);
    if (!server) {
      claim.close();
      continue;
    }
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    return port;
  }
}

function listen(port: number): Promise<Server | undefined> {
  const server = createServer();
  return new Promise((resolve) => {
    server.once("error", () => resolve(undefined));
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
