import { afterEach, describe, expect, it, jest, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  serverToolFailure,
  ToolPluginCleanupError,
  ToolPluginHookError,
  ToolPluginManager,
  type Level1ToolSpec,
} from "@stanley2058/lilac-plugin-runtime";
import { createLogger, parseCoreConfigV3ToUniversal } from "@stanley2058/lilac-utils";
import { Panic, Result, TaggedError } from "better-result";

import {
  createToolServer as createToolServerImpl,
  type ToolServerOptions,
  type ToolServerHealthSnapshot,
} from "../src/tool-server/create-tool-server";
import type {
  RequestContext,
  ServerTool,
  ServerToolListResult,
} from "@stanley2058/lilac-surface-contracts/server-tool";
import {
  HEARTBEAT_LEVEL2_CALLABLES,
  RequestControlAuthority,
} from "../src/tool-server/request-control-authority";
import { requestInvocationCwd } from "../src/tool-server/request-invocation-cwd";
import { decodeToolInput } from "@stanley2058/lilac-plugin-runtime";
import { SSH } from "../src/tool-server/tools/ssh";
import type { AuthenticatedRequestProjection } from "@stanley2058/lilac-surface-contracts/authenticated-request";

const originalMemoryUsage = process.memoryUsage;
const TEST_OPERATOR_TOKEN = "tool-server-test-operator";

function createToolServer(options: ToolServerOptions) {
  const hasExplicitAuthority =
    options.authorizeControlRequest !== undefined ||
    options.requestMessageCache !== undefined ||
    options.getConfig !== undefined ||
    options.resolveServerSafetyMode !== undefined ||
    options.operatorTokenSha256 !== undefined;
  if (hasExplicitAuthority) return createToolServerImpl(options);
  const server = createToolServerImpl({
    ...options,
    canonicalWorkspaceRoot: options.canonicalWorkspaceRoot ?? "/workspace",
    operatorTokenSha256: createHash("sha256").update(TEST_OPERATOR_TOKEN).digest("hex"),
  });
  const handle = server.app.handle.bind(server.app);
  server.app.handle = (request: Request) => {
    const hasLilacHeader = Array.from(request.headers.keys()).some((key) =>
      key.startsWith("x-lilac-"),
    );
    if (hasLilacHeader) return handle(request);
    const headers = new Headers(request.headers);
    headers.set("x-lilac-operator-token", TEST_OPERATOR_TOKEN);
    return handle(new Request(request, { headers }));
  };
  return server;
}

function discordRequestProjection(input: {
  readonly requestId: string;
  readonly sessionId: string;
  readonly userId?: string;
  readonly verifiedIngress?: boolean;
}): AuthenticatedRequestProjection {
  const sessionRef = { platform: "discord" as const, channelId: input.sessionId };
  return {
    requestId: input.requestId,
    requestClient: "discord",
    sessionId: input.sessionId,
    source: "external",
    platform: "discord",
    sessionRef,
    ...(input.userId
      ? {
          authenticatedOrigin: {
            platform: "discord" as const,
            userId: input.userId,
            sessionRef,
          },
        }
      : {}),
    authenticationMetadataKind: input.userId ? "origin" : "absent",
    verifiedIngress: input.verifiedIngress ?? input.userId !== undefined,
  };
}

type BuildEnvSnapshot = {
  LILAC_BUILD_VERSION: string | undefined;
  LILAC_BUILD_COMMIT: string | undefined;
  LILAC_BUILD_DIRTY: string | undefined;
  LILAC_BUILD_AT: string | undefined;
};

function setMockMemoryUsage(memory: ReturnType<typeof process.memoryUsage>) {
  process.memoryUsage = (() => memory) as typeof process.memoryUsage;
}

function snapshotBuildEnv(): BuildEnvSnapshot {
  return {
    LILAC_BUILD_VERSION: process.env.LILAC_BUILD_VERSION,
    LILAC_BUILD_COMMIT: process.env.LILAC_BUILD_COMMIT,
    LILAC_BUILD_DIRTY: process.env.LILAC_BUILD_DIRTY,
    LILAC_BUILD_AT: process.env.LILAC_BUILD_AT,
  };
}

function restoreBuildEnv(snapshot: BuildEnvSnapshot) {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) {
      delete process.env[key];
      continue;
    }

    process.env[key] = value;
  }
}

