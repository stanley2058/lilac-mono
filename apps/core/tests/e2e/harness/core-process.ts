import { appendFile, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { withinRedisDeadline } from "../../../../../packages/event-bus/tests/helpers/isolated-redis";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../../..");

/**
 * Core uses the port seconds later, and again after each restart. The system gives out ports from 32768 up
 * for connections and for listeners without a port of their own, so this one stays below. The listener on
 * the port above it claims both until this process ends, so that no other test process takes them.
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

export type CoreLayout = {
  directory: string;
  dataDir: string;
  workspace: string;
  nativeUrl: string;
  toolUrl: string;
  env: Record<string, string | undefined>;
};

export type ModelProvider =
  | "chat-completions"
  | "responses-sse"
  | "responses-ws"
  | "responses-auto";

export type CoreConfigOptions = {
  modelUrl: string;
  provider?: ModelProvider;
  mcpServers?: Record<string, Record<string, unknown>>;
  /** Merged over the defaults at the top level. */
  config?: Record<string, unknown>;
  env?: Record<string, string | undefined>;
  /** Runs after the data directory is written, to add files such as credentials under it. */
  prepare?: (layout: CoreLayout) => void | Promise<void>;
};

export const OWNER = { username: "owner", password: "e2e-owner-password" };

export async function prepareCore(
  directory: string,
  options: CoreConfigOptions,
): Promise<CoreLayout> {
  const dataDir = path.join(directory, "data");
  const workspace = path.join(directory, "workspace");
  const bin = path.join(directory, "bin");
  await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(workspace), mkdir(bin)]);
  const nativePort = await unusedPort();
  const toolPort = await unusedPort();
  const nativeUrl = `http://127.0.0.1:${nativePort}`;
  const toolUrl = `http://127.0.0.1:${toolPort}`;
  const { surface: surfaceOverride, ...configOverride } = options.config ?? {};
  const provider = options.provider ?? "chat-completions";
  const providerPrefix = provider === "chat-completions" ? "openai-compatible" : "openai";
  await writeFile(
    path.join(dataDir, "core-config.yaml"),
    JSON.stringify({
      configVersion: 3,
      basePrompt: "You are the e2e scenario agent.",
      models: {
        main: { model: `${providerPrefix}/scripted-main` },
        fast: { model: `${providerPrefix}/scripted-fast` },
      },
      ...configOverride,
      surface: {
        native: {
          enabled: true,
          installationId: "e2e",
          host: "127.0.0.1",
          port: nativePort,
          publicUrl: nativeUrl,
          allowedOrigins: [nativeUrl],
        },
        ...(surfaceOverride as Record<string, unknown> | undefined),
      },
    }),
  );
  await writeFile(
    path.join(dataDir, "mcp-config.yaml"),
    JSON.stringify({ configVersion: 1, servers: options.mcpServers ?? {} }),
  );
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: directory,
    TMPDIR: directory,
    DATA_DIR: dataDir,
    LILAC_WORKSPACE_DIR: workspace,
    LL_TOOL_SERVER_PORT: String(toolPort),
    TOOL_SERVER_BACKEND_URL: toolUrl,
    LOG_LEVEL: process.env.LILAC_E2E_LOG_LEVEL ?? "error",
    CLERK_TELEMETRY_DISABLED: "1",
    OPENAI_COMPATIBLE_BASE_URL: options.modelUrl,
    OPENAI_COMPATIBLE_API_KEY: "e2e",
    OPENAI_BASE_URL: `${options.modelUrl}/v1`,
    OPENAI_API_KEY: "e2e-openai-key",
    OPENAI_RESPONSES_TRANSPORT:
      provider === "responses-ws" ? "websocket" : provider === "responses-auto" ? "auto" : "sse",
    LILAC_NATIVE_LOCAL_USERNAME: OWNER.username,
    LILAC_NATIVE_LOCAL_PASSWORD_HASH: await Bun.password.hash(OWNER.password, {
      algorithm: "argon2id",
      memoryCost: 4096,
      timeCost: 1,
    }),
    LILAC_NATIVE_SESSION_SECRET: "e2e-native-session-secret-0123456789abcdef",
    ...options.env,
  };
  const layout = { directory, dataDir, workspace, nativeUrl, toolUrl, env };
  await options.prepare?.(layout);
  return layout;
}

