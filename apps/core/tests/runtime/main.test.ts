import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { prepareCore } from "../e2e/harness/core-process";
import { TRANSPILER_CACHE_ENV } from "../helpers/transpiler-cache";

const ENTRY = path.resolve(import.meta.dir, "../../src/runtime/main.ts");

let cleanup = new AsyncDisposableStack();
afterEach(async () => {
  await cleanup.disposeAsync();
  cleanup = new AsyncDisposableStack();
});

/** Answers what a client asks when it connects. From the first `silentFrom` on, it answers nothing. */
async function silentRedis(silentFrom: string) {
  const asked = Promise.withResolvers<void>();
  const sockets = new Set<Socket>();
  let isSilent = false;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      const commands = [...chunk.toString().matchAll(/\*\d+\r\n\$\d+\r\n(\w+)\r\n/gu)];
      for (const [, name] of commands) {
        if (name!.toLowerCase() === silentFrom) {
          isSilent = true;
          asked.resolve();
        }
        if (!isSilent) socket.write("+OK\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.defer(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The server has no TCP address");
  return { url: `redis://127.0.0.1:${address.port}`, asked: asked.promise };
}

test.each([
  { moment: "is created", silentFrom: "ping" },
  { moment: "starts", silentFrom: "xgroup" },
])(
  "a SIGTERM while Core $moment closes its databases",
  async ({ silentFrom }) => {
    const directory = await mkdtemp(path.join(tmpdir(), "lilac-core-main-"));
    cleanup.defer(() => rm(directory, { recursive: true, force: true }));
    const redis = await silentRedis(silentFrom);
    const layout = await prepareCore(directory, { modelUrl: "http://127.0.0.1:9" });
    const child = Bun.spawn([process.execPath, "--no-env-file", ENTRY], {
      cwd: directory,
      env: {
        ...layout.env,
        ...TRANSPILER_CACHE_ENV,
        LILAC_TELEMETRY_DISABLED: "1",
        REDIS_URL: redis.url,
      },
      stdout: "ignore",
      stderr: "pipe",
    });
    cleanup.defer(async () => {
      child.kill("SIGKILL");
      await child.exited;
    });
    const errors = new Response(child.stderr).text();
    await Promise.race([redis.asked, child.exited]);
    const files = async () => (await readdir(layout.dataDir)).filter((name) => /\.db/u.test(name));
    expect((await files()).filter((name) => name.endsWith("-wal"))).not.toEqual([]);

    child.kill("SIGTERM");

    const exitCode = await child.exited;
    expect({ exitCode, errors: exitCode === 0 ? "" : await errors }).toEqual({
      exitCode: 0,
      errors: "",
    });
    expect((await files()).filter((name) => name.endsWith("-wal"))).toEqual([]);
  },
  30_000,
);
