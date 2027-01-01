import path from "node:path";
import { realpath, stat } from "node:fs/promises";
import type { BinaryRelay } from "@stanley2058/lilac-utils/binary-relay";
import { decodeNativeViewerRequest, type NativeComputer } from "./computer";
import { RPCHandler } from "@orpc/server/bun-ws";
import { RPCHandler as HttpRPCHandler, BodyLimitPlugin } from "@orpc/server/fetch";
import { AsyncIteratorClass, onError, ORPCError, ValidationError } from "@orpc/server";
import {
  bootstrapInputSchema,
  bootstrapReplySchema,
  SESSION_REQUIRED_ERROR,
  type NativeUser,
  type BootstrapInput,
  type BootstrapReply,
} from "@stanley2058/lilac-client-protocol";
import { createLogger } from "@stanley2058/lilac-utils";
import { Result, TaggedError } from "better-result";
import { z } from "zod";
import { createNativeMetrics, type NativeMetrics } from "./metrics";
import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { handleRemoteImage } from "./remote-image";
import { MCP_OAUTH_NATIVE_CALLBACK_PATH } from "@stanley2058/lilac-mcp/oauth-provider";
import type { NativeAuthenticator, NativeAuthError, NativeLogin, NativePrincipal } from "./auth";
import { nativeLoginClient, type NativeLoginClient } from "./auth-local";
import type { NativeWebSessions } from "./auth-session";
import {
  createNativeRouter,
  type NativeRpcContext,
  type NativeRpcServices,
  type NativeServiceError,
} from "./rpc";

const logger = createLogger({ module: "surface:native:gateway" });
const MAX_LOGGED_PATHS = 10;
/** JSON takes up to six bytes for a character, and a file that a client saves has up to 2,097,152. */
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const COMPRESS_TEXT_FROM_CHARS = 4096;

export class NativeGatewayError extends TaggedError("NativeGatewayError")<{ message: string }> {}
export type NativeGatewayOptions = {
  computer?: Pick<NativeComputer, "connect">;
  metrics?: NativeMetrics;
  hostname: string;
  port: number;
  auth: NativeAuthenticator;
  publicAuth: {
    provider: "local" | "clerk";
    publishableKey?: string;
    issuer?: string;
    oauthClientId?: string;
  };
  login?: (
    request: Request,
    client: NativeLoginClient,
  ) => Promise<Result<NativeLogin, NativeAuthError>>;
  webSessions?: NativeWebSessions;
  services: NativeRpcServices;
  getViewer: (userId: string) => Result<NativeUser, NativeServiceError>;
  reportFatalError: (error: Error) => void;
  resources?: { handle: (request: Request, actorId: string) => Promise<Response | undefined> };
  webRoot?: string;
  operatorSession?: (request: Request) => Promise<Response>;
  mcpOAuthCallback?: { handleRequest(request: Request): Promise<Response> };
};
type HttpContext = NativeRpcContext & { http: { streaming: boolean; finish: () => void } };

type Peer = { send: (message: string | ArrayBufferLike | Uint8Array) => number };
type SocketData = {
  viewer?: BinaryRelay;
  viewerCheck?: ReturnType<typeof setInterval>;
  connection: AbortController;
  metrics: ReturnType<NativeMetrics["connection"]>;
  context: NativeRpcContext;
  peer?: Peer;
  expiry?: ReturnType<typeof setTimeout>;
  inflight: number;
  budget: number;
  refill: number;
  ending?: boolean;
};

const logoutReceiptSchema = z.object({
  p: z.object({ b: z.object({ json: z.strictObject({ ok: z.literal(true) }) }) }),
});

const nativeFrameSchema = z.union([
  z.object({
    i: z.string().min(1).max(128),
    t: z.literal(1).optional(),
    p: z.object({
      u: z.string().refine((value) => value.startsWith("/") || URL.canParse(value)),
      m: z.string().optional(),
      h: z
        .record(z.string(), z.union([z.string(), z.array(z.string())]))
        .refine((headers) =>
          Object.entries(headers).every(([name, value]) => {
            if (name.toLowerCase() === "content-disposition") return false;
            if (name.toLowerCase() !== "content-type") return true;
            return (
              typeof value === "string" &&
              value.split(";", 1)[0]?.trim().toLowerCase() === "application/json"
            );
          }),
        )
        .optional(),
      b: z.unknown().optional(),
    }),
  }),
  z.object({ i: z.string().min(1).max(128), t: z.literal(4) }),
]);

