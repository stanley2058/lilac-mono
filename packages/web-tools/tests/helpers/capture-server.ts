type CapturedRequest = {
  readonly pathname: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
};

const servers: Bun.Server<undefined>[] = [];

/** Answers every request with the same JSON and records what it received. */
export function captureServer(reply: unknown, init?: ResponseInit) {
  const requests: CapturedRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      requests.push({
        pathname: new URL(request.url).pathname,
        method: request.method,
        headers: request.headers,
        body: await request.json(),
      });
      return Response.json(reply, init);
    },
  });
  servers.push(server);
  return { baseUrl: `http://127.0.0.1:${server.port}`, requests };
}

export async function stopCaptureServers(): Promise<void> {
  await Promise.all(servers.splice(0).map((server) => server.stop(true)));
}
