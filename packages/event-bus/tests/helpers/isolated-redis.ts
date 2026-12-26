import { createServer, connect, type Socket } from "node:net";
import Redis from "ioredis";
import { unusedPort } from "./unused-port";

export async function withinRedisDeadline<T>(
  operation: Promise<T>,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function docker(...args: string[]): Promise<string> {
  const commandProcess = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  try {
    const [code, stdout, stderr] = await withinRedisDeadline(
      Promise.all([
        commandProcess.exited,
        new Response(commandProcess.stdout).text(),
        new Response(commandProcess.stderr).text(),
      ]),
      `docker ${args[0]}`,
      30_000,
    );
    if (code !== 0)
      throw new Error(
        `Isolated Redis requires Docker with redis:7-alpine available: ${stderr.trim()}`,
      );
    return stdout.trim();
  } finally {
    if (commandProcess.exitCode === null) commandProcess.kill("SIGKILL");
  }
}

async function ready(url: string, name: string): Promise<void> {
  const redis = new Redis(url, { connectTimeout: 1_000, maxRetriesPerRequest: null });
  redis.on("error", () => {});
  try {
    // Another process can take the loopback port while the container is stopped.
    const config = await withinRedisDeadline(
      redis.config("GET", "dbfilename"),
      "isolated Redis readiness",
    );
    if (!Array.isArray(config) || config[1] !== `${name}.rdb`)
      throw new Error("Unexpected Redis on the test port");
  } finally {
    redis.disconnect();
  }
}

/**
 * Runs a shell script whose input ends when `end` is called or this process is gone. An interrupt kills
 * the workers of `bun test --parallel` at once, so they cannot clean up themselves. The script has its
 * own session, which the interrupt does not reach.
 */
export function outliving(script: string, ...args: string[]) {
  // When a test times out, Bun sends SIGTERM to all processes that the test started.
  const child = Bun.spawn(["sh", "-c", `trap '' TERM\n${script}`, "sh", ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  return {
    child,
    async end() {
      await child.stdin.end();
      const code = await child.exited;
      if (code !== 0) throw new Error(`Cleanup of ${args[0]} exited with ${code}`);
    },
  };
}

// Every bridge teardown changes host interfaces and can interrupt unrelated Chromium requests.
// Docker Desktop and rootless Docker have a different loopback interface from the test process.
function usesHostNetwork(platform: NodeJS.Platform, engine: string) {
  return platform === "linux" && !/Docker Desktop|name=rootless/iu.test(engine);
}

export function redisContainerArgs(platform: NodeJS.Platform, engine: string, port: number) {
  const host = usesHostNetwork(platform, engine);
  const network = host ? ["--network", "host"] : ["--publish", `127.0.0.1:${port}:6379`];
  const listen = host ? ["--bind", "127.0.0.1", "--port", String(port)] : [];
  return [...network, "redis:7-alpine", "redis-server", ...listen];
}

// Docker prints the ID of a container also when it cannot start it. The shell ignores SIGPIPE, which
// would end it before the removal when its test is gone by the time the container has started.
const CONTAINER = `trap '' PIPE
name=$1
shift
docker run --detach --name "$name" "$@" --dbfilename "$name.rdb" \
  --appendonly yes --appendfsync always --save "" >&2 && echo started && cat
docker rm --force --volumes "$name" >&2`;

export async function createIsolatedRedis() {
  const name = `lilac-redis-test-${crypto.randomUUID()}`;
  const port = await unusedPort();
  const url = `redis://127.0.0.1:${port}`;
  const engine =
    process.platform === "linux"
      ? await docker("info", "--format", "{{.OperatingSystem}} {{json .SecurityOptions}}")
      : "";
  const container = outliving(
    CONTAINER,
    name,
    ...redisContainerArgs(process.platform, engine, port),
  );
  const close = () => withinRedisDeadline(container.end(), "docker rm", 30_000);
  try {
    const started = await withinRedisDeadline(
      container.child.stdout.getReader().read(),
      "docker run",
      30_000,
    );
    if (!started.value)
      throw new Error(
        `Isolated Redis requires Docker with redis:7-alpine available: ${await new Response(container.child.stderr).text()}`,
      );
    await ready(url, name);
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
  return {
    hostNetwork: usesHostNetwork(process.platform, engine),
    get url() {
      return url;
    },
    async stop() {
      await docker("kill", "--signal", "KILL", name);
    },
    async start() {
      await docker("start", name);
      await ready(url, name);
    },
    close,
  };
}

const MATCHED_BEFORE_CHARS = 1024 * 1024;

/** A large reply arrives in several parts. `before` is what the same connection received just before. */
type ReplyMatcher = (reply: string, before: string) => boolean;

export async function createRedisFaultProxy(targetUrl: string, port = 0) {
  const target = new URL(targetUrl);
  const sockets = new Set<Socket>();
  let closed = false;
  let offline = false;
  let suppressReplies = false;
  let delayMs = 0;
  let trap: { matches: ReplyMatcher; act: "cut" | "hold"; sprung: () => void } | undefined;
  const server = createServer((client) => {
    if (offline) {
      client.destroy();
      return;
    }
    const upstream = connect({ host: target.hostname, port: Number(target.port) });
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.once("close", () => {
        sockets.delete(socket);
        client.destroy();
        upstream.destroy();
      });
    }
    client.pipe(upstream);
    let sent = Promise.resolve();
    let held = false;
    let before = "";
    upstream.on("data", (chunk: Buffer) => {
      if (suppressReplies || held) return;
      const reply = trap ? chunk.toString() : "";
      if (trap?.matches(reply, before)) {
        held = true;
        if (trap.act === "cut") client.destroy();
        trap.sprung();
        trap = undefined;
        return;
      }
      before = (before + reply).slice(-MATCHED_BEFORE_CHARS);
      const due = performance.now() + delayMs;
      // Each reply waits for the one before it, so a shorter delay cannot reorder them.
      sent = sent.then(async () => {
        const wait = due - performance.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        client.write(chunk);
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Proxy has no TCP address");
  return {
    url: `redis://127.0.0.1:${address.port}`,
    blockReplies() {
      suppressReplies = true;
    },
    delayReplies(ms: number) {
      delayMs = ms;
    },
    /**
     * Keeps back the first reply that matches, and either closes its connection or leaves it open
     * and silent. Resolves when that happens.
     */
    onReply(matches: ReplyMatcher, act: "cut" | "hold"): Promise<void> {
      return new Promise((sprung) => {
        trap = { matches, act, sprung };
      });
    },
    disconnect() {
      offline = true;
      for (const socket of sockets) socket.destroy();
    },
    reconnect() {
      offline = false;
      suppressReplies = false;
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