export type NativeRequestFrame = z.infer<typeof nativeFrameSchema>;

function validateNativeFrame(message: string): Result<NativeRequestFrame, NativeGatewayError> {
  return Result.try({
    try: (): unknown => JSON.parse(message),
    catch: () => new NativeGatewayError({ message: "Invalid socket frame" }),
  }).andThen((value) => {
    const frame = nativeFrameSchema.safeParse(value);
    if (!frame.success)
      return Result.err(new NativeGatewayError({ message: "Invalid socket frame" }));
    return Result.ok(frame.data);
  });
}

type FailedCall = { procedure: readonly string[]; report: (error: Error) => void };

function logRejectedReply(issues: ValidationError["issues"], procedure: readonly string[]): void {
  const paths = issues.map(({ path = [] }) =>
    path.map((part) => String(typeof part === "object" ? part.key : part)).join("."),
  );
  logger.error("native reply rejected by its own schema", {
    procedure: procedure.join("."),
    issueCount: issues.length,
    issuePaths: [...new Set(paths)].slice(0, MAX_LOGGED_PATHS),
  });
}

function observeNativeGatewayFailure(error: unknown, { procedure, report }: FailedCall): void {
  // Input that fails its schema has the same cause, but that is the caller's mistake.
  if (error instanceof ORPCError && error.code === "BAD_REQUEST") return;
  if (error instanceof ORPCError && error.cause instanceof ValidationError) {
    logRejectedReply(error.cause.issues, procedure);
    return;
  }
  if (error instanceof ORPCError && error.code !== "INTERNAL_SERVER_ERROR") return;
  if (error instanceof ORPCError && error.cause instanceof Error) {
    report(error.cause);
    return;
  }
  report(captureError(error).cause);
}

function rethrowNativeGatewayFailure(error: Error): never {
  throw error;
}

async function observeNativeIteratorStep<T>(
  operation: () => Promise<T>,
  call: FailedCall,
): Promise<T> {
  const captured = await Result.tryPromise({ try: operation, catch: captureError });
  if (captured.isErr()) {
    observeNativeGatewayFailure(captured.error.cause, call);
    return rethrowNativeGatewayFailure(captured.error.cause);
  }
  return captured.value;
}

function observeNativeIterator<T, TReturn, TNext>(
  iterator: AsyncIteratorClass<T, TReturn, TNext>,
  call: FailedCall,
): AsyncIteratorClass<T, TReturn, TNext> {
  return new AsyncIteratorClass(
    () => observeNativeIteratorStep(() => iterator.next(), call),
    async (reason) => {
      if (reason === "next") return;
      await observeNativeIteratorStep(() => iterator.return(), call);
    },
  );
}

function isLogoutReceipt(message: string | ArrayBufferLike | Uint8Array): boolean {
  if (typeof message !== "string" || message.length > 512) return false;
  return Result.try({
    try: (): unknown => JSON.parse(message),
    catch: () => new Error("Invalid logout receipt"),
  }).match({ ok: (value) => logoutReceiptSchema.safeParse(value).success, err: () => false });
}

/** Bun splits the body of a wrapped request in two and keeps all of the half that nobody reads. */
function takeRequest(request: Request, signal: AbortSignal): Request {
  // oxlint-disable-next-line unicorn/no-invalid-fetch-options -- the wrapped request brings the method
  return new Request(request, { body: request.body, signal });
}

function privateJson(value: object, status = 200, headers?: HeadersInit): Response {
  return Response.json(value, {
    status,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers },
  });
}

function bootstrapResponse(reply: BootstrapReply): Response {
  const checked = bootstrapReplySchema.safeParse(reply);
  if (checked.success) return privateJson(checked.data);
  logRejectedReply(checked.error.issues, ["bootstrap", "get"]);
  return privateJson({ error: "Internal server error" }, 500);
}