/**
 * Agents reach Level 2 tools through the `tools` command, so it runs the client source of the
 * same checkout as Core, as the image ships them together.
 */
export async function writeToolsShim(layout: CoreLayout, root: string): Promise<void> {
  const shim = path.join(layout.directory, "bin", "tools");
  await writeFile(
    shim,
    `#!/bin/sh\nexec "${process.execPath}" "${path.join(root, "apps/tool-bridge/client.ts")}" "$@"\n`,
  );
  await chmod(shim, 0o755);
}

/** Other checkouts get a copy that imports their own runtime. */
async function childEntry(root: string): Promise<string> {
  const current = path.join(import.meta.dir, "core-child.ts");
  if (path.resolve(root) === REPO_ROOT) return current;
  const entry = path.join(root, "apps/core/e2e-core-child.ts");
  const source = (await readFile(current, "utf8")).replace(
    "../../../src/runtime/create-core-runtime",
    "./src/runtime/create-core-runtime",
  );
  await writeFile(entry, source);
  return entry;
}

export type CoreProcess = {
  readonly child: Bun.Subprocess;
  readonly output: () => string;
  ready(): Promise<void>;
  stop(): Promise<void>;
  kill(): Promise<void>;
};

export async function startCore(
  layout: CoreLayout,
  redisUrl: string,
  root: string = REPO_ROOT,
): Promise<CoreProcess> {
  await writeToolsShim(layout, root);
  const entry = await childEntry(root);
  const phases = new Map<string, PromiseWithResolvers<void>>();
  const seen = new Set<string>();
  const fatal: string[] = [];
  let output = "";
  const child = Bun.spawn([process.execPath, "--no-env-file", entry], {
    cwd: layout.directory,
    env: { ...layout.env, REDIS_URL: redisUrl },
    stdout: "pipe",
    stderr: "pipe",
    ipc(message: { phase: string; error?: string }) {
      if (message.phase === "fatal") fatal.push(message.error ?? "Unknown runtime failure");
      seen.add(message.phase);
      phases.get(message.phase)?.resolve();
    },
  });
  // LILAC_E2E_LOG_DIR keeps each Core process's output for debugging a failed scenario.
  const logDir = process.env.LILAC_E2E_LOG_DIR;
  const logFile = logDir ? path.join(logDir, `core-${child.pid}.log`) : undefined;
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      const text = decoder.decode(chunk, { stream: true });
      output += text;
      if (logFile) await appendFile(logFile, text);
    }
  };
  void drain(child.stdout);
  void drain(child.stderr);
  const phase = async (name: string, timeoutMs = 30_000) => {
    if (seen.has(name)) return;
    const waiter = phases.get(name) ?? Promise.withResolvers<void>();
    phases.set(name, waiter);
    await withinRedisDeadline(
      Promise.race([
        waiter.promise,
        child.exited.then((code) => {
          if (seen.has(name)) return;
          throw new Error(`Core exited ${code} before ${name}:\n${output.slice(-8_000)}`);
        }),
      ]),
      `Core ${name}`,
      timeoutMs,
    );
  };
  return {
    child,
    output: () => output,
    ready: () => phase("ready"),
    async stop() {
      if (child.exitCode !== null) return;
      child.send("stop");
      await phase("stopped");
      await child.exited;
      if (fatal.length) throw new Error(`Core reported fatal errors:\n${fatal.join("\n")}`);
    },
    async kill() {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
    },
  };
}