async function writePluginServerTool(params: {
  dataDir: string;
  pluginId: string;
  callableId: string;
  value: string;
}): Promise<void> {
  const pluginDir = path.join(params.dataDir, "plugins", params.pluginId, "dist");
  await fs.mkdir(pluginDir, { recursive: true });
  await fs.writeFile(
    path.join(pluginDir, "..", "package.json"),
    JSON.stringify(
      {
        name: params.pluginId,
        version: "0.0.1",
        lilac: {
          plugin: "./dist/index.js",
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  await fs.writeFile(
    path.join(pluginDir, "index.js"),
    `import { Result } from ${JSON.stringify(import.meta.resolve("better-result"))};
export default {
  meta: { id: "${params.pluginId}" },
  create() {
    return {
      level2: [{
        id: "${params.pluginId}",
        async init() {},
        async destroy() {},
        async list() { return [{ callableId: "${params.callableId}", name: "${params.callableId}", description: "${params.callableId}", shortInput: [], input: [] }]; },
        async call() { return Result.ok({ value: "${params.value}" }); },
      }],
    };
  },
};`,
    "utf8",
  );
}

function observeHttpStop(server: ReturnType<typeof createToolServer>): Promise<void> {
  const stopped = Promise.withResolvers<void>();
  server.app.onStop(() => stopped.resolve());
  return stopped.promise;
}

async function initToolServer(options: ToolServerOptions, create = createToolServer) {
  const server = create(options);
  try {
    await server.init();
  } catch (error) {
    await Promise.allSettled([server.stop()]);
    throw error;
  }
  return { ...server, [Symbol.asyncDispose]: server.stop };
}

type TestServer = Pick<ReturnType<typeof createToolServer>, "app">;

function getPath(server: TestServer, pathname: string, headers?: Record<string, string>) {
  return server.app.handle(new Request(`http://localhost${pathname}`, { headers }));
}

function callTool(
  server: TestServer,
  callableId: string,
  input: unknown = {},
  headers: Record<string, string> = {},
) {
  return server.app.handle(
    new Request("http://localhost/call", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ callableId, input }),
    }),
  );
}

function toolError(kind: string, code: string, message: string, retryable = false) {
  return { status: "error", error: { kind, code, message, retryable } };
}

function restrictedModeDenial(callableId: string) {
  return toolError(
    "denied",
    "restricted_mode_denied",
    `Tool '${callableId}' is not allowed in restricted public-session mode`,
  );
}

function toolEntry(callableId: string, name = callableId, description = name) {
  return { callableId, name, description, shortInput: [] };
}

function serverTool(
  id: string,
  entries: ServerToolListResult,
  call: ServerTool["call"] = async () => Result.ok({ ok: true }),
): ServerTool {
  return { id, init: async () => {}, destroy: async () => {}, list: async () => entries, call };
}

function recordContexts(contexts: RequestContext[]): ServerTool["call"] {
  return async (_callableId, _input, options) => {
    if (options?.context) contexts.push(options.context);
    return Result.ok({ ok: true });
  };
}

function cachedOrigins(
  getOrigin: NonNullable<NonNullable<ToolServerOptions["requestMessageCache"]>["getOrigin"]>,
) {
  return { get: () => [{ role: "user", content: "cached" }], getOrigin };
}

function createTestLogger(chunks: string[], module: string, logLevel?: "debug") {
  const output = { write: (chunk: string) => chunks.push(chunk) };
  return createLogger({ module, logLevel, outputFormat: "jsonl", stdout: output, stderr: output });
}

type TestPluginManager = typeof ToolPluginManager<
  Record<string, never>,
  Level1ToolSpec<Record<string, never>>,
  ServerTool
>;

function createPluginManager(
  options: Pick<ConstructorParameters<TestPluginManager>[0], "dataDir" | "builtinPlugins">,
): InstanceType<TestPluginManager> {
  return new ToolPluginManager({
    runtime: {},
    adaptLevel1Item: (spec) => spec,
    adaptLevel2Item: (tool) => tool,
    ...options,
  });
}

const okHook = async () => Result.ok();
const emptyPluginManager = {
  init: okHook,
  destroy: okHook,
  reload: okHook,
  getLevel2Tools: () => [],
};

async function useTemporarySocket(prefix: string, name = "server.sock") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const previousSocket = process.env.TOOL_SERVER_BACKEND_SOCKET;
  const socketPath = path.join(root, name);
  process.env.TOOL_SERVER_BACKEND_SOCKET = socketPath;
  return {
    root,
    path: socketPath,
    async [Symbol.asyncDispose]() {
      if (previousSocket === undefined) delete process.env.TOOL_SERVER_BACKEND_SOCKET;
      else process.env.TOOL_SERVER_BACKEND_SOCKET = previousSocket;
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

function leaveStaleSocket(socketPath: string) {
  const child = Bun.spawnSync([
    process.execPath,
    "-e",
    `Bun.serve({unix:${JSON.stringify(socketPath)},fetch:()=>new Response()});process.exit(0);`,
  ]);
  expect(child.exitCode).toBe(0);
}

function failHttpStop(server: TestServer, failure: Error) {
  const originalStop = server.app.stop.bind(server.app);
  jest.spyOn(server.app, "stop").mockImplementation(() => {
    void originalStop();
    throw failure;
  });
  return { [Symbol.dispose]: () => void jest.restoreAllMocks() };
}

function timeoutMessage(timeoutMs: number): string {
  return `Tool call timed out after ${timeoutMs}ms. It may have taken effect, so check before you repeat it.`;
}

function useFakeTimers() {
  jest.useFakeTimers({ now: 0 });
  return { [Symbol.dispose]: () => void jest.useRealTimers() };
}

describe("createToolServer", () => {
  it("serves and cleans up the configured unix socket", async () => {
    await using socket = await useTemporarySocket("lilac-tool-server-socket-", "tool-server.sock");
    const unrelatedPath = path.join(socket.root, "unrelated.txt");
    await using server = await initToolServer({ tools: [] });
    await server.start(0);
    const response = await fetch("http://localhost/healthz", { unix: socket.path });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ live: true });
    await fs.writeFile(unrelatedPath, "keep");
    process.env.TOOL_SERVER_BACKEND_SOCKET = unrelatedPath;
    await server.stop();
    expect(await fs.readdir(socket.root)).toEqual(["unrelated.txt"]);
    expect(await fs.readFile(unrelatedPath, "utf8")).toBe("keep");
  });

  it("refuses a live socket without disrupting its server", async () => {
    await using socket = await useTemporarySocket("lilac-socket-live-");
    await using first = await initToolServer({ tools: [] });
    await first.start(0);
    const identity = await fs.lstat(socket.path);
    await using second = await initToolServer({ tools: [] });
    await expect(second.start(0)).rejects.toThrow("already in use");
    expect((await fs.lstat(socket.path)).ino).toBe(identity.ino);
    expect((await first.getHealthSnapshot()).ready).toBe(true);
    expect(second.app.server).toBeNull();
  });

  it("allows only one concurrent startup to publish the socket", async () => {
    await using socket = await useTemporarySocket("lilac-socket-race-");
    const servers = [createToolServer({ tools: [] }), createToolServer({ tools: [] })];
    try {
      await Promise.all(servers.map((server) => server.init()));
      const results = await Promise.allSettled(servers.map((server) => server.start(0)));
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      const response = await fetch("http://localhost/readyz", { unix: socket.path });
      expect(response.status).toBe(200);
    } finally {
      await Promise.all(servers.map((server) => server.stop()));
      expect(await fs.readdir(socket.root)).toEqual([]);
    }
  });

  it("bounds the readiness probe when the socket accepts but HTTP hangs", async () => {
    await using _socket = await useTemporarySocket("lilac-socket-hung-");
    await using server = await initToolServer({ tools: [] });
    await server.start(0);
    const originalFetch = server.app.fetch.bind(server.app);
    const timeoutSignal = AbortSignal.timeout.bind(AbortSignal);
    try {
      jest.spyOn(server.app, "fetch").mockImplementation((request) => {
        if (new URL(request.url).pathname === "/versionz") return new Promise<Response>(() => {});
        return originalFetch(request);
      });
      jest.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeoutSignal(ms / 20));
      const health = await server.getHealthSnapshot();
      expect(health.ready).toBe(false);
      expect(health.live).toBe(true);
    } finally {
      jest.restoreAllMocks();
    }
  });

  it("reclaims a socket left by an exited process", async () => {
    await using socket = await useTemporarySocket("lilac-socket-stale-");
    leaveStaleSocket(socket.path);
    expect((await fs.lstat(socket.path)).isSocket()).toBe(true);
    await using server = await initToolServer({ tools: [] });
    await server.start(0);
    expect((await server.getHealthSnapshot()).ready).toBe(true);
    await server.stop();
    expect(await fs.readdir(socket.root)).toEqual([]);
  });

  it("finishes pending startup before shutting down both listeners", async () => {
    await using socket = await useTemporarySocket("lilac-socket-stop-start-");
    leaveStaleSocket(socket.path);
    await using server = await initToolServer({ tools: [] });
    const httpStopped = observeHttpStop(server);
    const starting = server.start(0);
    await server.stop();
    await starting;
    await httpStopped;
    expect(server.app.server).toBeNull();
    expect(await fs.readdir(socket.root)).toEqual([]);
    expect((await server.getHealthSnapshot()).ready).toBe(false);
  });

  it("reports an unlinked socket as unready and preserves its replacement on stop", async () => {
    await using socket = await useTemporarySocket("lilac-socket-replaced-");
    const first = createToolServer({ tools: [] });
    const second = createToolServer({ tools: [] });
    try {
      await first.init();
      await first.start(0);
      await fs.unlink(socket.path);
      const health = await first.getHealthSnapshot();
      expect(health.live).toBe(true);
      expect(health.ready).toBe(false);
      expect(health.checks.find((check) => check.name === "tool-server.listening")?.ok).toBe(false);
      expect((await getPath(first, "/readyz")).status).toBe(503);
      await second.init();
      await second.start(0);
      expect((await first.getHealthSnapshot()).ready).toBe(false);
      await first.stop();
      expect((await second.getHealthSnapshot()).ready).toBe(true);
      expect((await fetch("http://localhost/readyz", { unix: socket.path })).status).toBe(200);
      await second.stop();
      expect(await fs.readdir(socket.root)).toEqual([]);
    } finally {
      await first.stop();
      await second.stop();
    }
  });

  it("refuses to replace a non-socket unix path", async () => {
    await using socket = await useTemporarySocket("lilac-tool-server-file-", "tool-server.sock");
    await fs.writeFile(socket.path, "keep");
    await using server = await initToolServer({ tools: [] });

    await expect(server.start(0)).rejects.toThrow("Refusing to remove non-socket");
    expect(await fs.readFile(socket.path, "utf8")).toBe("keep");
  });

  it("finishes transport cleanup without replacing the original shutdown failure", async () => {
    await using socket = await useTemporarySocket("lilac-tool-server-cleanup-", "tool-server.sock");
    const secret = "token=cleanup-secret";
    const destroyFailure = new Error(`destroy failed: ${secret}`);
    const stopFailure = new Error("http stop failed");
    const chunks: string[] = [];
    const server = createToolServer({
      pluginManager: { ...emptyPluginManager, destroy: () => Promise.reject(destroyFailure) },
      logger: createTestLogger(chunks, "tool-server-cleanup-test"),
    });

    const httpStopped = observeHttpStop(server);
    await server.init();
    await server.start(0);
    using _failingStop = failHttpStop(server, stopFailure);

    await expect(server.stop()).rejects.toBe(destroyFailure);
    await httpStopped;
    expect(server.app.server).toBeNull();
    expect(await Bun.file(socket.path).exists()).toBe(false);
    expect(chunks.join("\n")).not.toContain(secret);
  });

  it("surfaces a cleanup Panic after attempting every transport cleanup", async () => {
    await using socket = await useTemporarySocket("lilac-tool-server-panic-", "tool-server.sock");
    const destroyFailure = new Error("destroy failed");
    const cleanupPanic = new Panic({ message: "http stop invariant" });
    const server = createToolServer({
      pluginManager: { ...emptyPluginManager, destroy: () => Promise.reject(destroyFailure) },
    });

    const httpStopped = observeHttpStop(server);
    await server.init();
    await server.start(0);
    using _failingStop = failHttpStop(server, cleanupPanic);

    await expect(server.stop()).rejects.toBe(cleanupPanic);
    await httpStopped;
    expect(server.app.server).toBeNull();
    expect(await Bun.file(socket.path).exists()).toBe(false);
  });

  it("surfaces an ordinary transport cleanup failure after shutdown", async () => {
    const stopFailure = new Error("http stop failed");
    const server = createToolServer({ tools: [] });
    const httpStopped = observeHttpStop(server);
    await server.init();
    await server.start(0);
    using _failingStop = failHttpStop(server, stopFailure);

    await expect(server.stop()).rejects.toBe(stopFailure);
    await httpStopped;
    expect(server.app.server).toBeNull();
  });

  it("rejects an invalid operator-token digest through the host option adapter", () => {
    expect(() => createToolServer({ operatorTokenSha256: "not-a-sha256-digest" })).toThrow(
      "operatorTokenSha256 must be a SHA-256 hex digest",
    );
  });

  it("returns a typed not-found failure for an unknown /call callable", async () => {
    await using server = await initToolServer({ tools: [] });
    const response = await callTool(server, "missing.call");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(
      toolError("not_found", "unknown_callable", "Unknown callable ID 'missing.call'"),
    );
  });

  it("returns a typed denial when /call authentication fails", async () => {
    const tool = serverTool("authentication-test", [toolEntry("auth.call", "Auth")]);
    await using server = await initToolServer({
      tools: [tool],
      authorizeControlRequest: () => null,
    });
    const response = await callTool(server, "auth.call");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(
      toolError(
        "denied",
        "authentication_failed",
        "Level-2 tools require an active server-issued request capability",
      ),
    );
  });

  it("normalizes a side-effect-like successful value without executing the tool twice", async () => {
    let calls = 0;
    const tool = serverTool(
      "successful-output-projection",
      [toolEntry("projection.side-effect")],
      async () => {
        calls += 1;
        return Result.ok({ ok: true, optional: undefined });
      },
    );
    await using server = await initToolServer({ tools: [tool] });
    const response = await callTool(server, "projection.side-effect");
    expect(await response.json()).toEqual({ status: "ok", value: { ok: true } });
    expect(calls).toBe(1);
  });

  it("reports output serialization defects opaquely while preserving mcp.add safety", async () => {
    const secret = "mcp-output-serialization-secret";
    const reported: Error[] = [];
    let calls = 0;
    const tool = serverTool(
      "output-serialization-defect",
      [toolEntry("mcp.add", "MCP add", "Returns an unserializable successful value")],
      async () => {
        calls += 1;
        return Result.ok({
          toJSON() {
            throw new Error(secret);
          },
        });
      },
    );
    const chunks: string[] = [];
    await using server = await initToolServer({
      tools: [tool],
      logger: createTestLogger(chunks, "output-serialization-defect-test"),
      reportFatalToolCallDefect: (defect) => reported.push(defect),
    });
    const response = await callTool(server, "mcp.add");
    const body = await response.json();

    expect(body).toEqual(
      toolError(
        "internal",
        "mcp_add_failed",
        "mcp.add failed without exposing sensitive configuration",
      ),
    );
    expect(calls).toBe(1);
    expect(reported).toHaveLength(0);
    expect(`${JSON.stringify(body)}\n${chunks.join("\n")}\n${reported[0]?.message}`).not.toContain(
      secret,
    );
  });

  it("turns malformed plugin Results into opaque internal contract failures", async () => {
    const secret = "legacy-result-secret";
    const reported: Error[] = [];
    const chunks: string[] = [];
    const call = async (callableId: string) => {
      if (callableId === "legacy.envelope") return { status: "ok", value: { secret } };
      return Result.err({
        kind: "internal",
        code: "",
        message: "Missing failure code",
        retryable: false,
        details: { secret },
      });
    };
    const callableIds = ["legacy.envelope", "legacy.empty-code"];
    const tool = serverTool(
      "legacy-result",
      callableIds.map((callableId) => toolEntry(callableId)),
      call as unknown as ServerTool["call"],
    );
    await using server = await initToolServer({
      tools: [tool],
      logger: createTestLogger(chunks, "malformed-result-test"),
      reportFatalToolCallDefect: (defect) => reported.push(defect),
    });
    for (const callableId of callableIds) {
      const response = await callTool(server, callableId);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(
        toolError("internal", "plugin_call_failed", "Internal tool server failure"),
      );
    }
    expect(reported).toEqual([]);
    const logged = chunks.join("\n");
    for (const callableId of callableIds) expect(logged).toContain(callableId);
    expect(logged).not.toContain(secret);
  });

  it("redacts nested sensitive JSON fields before ordinary tool-input logging", async () => {
    const chunks: string[] = [];
    const secret = "ordinary-tool-secret";
    const tool = serverTool("preview-redaction", [
      toolEntry("preview.redaction", "Preview redaction", "Tests input logging"),
    ]);
    await using server = await initToolServer({
      tools: [tool],
      logger: createTestLogger(chunks, "tool-preview-redaction-test", "debug"),
    });
    const response = await callTool(server, "preview.redaction", {
      nested: { authorization: secret },
      clientSecret: secret,
      Token: secret,
      refresh_token: secret,
      callbackUrl: `http://localhost:1455/auth/callback?code=${secret}&state=${secret}`,
      visible: "retained",
    });
    expect(await response.json()).toEqual({ status: "ok", value: { ok: true } });
    const logged = chunks.join("\n");
    expect(logged).toContain("<redacted>");
    expect(logged).toContain("retained");
    expect(logged).not.toContain(secret);
  });

  it("projects opaque unhandled rejections without serializing TaggedError fields", async () => {
    class SecretUnhandledRejection extends TaggedError("SecretUnhandledRejection")<{
      readonly token: string;
      readonly message: string;
    }> {}
    const secret = "unhandled-rejection-secret";
    await using server = await initToolServer({ tools: [] });
    server.recordUnhandledRejection(
      new SecretUnhandledRejection({ token: secret, message: `token=${secret}` }),
    );
    const snapshot = await server.getHealthSnapshot();
    expect(snapshot.info.unhandledRejection).toMatchObject({
      count: 1,
      lastReason: "External tagged error",
    });
    expect(JSON.stringify(snapshot.info.unhandledRejection)).not.toContain(secret);
  });

  it("uses the same request capability and native profile context for direct and workflow children", async () => {
    const contexts: RequestContext[] = [];
    const authority = new RequestControlAuthority();
    const capabilities = new Map<string, string>();
    for (const requestId of ["sub:direct", "wfr:workflow"] as const) {
      const workflowChild = requestId === "wfr:workflow";
      capabilities.set(
        requestId,
        authority.issue({
          kind: "primary",
          requestId,
          sessionId: workflowChild ? "workflow-child-session" : "origin-session",
          platform: workflowChild ? "unknown" : "discord",
          principal: { platform: "discord", userId: "user-1" },
          authenticatedOrigin: {
            platform: "discord",
            userId: "user-1",
            sessionRef: { platform: "discord", channelId: "origin-session" },
          },
          allowedCallables: null,
          profile: "general",
          canonicalCwd: "/selected/child/cwd",
          safetyMode: "trusted",
          expiresAt: Date.now() + 60_000,
        }),
      );
    }
    const tool = serverTool(
      "native-child-test",
      [toolEntry("workflow.test", "Workflow Test", "ordinary native-profile callable")],
      recordContexts(contexts),
    );
    await using server = await initToolServer({
      tools: [tool],
      requestMessageCache: cachedOrigins((requestId) =>
        requestId === "wfr:workflow"
          ? {
              requestId,
              requestClient: "unknown",
              sessionId: "workflow-child-session",
              source: "internal-delegated",
              authenticatedOrigin: {
                platform: "discord",
                userId: "user-1",
                sessionRef: { platform: "discord", channelId: "origin-session" },
              },
              authenticationMetadataKind: "origin",
              verifiedIngress: false,
            }
          : discordRequestProjection({
              requestId,
              sessionId: "origin-session",
              userId: "user-1",
            }),
      ),
      authorizeControlRequest: (input) => authority.authorize(input),
    });
    for (const requestId of ["sub:direct", "wfr:workflow"] as const) {
      const capability = capabilities.get(requestId);
      if (!capability) throw new Error(`missing test capability for ${requestId}`);
      const workflowChild = requestId === "wfr:workflow";
      const headers = {
        "x-lilac-request-id": requestId,
        "x-lilac-session-id": workflowChild ? "workflow-child-session" : "origin-session",
        "x-lilac-request-client": workflowChild ? "unknown" : "discord",
        "x-lilac-cwd": "/selected/child/cwd",
        "x-lilac-control-capability": capability,
        "x-lilac-current-turn-user-id": "user-2",
      };
      const list = await getPath(server, "/list", headers);
      expect(await list.json()).toMatchObject({ tools: [{ callableId: "workflow.test" }] });
      expect((await getPath(server, "/help/workflow.test", headers)).status).toBe(200);
      const call = await callTool(server, "workflow.test", {}, headers);
      expect(await call.json()).toMatchObject({ status: "ok", value: { ok: true } });
    }
    expect(
      contexts.map(
        ({
          cwd,
          subagentProfile,
          controlPolicy,
          requestInitiator,
          requestInitiatorSessionId,
          currentTurnUserId,
          safetyMode,
        }) => ({
          cwd,
          subagentProfile,
          controlPolicy,
          requestInitiator,
          requestInitiatorSessionId,
          currentTurnUserId,
          safetyMode,
        }),
      ),
    ).toEqual([
      {
        cwd: "/selected/child/cwd",
        subagentProfile: "general",
        controlPolicy: { kind: "primary", allowedCallables: null },
        requestInitiator: { platform: "discord", userId: "user-1" },
        requestInitiatorSessionId: "origin-session",
        currentTurnUserId: "user-2",
        safetyMode: "trusted",
      },
      {
        cwd: "/selected/child/cwd",
        subagentProfile: "general",
        controlPolicy: { kind: "primary", allowedCallables: null },
        requestInitiator: { platform: "discord", userId: "user-1" },
        requestInitiatorSessionId: "origin-session",
        currentTurnUserId: "user-2",
        safetyMode: "trusted",
      },
    ]);
  });

  it.each(["primary", "heartbeat"] as const)(
    "enforces the %s capability-bound profile without trusting the profile header",
    async (kind) => {
      const authority = new RequestControlAuthority();
      const capability = authority.issue({
        ...(kind === "heartbeat"
          ? { kind, allowedCallables: ["profile.allowed", "profile.denied"] }
          : { kind, allowedCallables: null }),
        requestId: "native-profile-capability",
        sessionId: "native-profile-session",
        platform: "discord",
        principal: null,
        authenticatedOrigin: null,
        profile: "full",
        canonicalCwd: "/workspace",
        safetyMode: "trusted",
        expiresAt: Date.now() + 60_000,
      });
      const calls: string[] = [];
      const tool = serverTool(
        "profile-plugin",
        [toolEntry("profile.allowed"), toolEntry("profile.denied")],
        async (callableId) => {
          calls.push(callableId);
          return Result.ok({ callableId });
        },
      );
      const pluginManager = {
        ...emptyPluginManager,
        ensureFresh: okHook,
        getLevel2Tools: () => [tool],
        getLevel2ContributionInfo: () =>
          new Map([[tool, { pluginId: "profile-plugin", source: "builtin" as const }]]),
      };
      const config = parseCoreConfigV3ToUniversal({
        configVersion: 3,
        agent: {
          subagents: {
            permissions: {
              full: {
                level2: {
                  callables: ["profile.allowed"],
                  plugins: ["profile-plugin"],
                },
              },
            },
          },
        },
      });
      let configReads = 0;
      await using server = await initToolServer({
        pluginManager,
        getConfig: async () => {
          configReads++;
          return config;
        },
        requestMessageCache: cachedOrigins((requestId) =>
          discordRequestProjection({ requestId, sessionId: "native-profile-session" }),
        ),
        authorizeControlRequest: (input) => authority.authorize(input),
      });
      const headers = {
        "x-lilac-request-id": "native-profile-capability",
        "x-lilac-session-id": "native-profile-session",
        "x-lilac-request-client": "discord",
        "x-lilac-cwd": "/workspace",
        "x-lilac-control-capability": capability,
      };
      const list = await getPath(server, "/list", headers);
      expect(await list.json()).toMatchObject({
        tools: [{ callableId: "profile.allowed" }],
      });
      expect(configReads).toBe(1);

      const denied = await callTool(
        server,
        "profile.denied",
        {},
        { ...headers, "x-lilac-subagent-profile": "self" },
      );
      expect(await denied.json()).toEqual(
        toolError(
          "denied",
          "profile_denied",
          "Tool 'profile.denied' is not enabled for this subagent profile",
        ),
      );
      expect(calls).toEqual([]);
    },
  );

  it("requires a request-bound control capability on list, help, and call", async () => {
    const contexts: RequestContext[] = [];
    const tool = serverTool(
      "control-test",
      [toolEntry("control.read", "read")],
      recordContexts(contexts),
    );
    await using server = await initToolServer({
      tools: [tool],
      canonicalWorkspaceRoot: "/workspace",
      requestMessageCache: cachedOrigins((requestId) =>
        discordRequestProjection({ requestId, sessionId: "channel-1", userId: "user-1" }),
      ),
      authorizeControlRequest: (input) =>
        input.token === "unguessable-primary-token" &&
        input.requestId === "request-1" &&
        input.sessionId === "channel-1" &&
        input.platform === "discord"
          ? {
              kind: "primary" as const,
              principal: { platform: "discord" as const, userId: "user-1" },
              authenticatedOrigin: {
                platform: "discord" as const,
                userId: "user-1",
                sessionRef: { platform: "discord" as const, channelId: "channel-1" },
              },
              allowedCallables: null,
              profile: "primary" as const,
              canonicalCwd: "/workspace",
              safetyMode: "trusted" as const,
            }
          : null,
    });
    const headers = {
      "x-lilac-request-id": "request-1",
      "x-lilac-session-id": "channel-1",
      "x-lilac-request-client": "discord",
      "x-lilac-cwd": "/attacker-controlled",
      "x-lilac-control-capability": "unguessable-primary-token",
    };
    expect((await getPath(server, "/list")).status).toBe(403);
    expect((await getPath(server, "/list", headers)).status).toBe(200);
    expect((await getPath(server, "/help/control.read", headers)).status).toBe(200);
    expect(await (await callTool(server, "control.read", {}, headers)).json()).toMatchObject({
      status: "ok",
      value: { ok: true },
    });
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.cwd).toBe("/workspace");
    expect(contexts[0] && requestInvocationCwd(contexts[0])).toBe("/attacker-controlled");
    expect(
      (await getPath(server, "/list", { ...headers, "x-lilac-session-id": "other-channel" }))
        .status,
    ).toBe(403);
  });

  it("rejects a control capability whose principal conflicts with the cached origin", async () => {
    await using server = await initToolServer({
      tools: [],
      requestMessageCache: cachedOrigins((requestId) =>
        discordRequestProjection({ requestId, sessionId: "channel-1", userId: "user-1" }),
      ),
      authorizeControlRequest: () => ({
        kind: "primary",
        principal: { platform: "discord", userId: "user-2" },
        authenticatedOrigin: {
          platform: "discord",
          userId: "user-2",
          sessionRef: { platform: "discord", channelId: "channel-1" },
        },
        allowedCallables: null,
        profile: "primary",
        canonicalCwd: "/workspace",
        safetyMode: "trusted",
      }),
    });
    const response = await getPath(server, "/list", {
      "x-lilac-request-id": "request-1",
      "x-lilac-session-id": "channel-1",
      "x-lilac-request-client": "discord",
      "x-lilac-cwd": "/workspace",
      "x-lilac-control-capability": "capability",
    });
    expect(response.status).toBe(403);
  });

  it("rejects primary capabilities after their cached projection is missing or expired", async () => {
    const authority = new RequestControlAuthority();
    const capability = authority.issue({
      kind: "primary",
      requestId: "expired-cache-request",
      sessionId: "channel-1",
      platform: "discord",
      principal: { platform: "discord", userId: "user-1" },
      authenticatedOrigin: {
        platform: "discord",
        userId: "user-1",
        sessionRef: { platform: "discord", channelId: "channel-1" },
      },
      allowedCallables: null,
      profile: "primary",
      canonicalCwd: "/workspace",
      safetyMode: "trusted",
      expiresAt: Date.now() + 60_000,
    });
    await using server = await initToolServer({
      tools: [],
      requestMessageCache: { get: () => undefined, getOrigin: () => undefined },
      authorizeControlRequest: (input) => authority.authorize(input),
    });
    const response = await getPath(server, "/list", {
      "x-lilac-request-id": "expired-cache-request",
      "x-lilac-session-id": "channel-1",
      "x-lilac-request-client": "discord",
      "x-lilac-cwd": "/workspace",
      "x-lilac-control-capability": capability,
    });
    expect(response.status).toBe(403);
  });

  it("keeps standalone non-operator requests restricted", async () => {
    const tool = serverTool("standalone-restricted", [
      toolEntry("workflow.standalone-restricted", "restricted"),
    ]);
    await using server = await initToolServer({ tools: [tool] }, createToolServerImpl);
    const listed = await getPath(server, "/list");
    expect(await listed.json()).toEqual({ tools: [] });
    const called = await callTool(server, "workflow.standalone-restricted");
    expect(await called.json()).toMatchObject(
      toolError(
        "denied",
        "restricted_mode_denied",
        expect.stringContaining("restricted public-session mode"),
      ),
    );
  });

  it("applies verified GitHub and validated Discord safety precedence without inventing principals", async () => {
    const contexts: RequestContext[] = [];
    let discordPolicyCalls = 0;
    const tool = serverTool(
      "safety-precedence",
      [toolEntry("workflow.safety-precedence", "safety")],
      recordContexts(contexts),
    );
    await using server = await initToolServer({
      tools: [tool],
      requestMessageCache: cachedOrigins((requestId) => {
        const github = requestId === "github-request";
        if (github) {
          return {
            requestId,
            requestClient: "github",
            sessionId: "owner/repo#1",
            source: "external",
            platform: "github",
            sessionRef: { platform: "github", channelId: "owner/repo#1" },
            authenticationMetadataKind: "github-trigger",
            verifiedIngress: true,
          };
        }
        return {
          requestId,
          requestClient: "discord",
          sessionId: "channel-1",
          source: "external",
          platform: "discord",
          sessionRef: { platform: "discord", channelId: "channel-1" },
          authenticationMetadataKind: "origin",
          verifiedIngress: true,
        };
      }),
      resolveServerSafetyMode: async () => {
        discordPolicyCalls += 1;
        return "trusted";
      },
    });
    for (const [requestId, sessionId, requestClient] of [
      ["github-request", "owner/repo#1", "github"],
      ["discord-request", "channel-1", "discord"],
    ] as const) {
      const response = await callTool(
        server,
        "workflow.safety-precedence",
        {},
        {
          "x-lilac-request-id": requestId,
          "x-lilac-session-id": sessionId,
          "x-lilac-request-client": requestClient,
        },
      );
      expect(await response.json()).toMatchObject({ status: "ok" });
    }
    expect(discordPolicyCalls).toBe(1);
    expect(contexts.map((context) => context.requestInitiator)).toEqual([undefined, undefined]);
  });

  it("keeps actor-only GitHub principals restricted without verified trigger metadata", async () => {
    const contexts: RequestContext[] = [];
    const tool = serverTool("github-actor-only", [toolEntry("fetch")], recordContexts(contexts));
    await using server = await initToolServer({
      tools: [tool],
      requestMessageCache: cachedOrigins((requestId) => ({
        requestId,
        requestClient: "github",
        sessionId: "owner/repo#1",
        source: "external",
        platform: "github",
        sessionRef: { platform: "github", channelId: "owner/repo#1" },
        authenticatedOrigin: {
          platform: "github",
          userId: "octocat",
          sessionRef: { platform: "github", channelId: "owner/repo#1" },
        },
        authenticationMetadataKind: "actor",
        verifiedIngress: false,
      })),
    });
    const response = await callTool(
      server,
      "fetch",
      {},
      {
        "x-lilac-request-id": "github-actor-only",
        "x-lilac-session-id": "owner/repo#1",
        "x-lilac-request-client": "github",
      },
    );
    expect(await response.json()).toMatchObject({ status: "ok" });
    expect(contexts[0]).toMatchObject({
      safetyMode: "restricted",
      serverOwnedRequest: false,
      requestInitiator: { platform: "github", userId: "octocat" },
      requestInitiatorSessionId: "owner/repo#1",
    });
  });

  it("grants full trusted access only to the hashed operator token", async () => {
    const token = "operator-token-for-focused-test";
    const contexts: RequestContext[] = [];
    const tool = serverTool(
      "operator-test",
      [toolEntry("workflow.operator-test", "operator test")],
      recordContexts(contexts),
    );
    await using server = await initToolServer({
      tools: [tool],
      canonicalWorkspaceRoot: "/canonical-workspace",
      operatorTokenSha256: createHash("sha256").update(token).digest("hex"),
      authorizeControlRequest: () => null,
      resolveServerSafetyMode: async () => "restricted",
    });
    const headers = {
      "x-lilac-operator-token": token,
      "x-lilac-request-id": "operator:request-1",
      "x-lilac-tool-call-id": "operator:request-1",
    };
    expect(
      (await getPath(server, "/list", { "x-lilac-operator-token": "wrong-token" })).status,
    ).toBe(403);
    expect(await (await getPath(server, "/list", headers)).json()).toMatchObject({
      tools: [{ callableId: "workflow.operator-test" }],
    });
    expect((await getPath(server, "/help/workflow.operator-test", headers)).status).toBe(200);
    expect(
      await (await callTool(server, "workflow.operator-test", {}, headers)).json(),
    ).toMatchObject({ status: "ok", value: { ok: true } });
    expect(
      await (
        await callTool(
          server,
          "workflow.operator-test",
          {},
          { ...headers, "x-lilac-cwd": "/operator-selected-project" },
        )
      ).json(),
    ).toMatchObject({ status: "ok", value: { ok: true } });
    expect(contexts).toEqual([
      {
        requestId: "operator:request-1",
        toolCallId: "operator:request-1",
        cwd: "/canonical-workspace",
        safetyMode: "trusted",
        serverOwnedRequest: true,
        operator: true,
      },
      {
        requestId: "operator:request-1",
        toolCallId: "operator:request-1",
        cwd: "/canonical-workspace",
        safetyMode: "trusted",
        serverOwnedRequest: true,
        operator: true,
      },
    ]);
    expect(contexts.map(requestInvocationCwd)).toEqual([undefined, "/operator-selected-project"]);
  });

  it("limits heartbeat authority to its internal callable allowlist", async () => {
    const called: string[] = [];
    const tool = serverTool(
      "heartbeat-capability-test",
      [
        toolEntry("surface.messages.send", "send"),
        toolEntry("workflow.start", "start"),
        toolEntry("read_file", "read"),
      ],
      async (callableId, _input, options) => {
        called.push(callableId);
        expect(options?.context?.cwd).toBe("/canonical-workspace");
        expect(options?.context?.requestInitiator).toBeUndefined();
        return Result.ok({ ok: true });
      },
    );
    await using server = await initToolServer({
      tools: [tool],
      requestMessageCache: {
        get: () => undefined,
        getOrigin: () => undefined,
      },
      authorizeControlRequest: ({ token }) =>
        token === "heartbeat-capability-token"
          ? {
              kind: "heartbeat" as const,
              principal: null,
              authenticatedOrigin: null,
              allowedCallables: ["surface.messages.send"],
              profile: "primary" as const,
              canonicalCwd: "/canonical-workspace",
              safetyMode: "trusted" as const,
            }
          : null,
    });
    const headers = {
      "x-lilac-request-id": "heartbeat:request-1",
      "x-lilac-session-id": "heartbeat:discord:channel-1",
      "x-lilac-request-client": "discord",
      "x-lilac-cwd": "/stale-cache-workspace",
      "x-lilac-safety-mode": "restricted",
      "x-lilac-control-capability": "heartbeat-capability-token",
    };
    const list = await getPath(server, "/list", headers);
    expect(await list.json()).toMatchObject({
      tools: [{ callableId: "surface.messages.send" }],
    });

    const deniedHelp = await getPath(server, "/help/workflow.start", headers);
    expect(deniedHelp.status).toBe(404);

    const deniedCall = await callTool(server, "read_file", { path: "README.md" }, headers);
    expect(await deniedCall.json()).toMatchObject(
      toolError(
        "denied",
        "capability_denied",
        expect.stringContaining("outside the internal request capability"),
      ),
    );

    const deniedAttachment = await callTool(
      server,
      "surface.messages.send",
      { content: "due", paths: ["secret.txt"] },
      headers,
    );
    expect(await deniedAttachment.json()).toMatchObject(
      toolError("denied", "heartbeat_attachments_denied", expect.stringContaining("text-only")),
    );

    const allowedCall = await callTool(
      server,
      "surface.messages.send",
      { content: "due" },
      headers,
    );
    expect(await allowedCall.json()).toMatchObject({ status: "ok", value: { ok: true } });
    expect(called).toEqual(["surface.messages.send"]);
  });

  it("offers the SSH tools to heartbeat runs", async () => {
    await using server = await initToolServer({
      tools: [new SSH()],
      requestMessageCache: {
        get: () => undefined,
        getOrigin: () => undefined,
      },
      authorizeControlRequest: () => ({
        kind: "heartbeat" as const,
        principal: null,
        authenticatedOrigin: null,
        allowedCallables: HEARTBEAT_LEVEL2_CALLABLES,
        profile: "primary" as const,
        canonicalCwd: "/canonical-workspace",
        safetyMode: "trusted" as const,
      }),
    });
    const headers = {
      "x-lilac-request-id": "heartbeat:request-1",
      "x-lilac-session-id": "__heartbeat__",
      "x-lilac-request-client": "unknown",
      "x-lilac-cwd": "/canonical-workspace",
      "x-lilac-control-capability": "heartbeat-capability-token",
    };

    const list = (await (await getPath(server, "/list", headers)).json()) as {
      tools: { callableId: string }[];
    };
    expect(list.tools.map((entry) => entry.callableId).sort()).toEqual(["ssh.hosts", "ssh.probe"]);

    const hosts = await callTool(server, "ssh.hosts", {}, headers);
    expect(await hosts.json()).toMatchObject({ status: "ok" });
  });

  let tmpRoot: string | null = null;

  afterEach(async () => {
    process.memoryUsage = originalMemoryUsage;
    if (!tmpRoot) return;
    await fs.rm(tmpRoot, { recursive: true, force: true });
    tmpRoot = null;
  });

  it("passes x-lilac request context and cached messages to tool.call", async () => {
    const seen: Parameters<ServerTool["call"]>[] = [];
    const tool = serverTool("test", [toolEntry("test.echo")], async (...args) => {
      seen.push(args);
      return Result.ok({ ok: true, echo: args[1] });
    });
    const cachedMessages = [{ role: "user", content: "cached" }];
    await using server = await initToolServer({
      tools: [tool],
      requestMessageCache: {
        get: (requestId) => (requestId === "req:1" ? cachedMessages : undefined),
        getOrigin: (requestId) =>
          requestId === "req:1"
            ? discordRequestProjection({ requestId, sessionId: "chan", userId: "user-1" })
            : undefined,
      },
      resolveServerSafetyMode: async () => "trusted",
    });
    const response = await callTool(
      server,
      "test.echo",
      { hello: "world" },
      {
        "x-lilac-request-id": "req:1",
        "x-lilac-request-delivery-id": "delivery-1",
        "x-lilac-session-id": "chan",
        "x-lilac-request-client": "discord",
        "x-lilac-cwd": "/tmp/work",
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "ok",
      value: { ok: true, echo: { hello: "world" } },
    });
    expect(seen).toHaveLength(1);
    const [callableId, input, options] = seen[0]!;
    expect(callableId).toBe("test.echo");
    expect(input).toEqual({ hello: "world" });
    expect(options?.context).toMatchObject({
      requestId: "req:1",
      requestDeliveryId: "delivery-1",
      sessionId: "chan",
      requestClient: "discord",
      cwd: "/tmp/work",
      serverOwnedRequest: true,
    });
    expect(options?.messages).toEqual(cachedMessages);
  });

  it("includes primary positional metadata in list and help responses", async () => {
    const tool = serverTool("test", [
      {
        callableId: "fetch",
        name: "Fetch",
        description: "Fetch a web page",
        shortInput: ["--url=<string>"],
        input: ["--url=<string>"],
        primaryPositional: {
          field: "url",
          variadic: true,
        },
      },
    ]);

    await using server = await initToolServer({ tools: [tool] });

    const listRes = await getPath(server, "/list");
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({
      tools: [
        {
          callableId: "fetch",
          name: "Fetch",
          description: "Fetch a web page",
          shortInput: ["--url=<string>"],
          primaryPositional: {
            field: "url",
            variadic: true,
          },
          hidden: undefined,
        },
      ],
    });

    const helpRes = await getPath(server, "/help/fetch");
    expect(helpRes.status).toBe(200);
    expect(await helpRes.json()).toEqual({
      callableId: "fetch",
      name: "Fetch",
      description: "Fetch a web page",
      shortInput: ["--url=<string>"],
      input: ["--url=<string>"],
      primaryPositional: {
        field: "url",
        variadic: true,
      },
    });
  });

  it("filters and rejects restricted public-session callables", async () => {
    const calls: string[] = [];
    const tool = serverTool(
      "test",
      [
        toolEntry("attachment.add_files", "Attachment Add Files", "Attachment add files"),
        toolEntry("resource.materialize", "Resource Materialize", "Resource materialize"),
        toolEntry("discovery.search", "Discovery Search", "Discovery search"),
        toolEntry("fetch", "Fetch", "Fetch a web page"),
        toolEntry("generate.image", "Generate Image", "Generate image"),
        toolEntry("generate.video", "Generate Video", "Generate video"),
        toolEntry("onboarding.restart", "Restart"),
        toolEntry("surface.messages.delete", "Delete"),
        toolEntry("surface.messages.edit", "Edit"),
        toolEntry("surface.messages.send", "Send"),
        toolEntry("surface.reactions.remove", "Remove Reaction", "Remove reaction"),
      ].map((entry) => ({ ...entry, input: [] })),
      async (callableId) => {
        calls.push(callableId);
        return Result.ok({ ok: true, callableId });
      },
    );

    await using server = await initToolServer({ tools: [tool] });

    const restrictedHeaders = {
      "x-lilac-safety-mode": "restricted",
      "x-lilac-session-id": "chan",
      "x-lilac-request-id": "req:1",
      "x-lilac-request-client": "discord",
    };

    const listRes = await getPath(server, "/list", restrictedHeaders);
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({
      tools: [
        toolEntry("attachment.add_files", "Attachment Add Files", "Attachment add files"),
        toolEntry("resource.materialize", "Resource Materialize", "Resource materialize"),
        toolEntry("discovery.search", "Discovery Search", "Discovery search"),
        toolEntry("fetch", "Fetch", "Fetch a web page"),
        toolEntry("generate.video", "Generate Video", "Generate video"),
        toolEntry("surface.messages.delete", "Delete"),
        toolEntry("surface.messages.edit", "Edit"),
        toolEntry("surface.messages.send", "Send"),
        toolEntry("surface.reactions.remove", "Remove Reaction", "Remove reaction"),
      ].map((entry) => ({ ...entry, primaryPositional: undefined, hidden: undefined })),
    });

    const blockedRes = await callTool(server, "onboarding.restart", {}, restrictedHeaders);
    expect(blockedRes.status).toBe(200);
    expect(await blockedRes.json()).toEqual(restrictedModeDenial("onboarding.restart"));

    const imageScriptRes = await callTool(
      server,
      "generate.image",
      { code: "console.log('blocked')" },
      restrictedHeaders,
    );
    expect(await imageScriptRes.json()).toMatchObject({
      status: "error",
      error: { kind: "denied", code: "restricted_mode_denied" },
    });

    const crossSessionRes = await callTool(
      server,
      "surface.messages.send",
      { sessionId: "other", text: "hi" },
      restrictedHeaders,
    );
    expect(crossSessionRes.status).toBe(200);
    expect(await crossSessionRes.json()).toEqual(restrictedModeDenial("surface.messages.send"));

    const crossSessionEditRes = await callTool(
      server,
      "surface.messages.edit",
      { sessionId: "other", messageId: "m1", text: "hi" },
      restrictedHeaders,
    );
    expect(crossSessionEditRes.status).toBe(200);
    expect(await crossSessionEditRes.json()).toEqual(restrictedModeDenial("surface.messages.edit"));

    const allowedRes = await callTool(
      server,
      "fetch",
      { url: "https://example.com" },
      restrictedHeaders,
    );
    expect(allowedRes.status).toBe(200);
    expect(await allowedRes.json()).toEqual({
      status: "ok",
      value: { ok: true, callableId: "fetch" },
    });
    const discoveryRes = await callTool(
      server,
      "discovery.search",
      { query: "context" },
      restrictedHeaders,
    );
    expect(discoveryRes.status).toBe(200);
    expect(await discoveryRes.json()).toEqual({
      status: "ok",
      value: { ok: true, callableId: "discovery.search" },
    });

    expect(calls).toEqual(["fetch", "discovery.search"]);
  });

  it("fails closed when server-side safety lookup fails for a privileged workflow call", async () => {
    let called = false;
    const tool = serverTool(
      "workflow-test",
      [{ ...toolEntry("workflow.test", "Workflow Test", "privileged"), input: [] }],
      async () => {
        called = true;
        return Result.ok({ ok: true });
      },
    );
    await using server = await initToolServer({
      tools: [tool],
      requestMessageCache: {
        get: (requestId) =>
          requestId === "request-1" ? [{ role: "user", content: "run workflow" }] : undefined,
        getOrigin: (requestId) =>
          requestId === "request-1"
            ? discordRequestProjection({ requestId, sessionId: "channel-1", userId: "user-1" })
            : undefined,
      },
      getConfig: async () => {
        throw new Error("configuration unavailable");
      },
    });
    const response = await callTool(
      server,
      "workflow.test",
      {},
      {
        "x-lilac-request-id": "request-1",
        "x-lilac-session-id": "channel-1",
        "x-lilac-request-client": "discord",
      },
    );
    expect(await response.json()).toEqual(restrictedModeDenial("workflow.test"));
    expect(called).toBe(false);
  });

  it("supports plugin-backed list/call/reload flows", async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-tool-server-plugin-"));
    const dataDir = path.join(tmpRoot, "data");

    await writePluginServerTool({
      dataDir,
      pluginId: "echo-plugin",
      callableId: "echo.call",
      value: "one",
    });

    const pluginManager = createPluginManager({ dataDir });

    await using server = await initToolServer({ pluginManager });

    const firstList = await getPath(server, "/list");
    expect(firstList.status).toBe(200);
    expect(await firstList.json()).toEqual({
      tools: [{ ...toolEntry("echo.call"), hidden: undefined }],
    });

    const firstCall = await callTool(server, "echo.call");
    expect(await firstCall.json()).toEqual({ status: "ok", value: { value: "one" } });

    // test-wait-justification: advances filesystem mtime so explicit reload observes the rewritten plugin bundle
    await Bun.sleep(5);
    await writePluginServerTool({
      dataDir,
      pluginId: "echo-plugin",
      callableId: "echo.call.v2",
      value: "two",
    });

    const reload = await server.app.handle(
      new Request("http://localhost/reload", {
        method: "POST",
      }),
    );
    expect(await reload.json()).toEqual({ ok: true });

    const secondList = await getPath(server, "/list");
    expect(await secondList.json()).toEqual({
      tools: [{ ...toolEntry("echo.call.v2"), hidden: undefined }],
    });

    const secondCall = await callTool(server, "echo.call.v2");
    expect(await secondCall.json()).toEqual({ status: "ok", value: { value: "two" } });
  });

  it("reads initialization-dependent catalogs and caches them until reload", async () => {
    let listCalls = 0;
    let initialized = false;
    let callableId = "dynamic.call.v1";
    const tool: ServerTool = {
      id: "stateful-list",
      async init() {
        initialized = true;
      },
      async destroy() {},
      async list() {
        if (!initialized) throw new Error("list called before init");
        listCalls += 1;
        return [toolEntry(callableId)];
      },
      async call(callableId) {
        return Result.ok({ callableId });
      },
    };
    const pluginManager = createPluginManager({
      dataDir: "/tmp/tool-server-stateful-list-unused",
      builtinPlugins: [{ meta: { id: "stateful-list" }, create: () => ({ level2: [tool] }) }],
    });
    await using server = await initToolServer({ pluginManager });
    expect(listCalls).toBe(2);
    callableId = "dynamic.call.v2";
    const cached = await getPath(server, "/list");
    expect(await cached.json()).toMatchObject({ tools: [{ callableId: "dynamic.call.v1" }] });
    expect((await getPath(server, "/help/dynamic.call.v2")).status).toBe(404);

    await server.reload();
    const listed = await getPath(server, "/list");
    expect(await listed.json()).toMatchObject({ tools: [{ callableId: "dynamic.call.v2" }] });
    expect((await getPath(server, "/help/dynamic.call.v2")).status).toBe(200);
    const called = await callTool(server, "dynamic.call.v2");
    expect(await called.json()).toEqual({
      status: "ok",
      value: { callableId: "dynamic.call.v2" },
    });
    expect(listCalls).toBe(4);
  });

  it("drains active tool calls before swapping plugin generations", async () => {
    const firstCallStarted = Promise.withResolvers<void>();
    const releaseFirstCall = Promise.withResolvers<void>();
    const callGenerations: number[] = [];
    let generation = 0;
    let firstCallActive = false;
    let destroyedWhileActive = false;
    const pluginManager = createPluginManager({
      dataDir: "/tmp/tool-server-generation-lease-unused",
      builtinPlugins: [
        {
          meta: { id: "generation-lease" },
          create() {
            generation++;
            const current = generation;
            return {
              level2: [
                {
                  ...serverTool(
                    `generation-${current}`,
                    [toolEntry("generation.call")],
                    async () => {
                      callGenerations.push(current);
                      if (current === 1) {
                        firstCallActive = true;
                        firstCallStarted.resolve();
                        await releaseFirstCall.promise;
                        firstCallActive = false;
                      }
                      return Result.ok({ generation: current });
                    },
                  ),
                  async destroy() {
                    if (current === 1 && firstCallActive) destroyedWhileActive = true;
                  },
                },
              ],
            };
          },
        },
      ],
    });
    await using server = await initToolServer({ pluginManager });
    const call = () => callTool(server, "generation.call");

    const firstResponse = call();
    await firstCallStarted.promise;

    const reload = server.reload();
    const secondResponse = call();
    await Promise.resolve();
    expect(callGenerations).toEqual([1]);
    expect(destroyedWhileActive).toBe(false);

    releaseFirstCall.resolve();
    expect(await (await firstResponse).json()).toEqual({ status: "ok", value: { generation: 1 } });
    await reload;
    expect(await (await secondResponse).json()).toEqual({ status: "ok", value: { generation: 2 } });
    expect(callGenerations).toEqual([1, 2]);
    expect(destroyedWhileActive).toBe(false);
  });

  it("reloads onboarding tools after the initiating call releases its generation", async () => {
    const callGenerations: number[] = [];
    const destroyedGenerations: number[] = [];
    let generation = 0;
    let activeGeneration: number | null = null;
    let destroyedWhileActive = false;
    const pluginManager = createPluginManager({
      dataDir: "/tmp/tool-server-onboarding-reload-unused",
      builtinPlugins: [
        {
          meta: { id: "onboarding" },
          create() {
            generation++;
            const current = generation;
            return {
              level2: [
                {
                  ...serverTool("onboarding", [toolEntry("onboarding.reload_tools")], async () => {
                    activeGeneration = current;
                    callGenerations.push(current);
                    await Promise.resolve();
                    activeGeneration = null;
                    return Result.ok({ ok: true });
                  }),
                  async destroy() {
                    destroyedGenerations.push(current);
                    if (activeGeneration === current) destroyedWhileActive = true;
                  },
                },
              ],
            };
          },
        },
      ],
    });
    await using server = await initToolServer({ pluginManager });
    const runGeneration = pluginManager.acquireGeneration();
    const response = await callTool(server, "onboarding.reload_tools");

    expect(await response.json()).toEqual({ status: "ok", value: { ok: true } });
    expect(callGenerations).toEqual([1]);
    expect(generation).toBe(2);
    expect(destroyedWhileActive).toBe(false);
    expect(destroyedGenerations).toEqual([]);
    expect((await runGeneration.release()).status).toBe("ok");
    expect(destroyedGenerations).toEqual([1]);
  });

  it("refreshes routing after a committed reload whose previous-state cleanup fails", async () => {
    const chunks: string[] = [];
    let generation = 0;
    const pluginManager = createPluginManager({
      dataDir: "/tmp/tool-server-committed-cleanup-unused",
      builtinPlugins: [
        {
          meta: { id: "committed-cleanup" },
          create() {
            generation += 1;
            const current = generation;
            const callableId = `committed.call.${current}`;
            return {
              level2: [
                serverTool(`committed-${current}`, [toolEntry(callableId)], async () =>
                  Result.ok({ generation: current }),
                ),
              ],
              async destroy() {
                if (current === 1) throw new Error("previous cleanup failed");
              },
            };
          },
        },
      ],
    });
    await using server = await initToolServer({
      pluginManager,
      logger: createTestLogger(chunks, "committed-cleanup-test"),
    });
    const reload = await server.app.handle(
      new Request("http://localhost/reload", { method: "POST" }),
    );
    expect(await reload.json()).toEqual({ ok: true });
    const called = await callTool(server, "committed.call.2");
    expect(await called.json()).toEqual({ status: "ok", value: { generation: 2 } });
    expect(chunks.join("\n")).toContain("reload committed");
  });

  it("keeps plugin-backed call mapping stable until explicit reload", async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-tool-server-plugin-"));
    const dataDir = path.join(tmpRoot, "data");
    await writePluginServerTool({
      dataDir,
      pluginId: "fresh-plugin",
      callableId: "fresh.call",
      value: "one",
    });
    const pluginManager = createPluginManager({ dataDir });
    await using server = await initToolServer({ pluginManager });

    // test-wait-justification: advances filesystem mtime so explicit reload observes the rewritten plugin bundle
    await Bun.sleep(5);
    await writePluginServerTool({
      dataDir,
      pluginId: "fresh-plugin",
      callableId: "fresh.call.v2",
      value: "two",
    });

    const list = await getPath(server, "/list");
    expect(await list.json()).toEqual({
      tools: [{ ...toolEntry("fresh.call"), hidden: undefined }],
    });
    const staleCall = await callTool(server, "fresh.call");
    expect(await staleCall.json()).toEqual({ status: "ok", value: { value: "one" } });

    const reload = await server.app.handle(
      new Request("http://localhost/reload", { method: "POST" }),
    );
    expect(await reload.json()).toEqual({ ok: true });

    expect((await getPath(server, "/help/fresh.call.v2")).status).toBe(200);
    const freshCall = await callTool(server, "fresh.call.v2");
    expect(await freshCall.json()).toEqual({ status: "ok", value: { value: "two" } });
  });

  it("reports the build it started with and the loaded external plugin count from /versionz", async () => {
    const originalEnv = snapshotBuildEnv();
    process.env.LILAC_BUILD_VERSION = "2026.03.22";
    process.env.LILAC_BUILD_COMMIT = "abc123def456";
    process.env.LILAC_BUILD_DIRTY = "1";
    process.env.LILAC_BUILD_AT = "2026-03-22T00:00:00.000Z";

    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-tool-server-plugin-"));
    const dataDir = path.join(tmpRoot, "data");

    await writePluginServerTool({
      dataDir,
      pluginId: "version-plugin",
      callableId: "version.call",
      value: "one",
    });

    const pluginManager = createPluginManager({ dataDir });

    const server = createToolServer({ pluginManager });

    try {
      await server.init();

      const response = await getPath(server, "/versionz");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true,
        version: "2026.03.22",
        commit: "abc123def456",
        dirty: true,
        builtAt: "2026-03-22T00:00:00.000Z",
        plugins: {
          loadedExternal: 1,
        },
      });

      process.env.LILAC_BUILD_COMMIT = "fed654cba321";
      expect(await (await getPath(server, "/versionz")).json()).toMatchObject({
        commit: "abc123def456",
      });
    } finally {
      restoreBuildEnv(originalEnv);
      await server.stop();
    }
  });

  it("keeps reload and health details behind the operator token", async () => {
    let destroyed = 0;
    const tool = serverTool("reloadable", [toolEntry("reloadable.call")], async () =>
      Result.ok({}),
    );
    const destroy = tool.destroy.bind(tool);
    tool.destroy = async () => {
      destroyed += 1;
      await destroy();
    };
    await using server = await initToolServer(
      {
        tools: [tool],
        canonicalWorkspaceRoot: "/workspace",
        operatorTokenSha256: createHash("sha256").update(TEST_OPERATOR_TOKEN).digest("hex"),
      },
      createToolServerImpl,
    );
    const send = (path: string, method: string, token?: string) =>
      server.app.handle(
        new Request(`http://localhost${path}`, {
          method,
          headers: token ? { "x-lilac-operator-token": token } : {},
        }),
      );

    for (const token of [undefined, "wrong"]) {
      expect((await send("/reload", "POST", token)).status).toBe(403);
      for (const path of ["/health", "/healthz", "/readyz"])
        expect(Object.keys(await (await send(path, "GET", token)).json()).sort()).toEqual([
          "live",
          "ok",
          "ready",
        ]);
    }
    expect(destroyed).toBe(0);

    expect((await send("/reload", "POST", TEST_OPERATOR_TOKEN)).status).toBe(200);
    expect(destroyed).toBe(1);
    expect(await (await send("/healthz", "GET", TEST_OPERATOR_TOKEN)).json()).toHaveProperty(
      "info",
    );
  });

  it("listens on loopback only", async () => {
    await using server = await initToolServer({ tools: [] });
    await server.start(0);
    expect(server.app.server?.hostname).toBe("127.0.0.1");
  });

  it("does not decode form bodies for tool calls", async () => {
    await using server = await initToolServer({ tools: [] });
    const form = new FormData();
    form.set("callableId", "echo.call");
    const formData = spyOn(Request.prototype, "formData");
    const response = await server.app.handle(
      new Request("http://localhost/call", { method: "POST", body: form }),
    );
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(formData).not.toHaveBeenCalled();
    formData.mockRestore();
  });

  it("reports live and ready health separately", async () => {
    await using server = await initToolServer({
      tools: [],
      healthProvider: () => ({
        checks: [
          {
            name: "runtime.ready",
            ok: false,
            impact: "ready",
            reason: "warming up",
          },
        ],
        info: {
          runtime: {
            state: "warming",
          },
        },
      }),
      healthConfig: {
        eventLoopLagFailMs: 60_000,
        maxMainIsolateBytes: Number.MAX_SAFE_INTEGER,
      },
    });
    await server.start(0);
    // test-wait-justification: allows the server health sampler to establish a baseline before rejection injection
    await Bun.sleep(5);
    server.recordUnhandledRejection(new Error("timer exploded"));

    const healthRes = await getPath(server, "/healthz");
    const healthBody = (await healthRes.json()) as {
      live: boolean;
      ready: boolean;
      info: {
        external?: Record<string, unknown>;
        unhandledRejection?: {
          count: number;
          lastReason: string;
        };
      };
    };
    expect(healthBody.live).toBe(true);
    expect(healthBody.ready).toBe(false);
    expect(healthBody.info.external).toEqual({
      runtime: {
        state: "warming",
      },
    });
    expect(healthBody.info.unhandledRejection).toMatchObject({
      count: 1,
      lastReason: "timer exploded",
    });

    class SecretUnhandledRejection extends TaggedError("SecretUnhandledRejection")<{
      readonly token: string;
      readonly message: string;
    }> {}
    const secret = "unhandled-rejection-secret";
    server.recordUnhandledRejection(
      new SecretUnhandledRejection({ token: secret, message: `token=${secret}` }),
    );
    const snapshot = await server.getHealthSnapshot();
    expect(snapshot.info.unhandledRejection).toMatchObject({
      count: 2,
      lastReason: "External tagged error",
    });
    expect(JSON.stringify(snapshot)).not.toContain(secret);

    const readyRes = await getPath(server, "/readyz");
    const readyBody = (await readyRes.json()) as {
      ready: boolean;
    };
    expect(readyBody.ready).toBe(false);
  });

  it("reports process memory values in /healthz when main-isolate usage is within limit", async () => {
    setMockMemoryUsage({
      rss: 300 * 1024 * 1024,
      heapUsed: 90 * 1024 * 1024,
      heapTotal: 70 * 1024 * 1024,
      external: 0,
      arrayBuffers: 0,
    });

    await using server = await initToolServer({
      tools: [],
      healthConfig: {
        eventLoopLagFailMs: 60_000,
        maxMainIsolateBytes: Number.MAX_SAFE_INTEGER,
      },
    });
    await server.start(0);

    const healthRes = await getPath(server, "/healthz");
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as {
      checks: Array<{ name: string; ok: boolean; details?: Record<string, unknown> }>;
    };
    const memoryCheck = healthBody.checks.find((check) => check.name === "process.memory");
    expect(memoryCheck?.ok).toBe(true);
    expect(memoryCheck?.details).toMatchObject({
      rss: 300 * 1024 * 1024,
      heapUsed: 90 * 1024 * 1024,
      heapTotal: 70 * 1024 * 1024,
    });
  });

  it("fails health when main-isolate memory exceeds the limit", async () => {
    setMockMemoryUsage({
      rss: 300 * 1024 * 1024,
      heapUsed: 260 * 1024 * 1024,
      heapTotal: 280 * 1024 * 1024,
      external: 0,
      arrayBuffers: 0,
    });

    await using server = await initToolServer({
      tools: [],
      healthConfig: {
        eventLoopLagFailMs: 60_000,
        maxMainIsolateBytes: 256 * 1024 * 1024,
      },
    });
    await server.start(0);

    const healthRes = await getPath(server, "/healthz");
    expect(healthRes.status).toBe(503);
    const healthBody = (await healthRes.json()) as {
      checks: Array<{ name: string; ok: boolean; reason?: string }>;
    };
    expect(healthBody.checks.find((check) => check.name === "process.memory")).toMatchObject({
      ok: false,
      reason: `main isolate memory ${260 * 1024 * 1024} exceeded limit ${256 * 1024 * 1024}`,
    });
  });

  it("times out tool calls and marks wedged calls not ready without failing liveness", async () => {
    const started = Promise.withResolvers<void>();
    const tool = serverTool(
      "hang",
      [{ ...toolEntry("hang.forever", "Hang Forever", "never resolves"), input: [] }],
      async () => {
        started.resolve();
        return await new Promise(() => {});
      },
    );

    using _timers = useFakeTimers();
    await using server = await initToolServer({
      tools: [tool],
      toolCallTimeouts: {
        defaultTimeoutMs: 20,
      },
      healthConfig: {
        eventLoopLagFailMs: 60_000,
        maxMainIsolateBytes: Number.MAX_SAFE_INTEGER,
        toolCallOverdueGraceMs: 10,
      },
    });
    await server.start(0);

    const callResponse = callTool(server, "hang.forever");
    await started.promise;
    jest.advanceTimersByTime(20);

    const callRes = await callResponse;
    expect(callRes.status).toBe(200);
    expect(await callRes.json()).toEqual(toolError("timeout", "tool_timeout", timeoutMessage(20)));

    jest.advanceTimersByTime(11);

    const healthRes = await getPath(server, "/healthz");
    expect(healthRes.status).toBe(200);
    const readyRes = await getPath(server, "/readyz");
    expect(readyRes.status).toBe(503);
    const readyBody = (await readyRes.json()) as {
      checks: Array<{ name: string; ok: boolean; impact?: string }>;
    };
    expect(readyBody.checks.find((check) => check.name === "tool-calls.overdue")).toMatchObject({
      ok: false,
      impact: "ready",
    });
  });

  it("contains a browser TypeError and accepts the next tool call", async () => {
    const reported: Error[] = [];
    let calls = 0;
    const tool = serverTool("browser-failure", [toolEntry("browser.call", "Browser")], async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("Attempted to assign to readonly property.");
      return Result.ok({ recovered: true });
    });
    await using server = await initToolServer({
      tools: [tool],
      reportFatalToolCallDefect: (defect) => reported.push(defect),
    });
    const call = () => callTool(server, "browser.call");
    expect(await (await call()).json()).toMatchObject({
      status: "error",
      error: { kind: "internal", code: "plugin_call_failed" },
    });
    expect(await (await call()).json()).toEqual({ status: "ok", value: { recovered: true } });
    expect(reported).toEqual([]);
  });

  it("contains an immediate Level 2 Panic as a tool error", async () => {
    const panic = new Panic({ message: "immediate tool invariant" });
    const reported: unknown[] = [];
    const chunks: string[] = [];
    const tool = serverTool(
      "immediate-panic",
      [toolEntry("immediate-panic.call", "Immediate Panic", "rejects immediately with Panic")],
      async () => {
        throw panic;
      },
    );
    await using server = await initToolServer({
      tools: [tool],
      logger: createTestLogger(chunks, "immediate-panic-test"),
      reportFatalToolCallDefect: (defect) => reported.push(defect),
    });
    const response = await callTool(server, "immediate-panic.call");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(
      toolError("internal", "plugin_call_failed", "Internal tool server failure"),
    );
    expect(reported).toEqual([]);
    expect(chunks.join("\n")).toContain("tool call defect contained");

    const throwingLogger = createLogger({ module: "throwing-logger-test" });
    let defectReports = 0;
    Object.defineProperty(throwingLogger, "error", {
      value(message: string) {
        if (message !== "tool call defect contained") return;
        defectReports += 1;
        throw new Error("logger defect");
      },
    });
    await using unloggable = await initToolServer({ tools: [tool], logger: throwingLogger });
    const unlogged = await callTool(unloggable, "immediate-panic.call");
    expect(unlogged.status).toBe(200);
    expect(await unlogged.json()).toEqual(
      toolError("internal", "plugin_call_failed", "Internal tool server failure"),
    );
    expect(defectReports).toBe(1);
  });

  it("contains a late Panic without changing the timeout response", async () => {
    const started = Promise.withResolvers<void>();
    const contained = Promise.withResolvers<void>();
    const reported: Error[] = [];
    const logger = createLogger({ module: "late-panic-test" });
    Object.defineProperty(logger, "error", {
      value(message: string) {
        if (message === "tool call defect contained") contained.resolve();
      },
    });
    const tool = serverTool(
      "late-panic",
      [toolEntry("late-panic.call")],
      (_callableId, _input, options) =>
        new Promise((_resolve, reject) => {
          const panic = new Panic({ message: "late tool invariant" });
          options?.signal?.addEventListener("abort", () => reject(panic), { once: true });
          started.resolve();
        }),
    );
    using _timers = useFakeTimers();
    await using server = await initToolServer({
      tools: [tool],
      logger,
      toolCallTimeouts: { defaultTimeoutMs: 10 },
      reportFatalToolCallDefect: (defect) => reported.push(defect),
    });
    const response = callTool(server, "late-panic.call");
    await started.promise;
    jest.advanceTimersByTime(10);
    expect(await (await response).json()).toEqual(
      toolError("timeout", "tool_timeout", timeoutMessage(10)),
    );
    await contained.promise;
    expect(reported).toEqual([]);
  });

  it("contains a late non-Panic rejection without reporting it as fatal", async () => {
    const started = Promise.withResolvers<void>();
    const contained = Promise.withResolvers<void>();
    const reported: Error[] = [];
    const logger = createLogger({ module: "late-error-test" });
    Object.defineProperty(logger, "error", {
      value(message: string) {
        if (message === "tool plugin operation failed") throw new Error("late logging defect");
        if (message === "tool call defect contained") contained.resolve();
      },
    });
    const tool = serverTool(
      "late-error",
      [toolEntry("late-error.call")],
      (_callableId, _input, options) =>
        new Promise((_resolve, reject) => {
          const failure = new Error("expected plugin cancellation failure");
          options?.signal?.addEventListener("abort", () => reject(failure), { once: true });
          started.resolve();
        }),
    );
    using _timers = useFakeTimers();
    await using server = await initToolServer({
      tools: [tool],
      logger,
      toolCallTimeouts: { defaultTimeoutMs: 10 },
      reportFatalToolCallDefect: (defect) => reported.push(defect),
    });
    const response = callTool(server, "late-error.call");
    await started.promise;
    jest.advanceTimersByTime(10);
    expect(await (await response).json()).toEqual(
      toolError("timeout", "tool_timeout", timeoutMessage(10)),
    );
    await contained.promise;
    expect(reported).toEqual([]);
  });

  it("lets reloads and later calls proceed while a timed-out call never settles", async () => {
    const started = Promise.withResolvers<void>();
    const tool = serverTool(
      "wedge",
      [toolEntry("wedge.hang", "Hang", "never settles"), toolEntry("wedge.ok", "Ok", "settles")],
      async (callableId) => {
        if (callableId === "wedge.ok") return Result.ok({ ok: true });
        started.resolve();
        return await new Promise(() => {});
      },
    );
    using _timers = useFakeTimers();
    await using server = await initToolServer({
      tools: [tool],
      toolCallTimeouts: { defaultTimeoutMs: 10 },
    });
    const call = (callableId: string) => callTool(server, callableId);
    const hung = call("wedge.hang");
    await started.promise;
    jest.advanceTimersByTime(10);
    expect(await (await hung).json()).toMatchObject({
      status: "error",
      error: { kind: "timeout", code: "tool_timeout" },
    });

    await server.reload();
    expect(await (await call("wedge.ok")).json()).toEqual({ status: "ok", value: { ok: true } });
  });

  it("lets ssh.probe pass the default deadline without holding back a reload", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const tool = serverTool(
      "ssh",
      [toolEntry("ssh.probe", "Probe"), toolEntry("ssh.hosts", "Hosts")],
      async (callableId) => {
        if (callableId === "ssh.hosts") return Result.ok({ hosts: [] });
        started.resolve();
        await release.promise;
        return Result.ok({ ok: true });
      },
    );
    let heldGenerations = 0;
    let hasReloaded = false;
    const pluginManager = {
      ...emptyPluginManager,
      reload: () => {
        hasReloaded = true;
        return okHook();
      },
      getLevel2Tools: () => [tool],
      acquireGeneration: () => {
        heldGenerations += 1;
        return {
          release: async () => {
            heldGenerations -= 1;
            return Result.ok();
          },
        };
      },
    };
    using _timers = useFakeTimers();
    await using server = await initToolServer({ pluginManager });
    const run = callTool(server, "ssh.probe");
    await started.promise;

    const reload = server.reload();
    jest.advanceTimersByTime(5 * 60 * 1000 - 1);
    // Lets a reload that is released too early start.
    await new Promise((resolve) => setImmediate(resolve));
    expect(hasReloaded).toBe(false);
    jest.advanceTimersByTime(1);
    await reload;
    expect(await (await callTool(server, "ssh.hosts")).json()).toEqual({
      status: "ok",
      value: { hosts: [] },
    });
    expect(heldGenerations).toBe(1);

    jest.advanceTimersByTime(60 * 60 * 1000);
    release.resolve();
    expect(await (await run).json()).toEqual({ status: "ok", value: { ok: true } });
  });

  it("logs caller-caused tool failures as warnings and tool faults as errors", async () => {
    const logged: Array<{ level: string; message: string; fields: Record<string, unknown> }> = [];
    const logger = createLogger({ module: "tool-failure-level-test" });
    for (const level of ["warn", "error"] as const) {
      Object.defineProperty(logger, level, {
        value(message: string, fields: Record<string, unknown>) {
          logged.push({ level, message, fields });
        },
      });
    }
    const failureFor = (callableId: string) => {
      const kind = callableId === "failing.usage" ? "usage" : "internal";
      return serverToolFailure({
        kind,
        code: `${kind}_failure`,
        message: kind,
        retryable: true,
        details: { region: "west", attempts: [1, 2] },
      });
    };
    const tool = serverTool(
      "failing",
      [toolEntry("failing.usage", "Usage"), toolEntry("failing.internal", "Internal")],
      async (callableId) => {
        return Result.err(failureFor(callableId));
      },
    );
    await using server = await initToolServer({ tools: [tool], logger });
    for (const callableId of ["failing.usage", "failing.internal"]) {
      const response = await callTool(server, callableId);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "error", error: failureFor(callableId) });
    }
    expect(
      logged
        .filter((entry) => entry.message === "tool.call.result")
        .map((entry) => [
          entry.level,
          entry.fields["errorKind"],
          entry.fields["builtinCallableId"],
        ]),
    ).toEqual([
      ["warn", "usage", "failing.usage"],
      ["error", "internal", "failing.internal"],
    ]);
  });

  it("refreshes routing when a committed reload then panics during cleanup", async () => {
    const toolFor = (id: string) =>
      serverTool(id, [toolEntry(`${id}.call`, id)], async () => Result.ok({ tool: id }));
    const first = toolFor("first");
    const second = toolFor("second");
    let current = first;
    const panic = new Panic({ message: "previous generation cleanup invariant" });
    const pluginManager = {
      ...emptyPluginManager,
      ensureFresh: okHook,
      async reload(): Promise<Result<void, never>> {
        current = second;
        throw panic;
      },
      getLevel2Tools: () => [current],
    };
    await using server = await initToolServer({ pluginManager });
    await expect(server.reload()).rejects.toBe(panic);
    const response = await callTool(server, "second.call");
    expect(await response.json()).toEqual({ status: "ok", value: { tool: "second" } });
  });

  it("keeps routing when a reload fails before installing a new generation", async () => {
    let lists = 0;
    const tool: ServerTool = {
      id: "stable",
      async init() {},
      async destroy() {},
      async list() {
        lists += 1;
        if (lists > 1) throw new Error("transient list failure");
        return [toolEntry("stable.call", "Stable")];
      },
      async call() {
        return Result.ok({ stable: true });
      },
    };
    const failure = new Error("reload failed before commit");
    const pluginManager = {
      ...emptyPluginManager,
      ensureFresh: okHook,
      async reload(): Promise<Result<void, never>> {
        throw failure;
      },
      getLevel2Tools: () => [tool],
    };
    await using server = await initToolServer({ pluginManager });
    await expect(server.reload()).rejects.toBe(failure);
    const response = await callTool(server, "stable.call");
    expect(await response.json()).toEqual({ status: "ok", value: { stable: true } });
  });

  it("does not report an ordinary Level 2 completion after timeout", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    const reported: Error[] = [];
    const tool = serverTool("late-success", [toolEntry("late-success.call")], async () => {
      started.resolve();
      await release.promise;
      settled.resolve();
      return Result.ok({ late: true });
    });
    using _timers = useFakeTimers();
    await using server = await initToolServer({
      tools: [tool],
      toolCallTimeouts: { defaultTimeoutMs: 10 },
      reportFatalToolCallDefect: (defect) => reported.push(defect),
    });
    try {
      const response = callTool(server, "late-success.call");
      await started.promise;
      jest.advanceTimersByTime(10);
      expect(await (await response).json()).toEqual(
        toolError("timeout", "tool_timeout", timeoutMessage(10)),
      );
      release.resolve();
      await settled.promise;
      await Promise.resolve();
      expect(reported).toEqual([]);
    } finally {
      release.resolve();
    }
  });

  it("does not leak active tool calls when tool.call throws synchronously", async () => {
    const reported: Error[] = [];
    const tool = serverTool(
      "sync-throw",
      [
        {
          ...toolEntry("sync-throw.fail", "Sync Throw", "throws before returning a promise"),
          input: [],
        },
      ],
      () => {
        throw new Error("sync boom");
      },
    );

    using _timers = useFakeTimers();
    await using server = await initToolServer({
      tools: [tool],
      toolCallTimeouts: {
        defaultTimeoutMs: 20,
      },
      healthConfig: {
        eventLoopLagFailMs: 60_000,
        maxMainIsolateBytes: Number.MAX_SAFE_INTEGER,
        toolCallOverdueGraceMs: 10,
      },
      reportFatalToolCallDefect: (defect) => reported.push(defect),
    });
    await server.start(0);

    const callRes = await callTool(server, "sync-throw.fail");
    expect(await callRes.json()).toEqual(
      toolError("internal", "plugin_call_failed", "Internal tool server failure"),
    );
    expect(reported).toHaveLength(0);

    jest.advanceTimersByTime(31);

    const healthRes = await getPath(server, "/healthz");
    const healthBody = (await healthRes.json()) as {
      checks: Array<{ name: string; ok: boolean }>;
      info: {
        toolServer: {
          activeCalls: unknown[];
        };
      };
    };
    expect(healthBody.checks.find((check) => check.name === "tool-calls.overdue")?.ok).toBe(true);
    expect(healthBody.info.toolServer.activeCalls).toEqual([]);
  });

  it("wraps external TaggedErrors without returning or logging their causes or secrets", async () => {
    class ExternalPluginSecretError extends TaggedError("ExternalPluginSecretError")<{
      readonly token: string;
      readonly message: string;
    }> {}
    const chunks: string[] = [];
    const reported: Error[] = [];
    const secret = "plugin-tagged-secret-value";
    const tool = serverTool(
      "tagged-secret",
      [toolEntry("tagged-secret.fail", "Tagged Secret", "throws an external TaggedError")],
      async () => {
        throw new ExternalPluginSecretError({ token: secret, message: `token=${secret}` });
      },
    );
    await using server = await initToolServer({
      tools: [tool],
      logger: createTestLogger(chunks, "tagged-plugin-error-test"),
      reportFatalToolCallDefect: (defect) => reported.push(defect),
    });
    const response = await callTool(server, "tagged-secret.fail");
    const body = await response.json();
    expect(body).toEqual(
      toolError("internal", "plugin_call_failed", "Internal tool server failure"),
    );
    expect(reported).toHaveLength(0);
    expect(`${JSON.stringify(body)}\n${chunks.join("\n")}`).not.toContain(secret);
  });

  it("returns guided validation errors for invalid tool input", async () => {
    const tool = serverTool(
      "validate",
      [
        {
          callableId: "validate.input",
          name: "Validate Input",
          description: "validates request input",
          shortInput: ["--paths=<string | string[]>"],
          input: ["--paths=<string | string[]> | Local file paths"],
        },
      ],
      async (_callableId, input) =>
        decodeToolInput({
          callableId: "validate.input",
          input,
          schema: z.object({
            paths: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
          }),
        }).mapError((error) =>
          serverToolFailure({
            kind: "usage",
            code: "invalid_input",
            message: error.message,
            retryable: false,
          }),
        ),
    );

    await using server = await initToolServer({ tools: [tool] });
    await server.start(0);

    const callRes = await callTool(server, "validate.input", {
      files: ["/tmp/generated-image.png"],
    });

    expect(await callRes.json()).toEqual(
      toolError(
        "usage",
        "invalid_input",
        [
          "validate.input has invalid input.",
          "Missing or invalid fields: paths",
          "Provided keys: files",
          "Run 'tools --help validate.input' for details.",
        ].join("\n"),
      ),
    );
  });

  it("preserves typed semantic tool failures over HTTP 200", async () => {
    const failure = serverToolFailure({
      kind: "unavailable",
      code: "backend_offline",
      message: "Backend is offline",
      retryable: true,
      details: { region: "west", attempts: [1, 2] },
    });
    const tool = serverTool("semantic-failure", [toolEntry("semantic.fail")], async () =>
      Result.err(failure),
    );
    await using server = await initToolServer({ tools: [tool] });

    const response = await callTool(server, "semantic.fail");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "error", error: failure });
  });

  it("never logs mcp.add input or retained validation secrets", async () => {
    const chunks: string[] = [];
    const reported: Error[] = [];
    const tool = serverTool(
      "mcp-log-redaction",
      [{ ...toolEntry("mcp.add", "MCP Add", "validates sensitive MCP input"), input: [] }],
      async (callableId, input) => {
        if (input && typeof input === "object" && Reflect.get(input, "transport") === "defect") {
          throw new Error(`MCP defect: ${JSON.stringify(input)}`);
        }
        if (input && typeof input === "object" && Reflect.get(input, "transport") === "stdio") {
          return Result.err(
            serverToolFailure({
              kind: "unavailable",
              code: "mcp_unavailable",
              message: `MCP runtime failed: ${JSON.stringify(input)}`,
              retryable: true,
              details: { retained: "env-secret-value" },
            }),
          );
        }
        return decodeToolInput({
          callableId,
          input,
          schema: z.strictObject({
            serverId: z.string(),
            transport: z.literal("http"),
            url: z.url(),
          }),
        }).mapError((error) =>
          serverToolFailure({
            kind: "usage",
            code: "invalid_input",
            message: error.message,
            retryable: false,
          }),
        );
      },
    );
    await using server = await initToolServer({
      tools: [tool],
      logger: createTestLogger(chunks, "mcp-log-redaction-test", "debug"),
      reportFatalToolCallDefect: (defect) => reported.push(defect),
    });
    const secrets = {
      clientSecret: "client-secret-value",
      authorization: "Bearer header-secret-value",
      envToken: "env-secret-value",
      commandToken: "command-token-value",
      argumentToken: "argument-token-value",
      code: "query-code-value",
      state: "query-state-value",
    };

    const response = await callTool(server, "mcp.add", {
      transport: "http",
      url: `https://mcp.example/callback?code=${secrets.code}&state=${secrets.state}`,
      auth: {
        client: { clientSecret: secrets.clientSecret },
      },
      headers: { authorization: secrets.authorization },
      env: { MCP_TOKEN: secrets.envToken },
    });
    const validationResult = await response.json();
    expect(validationResult).toEqual(
      toolError("usage", "invalid_input", "mcp.add input validation failed"),
    );

    const runtimeResponse = await callTool(server, "mcp.add", {
      transport: "stdio",
      command: `bun --token=${secrets.commandToken}`,
      args: [`--api-key=${secrets.argumentToken}`],
      url: `https://mcp.example/callback?code=${secrets.code}&state=${secrets.state}`,
      auth: {
        client: { clientSecret: secrets.clientSecret },
      },
      headers: { authorization: secrets.authorization },
      env: { MCP_TOKEN: secrets.envToken },
    });
    const runtimeResult = await runtimeResponse.json();
    expect(runtimeResult).toEqual(
      toolError(
        "unavailable",
        "mcp_add_failed",
        "mcp.add failed without exposing sensitive configuration",
        true,
      ),
    );

    const defectResponse = await callTool(server, "mcp.add", {
      transport: "defect",
      command: `bun --token=${secrets.commandToken}`,
      env: { MCP_TOKEN: secrets.envToken },
    });
    const defectResult = await defectResponse.json();
    expect(defectResult).toEqual(
      toolError(
        "internal",
        "mcp_add_failed",
        "mcp.add failed without exposing sensitive configuration",
      ),
    );

    const logged = chunks.join("");
    expect(logged).toContain("<redacted mcp.add input>");
    expect(logged).toContain("mcp_add_failed");
    expect(logged).not.toContain("MCP runtime failed");
    expect(logged).not.toContain("mcp.add has invalid input");
    expect(logged).not.toContain("?code=");
    expect(reported).toHaveLength(0);
    const observableOutput = `${logged}\n${reported[0]?.message}\n${JSON.stringify({ validationResult, runtimeResult, defectResult })}`;
    for (const secret of Object.values(secrets)) expect(observableOutput).not.toContain(secret);
  });

  it("returns an opaque internal failure for runtime Zod defects", async () => {
    const reported: Error[] = [];
    const tool = serverTool("validate-runtime", [toolEntry("validate.runtime")], async () =>
      Result.ok(z.object({ tag: z.string() }).parse({})),
    );
    await using server = await initToolServer({
      tools: [tool],
      reportFatalToolCallDefect: (defect) => reported.push(defect),
    });
    await server.start(0);
    const response = await callTool(server, "validate.runtime");
    expect(await response.json()).toEqual(
      toolError("internal", "plugin_call_failed", "Internal tool server failure"),
    );
    expect(reported).toEqual([]);
  });

  it("keeps plugin startup failure fatal without leaking TaggedError", async () => {
    const failure = new ToolPluginHookError({
      pluginId: "startup",
      source: "builtin",
      hook: "plugin.create",
      cause: new Error("startup boom"),
      message: "startup boom",
    });
    const pluginManager = {
      ...emptyPluginManager,
      init: async () => Result.err(failure),
      ensureFresh: okHook,
      getStatuses: () => [],
    };
    const server = createToolServer({ pluginManager });

    try {
      await server.init();
      throw new Error("expected startup failure");
    } catch (cause) {
      expect(cause).toBeInstanceOf(Error);
      expect(cause).not.toBe(failure);
      expect(cause instanceof Error ? cause.message : "").toContain("startup boom");
    }
  });

  it("omits tools whose list hook fails while retaining healthy tools", async () => {
    const healthy = serverTool("healthy", [toolEntry("healthy.call", "Healthy")], async () =>
      Result.ok(null),
    );
    const broken: ServerTool = {
      id: "broken",
      async init() {},
      async destroy() {},
      async list() {
        throw new Error("list boom");
      },
      async call() {
        return Result.ok(null);
      },
    };
    await using server = await initToolServer({ tools: [healthy, broken] });
    const response = await getPath(server, "/list");
    expect(await response.json()).toEqual({
      tools: [{ ...toolEntry("healthy.call", "Healthy"), hidden: undefined }],
    });
  });

  it("continues shutdown after aggregated plugin cleanup failure", async () => {
    const message = "cleanup boom";
    const hookFailure = new ToolPluginHookError({
      pluginId: "cleanup",
      source: "builtin",
      hook: "instance.destroy",
      cause: new Error(message),
      message,
    });
    const cleanupFailure = new ToolPluginCleanupError({ failures: [hookFailure], message });
    const server = createToolServer({
      pluginManager: { ...emptyPluginManager, destroy: async () => Result.err(cleanupFailure) },
    });
    await server.init();
    await expect(server.stop()).resolves.toBeUndefined();
  });

  it("stops the host and surfaces plugin cleanup Panic identity", async () => {
    const panic = new Panic({ message: "plugin cleanup invariant" });
    const pluginManager = {
      ...emptyPluginManager,
      destroy: async () => {
        throw panic;
      },
      ensureFresh: okHook,
      getStatuses: () => [],
    };
    const server = createToolServer({ pluginManager });
    const httpStopped = observeHttpStop(server);
    await server.init();
    await server.start(0);

    await expect(server.stop()).rejects.toBe(panic);
    await httpStopped;
    expect(server.app.server).toBeNull();
  });

  it("invokes the unhealthy watchdog after repeated live failures", async () => {
    const unhealthySnapshots: ToolServerHealthSnapshot[] = [];
    await using server = await initToolServer({
      tools: [],
      healthProvider: () => ({
        checks: [
          {
            name: "runtime.redis",
            ok: false,
            impact: "live",
            reason: "redis ping failed",
          },
        ],
      }),
      onUnhealthy: async (snapshot) => {
        unhealthySnapshots.push(snapshot);
      },
      healthConfig: {
        watchdogIntervalMs: 10,
        watchdogFailureThreshold: 2,
      },
    });
    await server.start(0);

    // test-wait-justification: allows two real watchdog intervals to trigger the configured unhealthy callback
    await Bun.sleep(40);

    expect(unhealthySnapshots).toHaveLength(1);
    expect(
      unhealthySnapshots[0]?.checks.find(
        (check: ToolServerHealthSnapshot["checks"][number]) => check.name === "runtime.redis",
      )?.ok,
    ).toBe(false);
  });
});

it("restricted native calls accept bare and canonical current-thread IDs only", async () => {
  const tool = serverTool("surface", [
    { ...toolEntry("surface.messages.read", "Read"), input: [] },
  ]);
  await using server = await initToolServer({ tools: [tool] });
  for (const [sessionId, allowed] of [
    ["thread", true],
    ["native:thread", true],
    ["other", false],
    ["native:other", false],
  ] as const) {
    const response = await callTool(
      server,
      "surface.messages.read",
      { sessionId, messageId: "message" },
      {
        "x-lilac-safety-mode": "restricted",
        "x-lilac-session-id": "native:thread",
        "x-lilac-request-id": "native:thread:message",
        "x-lilac-request-client": "native",
      },
    );
    expect(await response.json()).toMatchObject(
      allowed ? { status: "ok" } : { status: "error", error: { code: "restricted_mode_denied" } },
    );
  }
});