function httpFailure(error: NativeServiceError): Response {
  switch (error.code) {
    case "unauthorized":
    case "expired":
      return privateJson({ error: SESSION_REQUIRED_ERROR }, 401);
    case "forbidden":
      return privateJson({ error: error.message }, 403);
    case "not-found":
      return privateJson({ error: "Not found" }, 404);
    case "conflict":
    case "stale":
      return privateJson({ error: error.message }, 409);
    case "invalid":
    case "handshake":
      return privateJson({ error: error.message }, 422);
    case "rate_limited":
      return privateJson({ error: error.message }, 429);
    default:
      return privateJson({ error: "Native service is unavailable" }, 503);
  }
}

const jsonCheckpointSchema = z
  .string()
  .max(2048)
  .transform((value, context): unknown => {
    return Result.try({
      try: (): unknown => JSON.parse(value),
      catch: () => new Error("Invalid checkpoint"),
    }).match({
      ok: (parsed) => parsed,
      err: () => {
        context.addIssue({ code: "custom", message: "Invalid checkpoint" });
        return z.NEVER;
      },
    });
  });

function bootstrapInput(url: URL): Result<BootstrapInput, NativeGatewayError> {
  const checkpoint = url.searchParams.get("checkpoint");
  const decoded = checkpoint === null ? undefined : jsonCheckpointSchema.safeParse(checkpoint);
  if (decoded && !decoded.success)
    return Result.err(new NativeGatewayError({ message: "Invalid checkpoint" }));
  const parsed = bootstrapInputSchema.safeParse({
    ...(url.searchParams.has("threadId") ? { threadId: url.searchParams.get("threadId") } : {}),
    ...(url.searchParams.has("catalogRevision")
      ? { catalogRevision: url.searchParams.get("catalogRevision") }
      : {}),
    ...(decoded?.success ? { checkpoint: decoded.data } : {}),
  });
  if (!parsed.success)
    return Result.err(new NativeGatewayError({ message: "Invalid bootstrap request" }));
  return Result.ok(parsed.data);
}

function withinStaticRoot(root: string, filePath: string): boolean {
  const relative = path.relative(root, filePath);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function staticFile(root: string, filePath: string) {
  const resolved = await Result.tryPromise({
    try: () => realpath(filePath),
    catch: () => new Error("Static file unavailable"),
  });
  if (resolved.isErr()) return undefined;
  if (!withinStaticRoot(root, resolved.value)) return undefined;
  const metadata = await Result.tryPromise({
    try: () => stat(resolved.value),
    catch: () => new Error("Static file unavailable"),
  });
  if (metadata.isErr()) return undefined;
  if (!metadata.value.isFile()) return undefined;
  return { file: Bun.file(resolved.value), size: metadata.value.size };
}

function prefersGzip(request: Request): boolean {
  const accepted = request.headers.get("accept-encoding");
  if (!accepted || request.headers.has("range")) return false;
  let gzip = 0;
  let identity = 0;
  for (const item of accepted.toLowerCase().split(",")) {
    const match = /^(gzip|identity)(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/u.exec(
      item.trim(),
    );
    if (!match) continue;
    const weight = Number(match[2] ?? 1);
    if (match[1] === "gzip") gzip = weight;
    else identity = weight;
  }
  return gzip > 0 && gzip >= identity;
}

async function staticResponse(request: Request, webRoot: string | undefined): Promise<Response> {
  if (!webRoot || request.method !== "GET") return privateJson({ error: "Not found" }, 404);
  const pathname = new URL(request.url).pathname;
  const decoded = Result.try({
    try: () => decodeURIComponent(pathname),
    catch: () => new Error("Invalid path"),
  }).unwrapOr(undefined);
  if (!decoded || decoded.includes("\0") || decoded.includes("\\"))
    return privateJson({ error: "Not found" }, 404);
  const configuredRoot = path.resolve(webRoot);
  const filePath = path.resolve(configuredRoot, `.${decoded}`);
  if (!withinStaticRoot(configuredRoot, filePath)) return privateJson({ error: "Not found" }, 404);
  const root = await Result.tryPromise({
    try: () => realpath(configuredRoot),
    catch: () => new Error("Static root unavailable"),
  });
  if (root.isErr()) return privateJson({ error: "Web client is not built" }, 503);
  if (path.extname(filePath)) {
    const asset = await staticFile(root.value, filePath);
    if (!asset) return privateJson({ error: "Not found" }, 404);
    const immutable = pathname.startsWith("/assets/");
    const compressible = immutable && asset.size >= 4096 && /\.(?:js|css|svg)$/u.test(filePath);
    const compressed =
      compressible && prefersGzip(request)
        ? await staticFile(root.value, `${filePath}.gz`)
        : undefined;
    return new Response(compressed?.file ?? asset.file, {
      headers: {
        "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
        "x-content-type-options": "nosniff",
        ...(compressible ? { vary: "Accept-Encoding" } : {}),
        ...(compressed ? { "content-encoding": "gzip", "content-type": asset.file.type } : {}),
      },
    });
  }
  const shell = await staticFile(root.value, path.join(root.value, "index.html"));
  if (!shell) return privateJson({ error: "Web client is not built" }, 503);
  return new Response(shell.file, {
    headers: { "cache-control": "no-cache", "x-content-type-options": "nosniff" },
  });
}

export function createNativeGateway(options: NativeGatewayOptions) {
  const metrics = options.metrics ?? createNativeMetrics();
  const failureInterceptors: NonNullable<
    ConstructorParameters<typeof HttpRPCHandler<NativeRpcContext>>[1]
  >["clientInterceptors"] = [
    onError((error, { path: procedure }) =>
      observeNativeGatewayFailure(error, { procedure, report: options.reportFatalError }),
    ),
  ];
  const router = createNativeRouter(options.services, options.getViewer);
  const httpConnections = new Map<AbortController, HttpContext>();
  const httpHandler = new HttpRPCHandler<HttpContext>(router, {
    plugins: [new BodyLimitPlugin({ maxBodySize: MAX_REQUEST_BYTES })],
    eventIteratorKeepAliveInterval: 15_000,
    clientInterceptors: [
      ...failureInterceptors,
      async ({ next, context, path: procedure }) => {
        const output = await next();
        if (!(output instanceof AsyncIteratorClass)) return output;
        context.http.streaming = true;
        const observed = observeNativeIterator(output, {
          procedure,
          report: options.reportFatalError,
        });
        return new AsyncIteratorClass(
          () => observed.next(),
          async (reason) => {
            context.http.finish();
            if (reason !== "next") await observed.return();
          },
        );
      },
    ],
  });
  const handler = new RPCHandler(router, {
    clientInterceptors: [
      ...failureInterceptors,
      async ({ next, path: procedure }) => {
        const output = await next();
        if (!(output instanceof AsyncIteratorClass)) return output;
        return observeNativeIterator(output, { procedure, report: options.reportFatalError });
      },
    ],
  });
  let server: Bun.Server<SocketData> | undefined;
  const sockets = new Set<Bun.ServerWebSocket<SocketData>>();
  let viewerAdmissions = 0;
  const requests = new Set<Promise<Response | undefined>>();
  const rpcOperations = new Set<Promise<void>>();
  const requestControllers = new Set<AbortController>();
  let accepting = false;
  let stopPromise: Promise<void> | undefined;
  let stopFinished = false;

  function closeConnections(
    ended: (principal: NativePrincipal) => boolean,
    except?: AbortController,
  ): void {
    for (const [controller, context] of httpConnections)
      if (controller !== except && ended(context.principal)) controller.abort();
    for (const socket of sockets)
      if (ended(socket.data.context.principal)) socket.close(4401, "Session ended");
  }

  function closeSession(sessionId: string, except?: AbortController): void {
    closeConnections((principal) => principal.sessionId === sessionId, except);
  }

  async function establishSession(request: Request): Promise<Response> {
    if (!options.webSessions) return privateJson({ error: "Not found" }, 404);
    return (await options.webSessions.establish(request)).match({
      ok: (value) => {
        if (value.replacedSessionId) closeSession(value.replacedSessionId);
        return new Response(null, {
          status: value.created ? 201 : 204,
          headers: { "cache-control": "no-store", "set-cookie": value.setCookie },
        });
      },
      err: httpFailure,
    });
  }

  async function listDevices(request: Request): Promise<Response> {
    if (!options.webSessions) return privateJson({ error: "Not found" }, 404);
    return (await options.webSessions.listDevices(request)).match({
      ok: (devices) => privateJson({ devices }),
      err: httpFailure,
    });
  }

  async function logoutDevice(request: Request, id: string): Promise<Response> {
    if (!options.webSessions) return privateJson({ error: "Not found" }, 404);
    return (await options.webSessions.logoutDevice(request, id)).match({
      ok: (ended) => {
        if (ended) closeSession(id);
        return privateJson({ ok: true });
      },
      err: httpFailure,
    });
  }

  async function logoutEverywhere(request: Request): Promise<Response> {
    if (!options.webSessions) return privateJson({ error: "Not found" }, 404);
    return (await options.webSessions.logoutAll(request)).match({
      ok: (value) => {
        closeConnections((principal) => principal.userId === value.userId);
        return privateJson({ ok: true }, 200, { "set-cookie": value.setCookie });
      },
      err: httpFailure,
    });
  }

  function scheduleExpiry(socket: Bun.ServerWebSocket<SocketData>): void {
    clearTimeout(socket.data.expiry);
    const delay = Math.max(0, socket.data.context.principal.expiresAt * 1000 - Date.now());
    socket.data.expiry = setTimeout(
      () => socket.close(4401, "Authentication expired"),
      Math.min(delay, 2_147_483_647),
    );
  }

  function refreshSession(socket: Bun.ServerWebSocket<SocketData>) {
    scheduleExpiry(socket);
    refreshViewers(socket.data.context.principal);
  }

  function refreshViewers(principal: NativePrincipal) {
    for (const peer of sockets) {
      if (!peer.data.viewer || peer.data.context.principal.sessionId !== principal.sessionId)
        continue;
      peer.data.context.principal = principal;
      scheduleExpiry(peer);
    }
  }

  async function connectViewer(
    request: Request,
    context: NativeRpcContext,
  ): Promise<{ relay: BinaryRelay } | { response: Response }> {
    const input = decodeNativeViewerRequest(new URL(request.url));
    if (!input) return { response: privateJson({ error: "Invalid viewer request" }, 400) };
    if (!options.computer) return { response: privateJson({ error: "Computer unavailable" }, 404) };
    if (viewerAdmissions >= 64)
      return { response: privateJson({ error: "Viewer capacity exceeded" }, 503) };
    viewerAdmissions++;
    let released = false;
    let transferred = false;
    const release = () => {
      if (released) return;
      released = true;
      viewerAdmissions--;
    };
    using _admission = {
      [Symbol.dispose]() {
        if (!transferred) release();
      },
    };
    const connected = await options.computer.connect(
      context.principal.userId,
      input.threadId,
      input.generation,
      request.signal,
      () =>
        accepting &&
        options.auth.checkSession(context.principal).match({ ok: () => true, err: () => false }),
    );
    const decision = connected.match<{ relay: BinaryRelay } | { response: Response }>({
      ok: (relay) => ({ relay }),
      err: (error) => ({ response: httpFailure(error) }),
    });
    if ("response" in decision) return decision;
    decision.relay.whenClosed(release);
    transferred = true;
    if (request.signal.aborted || !accepting) {
      decision.relay.close();
      return { response: privateJson({ error: "Server stopping" }, 503) };
    }
    return decision;
  }

  async function handleHttpRpc(request: Request, principal: NativePrincipal): Promise<Response> {
    if (request.method !== "POST") return privateJson({ error: "Method not allowed" }, 405);
    if (
      request.headers.get("content-type")?.split(";", 1)[0]?.trim() !== "application/json" ||
      request.headers.has("content-disposition")
    )
      return privateJson({ error: "JSON required" }, 415);
    const controller = new AbortController();
    const signal = AbortSignal.any([request.signal, controller.signal]);
    const expiry = setTimeout(
      () => controller.abort(),
      Math.min(Math.max(0, principal.expiresAt * 1000 - Date.now()), 2_147_483_647),
    );
    const finish = () => {
      clearTimeout(expiry);
      httpConnections.delete(controller);
      signal.removeEventListener("abort", finish);
    };
    signal.addEventListener("abort", finish, { once: true });
    const context: HttpContext = {
      principal,
      request,
      auth: options.auth,
      http: { streaming: false, finish },
      refreshed: () => refreshViewers(context.principal),
      loggedOut: () => closeSession(principal.sessionId, controller),
    };
    httpConnections.set(controller, context);
    using _admission = {
      [Symbol.dispose]() {
        if (!context.http.streaming) finish();
      },
    };
    const result = await httpHandler.handle(takeRequest(request, signal), {
      prefix: "/api/rpc",
      context,
    });
    if (!result.matched) return privateJson({ error: "Not found" }, 404);
    result.response.headers.set("cache-control", "no-store");
    result.response.headers.set("x-content-type-options", "nosniff");
    result.response.headers.set("x-accel-buffering", "no");
    return result.response;
  }

  async function authenticateRequest(
    request: Request,
    running: Bun.Server<SocketData>,
    original: Request,
  ): Promise<Response | undefined> {
    const url = new URL(request.url);
    const isViewer = url.pathname === "/api/computer/socket";
    const isSocket = url.pathname === "/api/socket" || isViewer;
    const principal = await options.auth.authenticate(request, {
      socket: isSocket,
      mutation: request.method !== "GET" && request.method !== "HEAD",
    });
    const decision = principal.match<{ principal: NativePrincipal } | { response: Response }>({
      ok: (value) => ({ principal: value }),
      err: (error) => ({ response: httpFailure(error) }),
    });
    if ("response" in decision) return decision.response;
    if (!accepting || request.signal.aborted) return privateJson({ error: "Server stopping" }, 503);
    const user = decision.principal;
    if (isSocket) {
      if (request.method !== "GET") return privateJson({ error: "Method not allowed" }, 405);
      const connection = new AbortController();
      const context: NativeRpcContext = {
        connectionSignal: connection.signal,
        principal: user,
        request,
        auth: options.auth,
        refreshed: () => {},
        loggedOut: () => closeSession(user.sessionId),
      };
      const selected = isViewer ? await connectViewer(request, context) : { relay: undefined };
      if ("response" in selected) return selected.response;
      const viewer = selected.relay;
      if (
        running.upgrade(original, {
          data: {
            connection,
            context,
            metrics: metrics.connection(),
            inflight: 0,
            budget: 120,
            refill: Date.now(),
            viewer,
          },
        })
      )
        return;
      viewer?.close();
      return privateJson({ error: "WebSocket upgrade required" }, 426);
    }
    if (url.pathname.startsWith("/api/rpc/")) return handleHttpRpc(request, user);
    if (url.pathname === "/api/bootstrap" && request.method === "GET") {
      const input = bootstrapInput(url).match<{ input: BootstrapInput } | { response: Response }>({
        ok: (value) => ({ input: value }),
        err: () => ({ response: privateJson({ error: "Invalid bootstrap request" }, 422) }),
      });
      if ("response" in input) return input.response;
      return (await options.services.bootstrap.get(user, input.input, request.signal)).match({
        ok: bootstrapResponse,
        err: httpFailure,
      });
    }
    if (url.pathname === "/api/auth/logout" && request.method === "POST") {
      const result = await options.auth.logout(request);
      const response = result.match({
        ok: (value) => privateJson({ ok: true }, 200, { "set-cookie": value.setCookie }),
        err: httpFailure,
      });
      if (response.ok) closeSession(user.sessionId);
      return response;
    }
    if (url.pathname === "/api/remote-image") return handleRemoteImage(request);
    if (options.resources) {
      const resource = await options.resources.handle(request, user.userId);
      if (resource) return resource;
    }
    return privateJson({ error: "Not found" }, 404);
  }

  async function routeRequest(
    request: Request,
    running: Bun.Server<SocketData>,
    original: Request,
  ): Promise<Response | undefined> {
    const url = new URL(request.url);
    if (url.pathname === "/api/operator/session" && options.operatorSession)
      return options.operatorSession(request);
    if (url.pathname === "/api/auth/info" && request.method === "GET")
      return privateJson(options.publicAuth);
    // The OAuth state and the PKCE verifier held by Core authenticate this browser redirect.
    if (url.pathname === MCP_OAUTH_NATIVE_CALLBACK_PATH && options.mcpOAuthCallback)
      return options.mcpOAuthCallback.handleRequest(request);
    if (url.pathname === "/api/auth/login" && request.method === "POST") {
      if (!options.login) return privateJson({ error: "Local login is disabled" }, 404);
      const login = await options.login(
        request,
        nativeLoginClient(original, running.requestIP(original)?.address),
      );
      return login.match({
        ok: (value) => {
          if (value.replacedSessionId) closeSession(value.replacedSessionId);
          return privateJson({ token: value.token, expiresAt: value.principal.expiresAt }, 200, {
            "set-cookie": value.setCookie,
          });
        },
        err: httpFailure,
      });
    }
    if (url.pathname === "/api/auth/session" && request.method === "POST")
      return establishSession(request);
    if (url.pathname === "/api/auth/devices" && request.method === "GET")
      return listDevices(request);
    if (url.pathname.startsWith("/api/auth/devices/") && request.method === "DELETE")
      return logoutDevice(request, url.pathname.slice("/api/auth/devices/".length));
    if (url.pathname === "/api/auth/logout-all" && request.method === "POST")
      return logoutEverywhere(request);
    if (url.pathname.startsWith("/api/")) return authenticateRequest(request, running, original);
    return staticResponse(request, options.webRoot);
  }

  function fetch(
    request: Request,
    running: Bun.Server<SocketData>,
  ): Promise<Response | undefined> | Response {
    if (!accepting) return privateJson({ error: "Server stopping" }, 503);
    const controller = new AbortController();
    const linked = takeRequest(request, AbortSignal.any([request.signal, controller.signal]));
    requestControllers.add(controller);
    const operation = captureRequest(linked, running, request);
    requests.add(operation);
    const finished = () => {
      requests.delete(operation);
      requestControllers.delete(controller);
    };
    void operation.then(finished);
    return operation;
  }

  async function captureRequest(
    request: Request,
    running: Bun.Server<SocketData>,
    original: Request,
  ): Promise<Response | undefined> {
    const started = performance.now();
    const captured = await Result.tryPromise({
      try: () => routeRequest(request, running, original),
      catch: captureError,
    });
    if (captured.isErr()) {
      options.reportFatalError(captured.error.cause);
      return privateJson({ error: "Native service is unavailable" }, 503);
    }
    const response = captured.value;
    if (new URL(request.url).pathname === "/api/bootstrap")
      metrics.bootstrap(performance.now() - started, response?.status ?? 503);
    return response;
  }

  async function deliverSocketMessage(
    socket: Bun.ServerWebSocket<SocketData>,
    message: string | Buffer,
  ): Promise<void> {
    if (!accepting) {
      socket.close(1001, "Server stopping");
      return;
    }
    const data = socket.data;
    const time = Date.now();
    data.budget = Math.min(120, data.budget + (time - data.refill) * 0.12) - 1;
    data.refill = time;
    if (typeof message !== "string" || data.budget < 0 || data.inflight >= 64 || !data.peer) {
      data.metrics.pressure(data.inflight);
      socket.close(4408, "Connection limit exceeded");
      return;
    }
    const frame = validateNativeFrame(message);
    data.metrics.received(message, frame.unwrapOr(undefined));
    if (frame.isErr()) {
      socket.close(4400, "Socket protocol failed");
      return;
    }
    data.inflight += 1;
    const delivered = await Result.tryPromise({
      try: () => handler.message(data.peer!, message, { context: data.context }),
      catch: captureError,
    });
    data.inflight -= 1;
    if (delivered.isErr()) {
      if (delivered.error.cause.name === "AbortError" && !sockets.has(socket)) return;
      options.reportFatalError(delivered.error.cause);
      socket.close(1011, "Socket operation failed");
    }
  }

  function start(): Result<{ url: string }, NativeGatewayError> {
    if (server) return Result.ok({ url: server.url.toString() });
    if (stopPromise && !stopFinished)
      return Result.err(new NativeGatewayError({ message: "Native gateway is stopping" }));
    return Result.try({
      try: () =>
        Bun.serve<SocketData>({
          hostname: options.hostname,
          port: options.port,
          maxRequestBodySize: 512 * 1024 * 1024,
          // SSE keepalives arrive every 15 seconds, above Bun's default idle timeout.
          idleTimeout: 60,
          fetch,
          websocket: {
            // Shared compression resets between messages and keeps no per-connection dictionary.
            perMessageDeflate: true,
            maxPayloadLength: MAX_REQUEST_BYTES,
            backpressureLimit: 2 * 1024 * 1024,
            closeOnBackpressureLimit: true,
            idleTimeout: 120,
            open(socket) {
              if (!accepting) {
                socket.close(1001, "Server stopping");
                return;
              }
              sockets.add(socket);
              if (socket.data.viewer) {
                socket.data.viewer.attach(socket);
                socket.data.viewerCheck = setInterval(() => socket.data.viewer?.check(), 1000);
                scheduleExpiry(socket);
                return;
              }
              socket.data.metrics.opened();
              socket.data.context.refreshed = () => refreshSession(socket);
              socket.data.context.loggedOut = () => {
                for (const [controller, context] of httpConnections)
                  if (context.principal.sessionId === socket.data.context.principal.sessionId)
                    controller.abort();
                socket.data.ending = true;
                for (const peer of sockets)
                  if (
                    peer !== socket &&
                    peer.data.context.principal.sessionId ===
                      socket.data.context.principal.sessionId
                  )
                    peer.close(4401, "Session ended");
              };
              socket.data.peer = {
                send(message) {
                  const active = options.auth
                    .checkSession(socket.data.context.principal)
                    .match({ ok: () => true, err: () => false });
                  if (!active) {
                    if (socket.data.ending && !isLogoutReceipt(message)) return 0;
                    if (!socket.data.ending) {
                      socket.close(4401, "Authentication expired");
                      return 0;
                    }
                  }
                  const compress =
                    typeof message === "string" && message.length >= COMPRESS_TEXT_FROM_CHARS;
                  const sent = socket.send(message, compress);
                  socket.data.metrics.sent(message, sent);
                  if (socket.data.ending) {
                    socket.data.ending = false;
                    setImmediate(() => socket.close(4401, "Session ended"));
                  }
                  return sent;
                },
              };
              scheduleExpiry(socket);
            },
            message(socket, message) {
              if (socket.data.viewer) {
                void socket.data.viewer.receive(message);
                return;
              }
              const operation = deliverSocketMessage(socket, message);
              rpcOperations.add(operation);
              void operation.then(() => rpcOperations.delete(operation));
              return operation;
            },
            close(socket, code) {
              socket.data.connection.abort();
              sockets.delete(socket);
              clearTimeout(socket.data.expiry);
              if (socket.data.viewer) {
                clearInterval(socket.data.viewerCheck);
                socket.data.viewer.close();
                return;
              }
              socket.data.metrics.closed(code);
              if (socket.data.peer) handler.close(socket.data.peer);
            },
          },
        }),
      catch: () => new NativeGatewayError({ message: "Cannot start native gateway" }),
    }).map((running) => {
      server = running;
      accepting = true;
      stopPromise = undefined;
      stopFinished = false;
      return { url: running.url.toString() };
    });
  }

  async function drainRequests(): Promise<void> {
    await Promise.allSettled(requests);
    await Promise.allSettled(rpcOperations);
    stopFinished = true;
  }

  function stop(): Promise<void> {
    if (stopPromise) return stopPromise;
    accepting = false;
    for (const socket of sockets) {
      socket.data.connection.abort();
      clearTimeout(socket.data.expiry);
      socket.close(1001, "Server stopping");
      if (socket.data.peer) handler.close(socket.data.peer);
    }
    sockets.clear();
    for (const controller of httpConnections.keys()) controller.abort();
    for (const controller of requestControllers) controller.abort();
    void server?.stop(true);
    server = undefined;
    stopPromise = drainRequests();
    return stopPromise;
  }
  return { start, stop };
}
