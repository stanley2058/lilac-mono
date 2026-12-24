import { captureError } from "@stanley2058/lilac-utils/error-capture";
import Elysia, { NotFoundError } from "elysia";
import {
  createLogger,
  errorCode,
  formatTaggedErrorForLog,
  getBuildInfo,
  isPanic,
  isRecord,
  type CoreConfig,
} from "@stanley2058/lilac-utils";
import {
  invokeLevel2Call,
  invokeLevel2Destroy,
  invokeLevel2Init,
  invokeLevel2List,
  isPluginPanic,
  opaquePluginExceptionMessage,
  safePluginExceptionCause,
  serverToolFailure,
  type Level2ContributionInfo,
  type ServerToolCapabilitySnapshot,
  type ServerToolFailure,
  type ServerToolFailureKind,
  type ServerToolListResult,
  type ServerToolResult,
  type ToolPluginCleanupError,
  type ToolPluginManagerError,
  type ToolPluginStatus,
} from "@stanley2058/lilac-plugin-runtime";
import type { Logger } from "@stanley2058/simple-module-logger";
import { Panic, Result, TaggedError, type Result as ResultType } from "better-result";
import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { isLevel2ContributionAllowedForNativeProfile } from "@stanley2058/lilac-plugin-runtime/profile-authority";

import {
  BridgeFnRequest,
  BridgeFnResponse,
  BridgeListResponse,
  BridgeVersionResponse,
} from "./schema";
import {
  createToolServerHealthState,
  type ToolServerActiveLevel1Work,
  type ToolServerHealthCheck,
  type ToolServerHealthConfig,
  type ToolServerHealthProviderResult,
  type ToolServerHealthSnapshot,
  type ToolServerLagIncident,
} from "./health-state";
import type { RequestContext, ServerTool } from "@stanley2058/lilac-surface-contracts/server-tool";
import { bindRequestInvocationCwd } from "./request-invocation-cwd";
import { builtinToolCallTimeoutMs } from "./tool-call-timeouts";
import type {
  AuthenticatedSurfaceOrigin,
  SurfacePrincipal,
} from "@stanley2058/lilac-surface-contracts/types";
import { resolveAuthenticatedRequestSafetyMode } from "@stanley2058/lilac-surface-contracts/builtin-surface-protocols";
import { resolveSessionSafetyMode } from "@stanley2058/lilac-surface-contracts/session-policy";
import type { AuthenticatedRequestOrigin } from "./request-message-cache";

type ToolPluginManagerLike = {
  init(): Promise<Result<void, ToolPluginManagerError>>;
  destroy(): Promise<Result<void, ToolPluginCleanupError>>;
  reload(): Promise<Result<void, ToolPluginManagerError>>;
  getLevel2Tools(): readonly ServerTool[];
  getLevel2ContributionInfo?(): ReadonlyMap<ServerTool, Level2ContributionInfo>;
  getLevel2Capabilities?(): ReadonlyMap<ServerTool, ServerToolCapabilitySnapshot>;
  acquireGeneration?(): {
    release(): Promise<ResultType<void, ToolPluginCleanupError>>;
  };
  getStatuses?(): readonly ToolPluginStatus[];
};

type ToolCallTimeoutOptions = {
  defaultTimeoutMs?: number;
};

type ToolJsonValue = string | number | boolean | null | ToolJsonValue[] | ToolJsonObject;
type ToolJsonObject = { readonly [key: string]: ToolJsonValue };
type FatalToolCallDefect = Panic | Error;
type ToolServerCleanupFailure = {
  readonly label: string;
  readonly cause: Error;
};

type UnixSocketIdentity = { dev: number; ino: number };

// The remaining kinds describe the caller's request (input, permissions, state, or cancellation),
// so they log as warnings and stay out of error telemetry.
const TOOL_SERVER_FAULT_KINDS: ReadonlySet<ServerToolFailureKind> = new Set([
  "internal",
  "timeout",
  "unavailable",
]);

function inspectUnixSocket(socketPath: string) {
  return Result.try({
    try: () => lstatSync(socketPath, { throwIfNoEntry: false }),
    catch: captureError,
  }).mapError((error) => error.cause);
}

function removeOwnedUnixSocket(
  socketPath: string,
  identity: UnixSocketIdentity,
): ResultType<void, Error> {
  return inspectUnixSocket(socketPath).andThen((stat) => {
    if (!stat || stat.dev !== identity.dev || stat.ino !== identity.ino)
      return Result.ok(undefined);
    return Result.try({
      try: () => unlinkSync(socketPath),
      catch: captureError,
    }).mapError((error) => error.cause);
  });
}

async function prepareUnixSocket(socketPath: string): Promise<ResultType<void, Error>> {
  return Result.gen(async function* () {
    const stat = yield* inspectUnixSocket(socketPath);
    if (!stat) return Result.ok(undefined);
    if (!stat.isSocket()) {
      return Result.err(new Error(`Refusing to remove non-socket tool server path: ${socketPath}`));
    }
    const effectiveUid = process.geteuid?.();
    if (effectiveUid !== undefined && stat.uid !== effectiveUid) {
      return Result.err(
        new Error(`Refusing to remove tool server socket owned by another user: ${socketPath}`),
      );
    }
    const probe = await Result.tryPromise({
      try: () =>
        new Promise<void>((resolve, reject) => {
          const socket = createConnection({ path: socketPath, signal: AbortSignal.timeout(1_000) });
          socket.once("connect", () => {
            socket.destroy();
            resolve();
          });
          socket.once("error", reject);
        }),
      catch: captureError,
    });
    yield* probe.match({
      ok: () => Result.err(new Error(`Tool server socket is already in use: ${socketPath}`)),
      err: ({ cause }) => {
        if (errorCode(cause) === "ECONNREFUSED") return Result.ok(undefined);
        return Result.err(cause);
      },
    });
    return removeOwnedUnixSocket(socketPath, stat);
  });
}

type ToolRequestHeaders = {
  readonly operatorToken?: string;
  readonly requestId?: string;
  readonly requestDeliveryId?: string;
  readonly sessionId?: string;
  readonly requestClient?: string;
  readonly cwd?: string;
  readonly toolCallId?: string;
  readonly controlCapability?: string;
  readonly subagentProfile?: string;
  readonly safetyMode?: string;
  readonly currentTurnUserId?: string;
};

type AuthenticatedToolRequest = {
  readonly context: RequestContext;
  readonly messages: readonly unknown[] | undefined;
};

const toolJsonValueSchema: z.ZodType<ToolJsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(toolJsonValueSchema),
    z.record(z.string(), toolJsonValueSchema),
  ]),
);
const toolPayloadSchema: z.ZodType<ToolJsonObject> = z.record(z.string(), toolJsonValueSchema);
const toolRequestHeadersSchema = z.object({
  "x-lilac-operator-token": z.string().optional(),
  "x-lilac-request-id": z.string().optional(),
  "x-lilac-request-delivery-id": z.string().optional(),
  "x-lilac-session-id": z.string().optional(),
  "x-lilac-request-client": z.string().optional(),
  "x-lilac-cwd": z.string().optional(),
  "x-lilac-tool-call-id": z.string().optional(),
  "x-lilac-control-capability": z.string().optional(),
  "x-lilac-subagent-profile": z.string().optional(),
  "x-lilac-safety-mode": z.string().optional(),
  "x-lilac-current-turn-user-id": z.string().optional(),
});

const SENSITIVE_PREVIEW_KEYS = new Set([
  "authorization",
  "Authorization",
  "apiKey",
  "apikey",
  "token",
  "access",
  "refresh",
  "idToken",
  "code",
  "pkceVerifier",
  "privateKey",
  "privateKeyPem",
  "private_key",
  "pem",
  "keyPath",
  "password",
]);

class ToolServerOptionsInvalid extends TaggedError("ToolServerOptionsInvalid")<{
  readonly message: string;
}> {}

class ToolRequestHeadersInvalid extends TaggedError("ToolRequestHeadersInvalid")<{
  readonly message: string;
}> {}

class ToolPayloadInvalid extends TaggedError("ToolPayloadInvalid")<{
  readonly message: string;
}> {}

class ToolRequestAuthenticationError extends TaggedError("ToolRequestAuthenticationError")<{
  readonly cause?: unknown;
  readonly message: string;
}> {}

class ToolSafetyModeResolutionError extends TaggedError("ToolSafetyModeResolutionError")<{
  readonly source: "server-provider" | "config";
  readonly sessionId?: string;
  readonly cause: unknown;
  readonly message: string;
}> {}

class ToolRouteNotFound extends TaggedError("ToolRouteNotFound")<{
  readonly callableId: string;
  readonly message: string;
}> {}

function projectToolPayloadForPreview(value: ToolJsonValue): ToolJsonValue {
  if (Array.isArray(value)) return value.map(projectToolPayloadForPreview);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, nested]): [string, ToolJsonValue] => [
      key,
      SENSITIVE_PREVIEW_KEYS.has(key) ? "<redacted>" : projectToolPayloadForPreview(nested),
    ]),
  );
}

function safeJsonPreview(value: ToolJsonObject, maxChars = 2000): string {
  const raw = JSON.stringify(projectToolPayloadForPreview(value));
  return raw.length > maxChars ? `${raw.slice(0, maxChars)}...` : raw;
}

function safeToolInputPreview(callableId: string, input: ToolJsonObject): string {
  if (callableId === "mcp.add") return "<redacted mcp.add input>";
  if (callableId === "config.patch") return "<redacted config.patch input>";
  if (callableId.startsWith("workflow.")) return "<redacted workflow input>";
  return safeJsonPreview(input);
}

function frameworkErrorLogProjection<TError>(error: TError): Readonly<Record<string, string>> {
  const attempt = Result.try({
    try: () => {
      if (TaggedError.is(error)) return formatTaggedErrorForLog(error);
      return { errorMessage: opaquePluginExceptionMessage(error) };
    },
    catch: captureError,
  });

  if (attempt.isErr()) {
    return { errorMessage: "Unknown framework error" };
  }
  return attempt.value;
}

function toolServerTaggedErrorLogProjection(
  error: ToolPluginManagerError | ToolPluginCleanupError | ToolSafetyModeResolutionError,
  context: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return { ...context, ...formatTaggedErrorForLog(error) };
}

function headerStr(header: string | undefined): string | undefined {
  return header && header.length > 0 ? header : undefined;
}

function decodeToolRequestHeaders(
  headers: Readonly<Record<string, string | undefined>>,
): ResultType<ToolRequestHeaders, ToolRequestHeadersInvalid> {
  const decoded = toolRequestHeadersSchema.safeParse(headers);
  if (!decoded.success) {
    return Result.err(
      new ToolRequestHeadersInvalid({ message: "Tool request headers are invalid" }),
    );
  }
  return Result.ok({
    operatorToken: headerStr(decoded.data["x-lilac-operator-token"]),
    requestId: headerStr(decoded.data["x-lilac-request-id"]),
    requestDeliveryId: headerStr(decoded.data["x-lilac-request-delivery-id"]),
    sessionId: headerStr(decoded.data["x-lilac-session-id"]),
    requestClient: headerStr(decoded.data["x-lilac-request-client"]),
    cwd: headerStr(decoded.data["x-lilac-cwd"]),
    toolCallId: headerStr(decoded.data["x-lilac-tool-call-id"]),
    controlCapability: headerStr(decoded.data["x-lilac-control-capability"]),
    subagentProfile: headerStr(decoded.data["x-lilac-subagent-profile"]),
    safetyMode: headerStr(decoded.data["x-lilac-safety-mode"]),
    currentTurnUserId: headerStr(decoded.data["x-lilac-current-turn-user-id"]),
  });
}

function decodeToolPayload(
  input: Readonly<Record<string, unknown>>,
): ResultType<ToolJsonObject, ToolPayloadInvalid> {
  const decoded = toolPayloadSchema.safeParse(input);
  if (decoded.success) return Result.ok(decoded.data);
  return Result.err(new ToolPayloadInvalid({ message: "Tool input must contain JSON values" }));
}

function parseRequestContext(headers: ToolRequestHeaders): RequestContext {
  return {
    requestId: headers.requestId,
    requestDeliveryId: headers.requestDeliveryId,
    sessionId: headers.sessionId,
    requestClient: headers.requestClient,
    cwd: headers.cwd,
    toolCallId: headers.toolCallId,
    controlCapability: headers.controlCapability,
    currentTurnUserId: headers.currentTurnUserId,
    subagentProfile: (() => {
      const profile = headers.subagentProfile?.trim();
      return profile && profile !== "primary" ? profile : undefined;
    })(),
    safetyMode: headers.safetyMode === "restricted" ? "restricted" : undefined,
  };
}

function authenticateRequestContext(
  context: RequestContext,
  cache: ToolServerOptions["requestMessageCache"],
): readonly unknown[] | undefined {
  if (!context.requestId) return undefined;
  const messages = cache?.get(context.requestId);
  const origin = cache?.getOrigin?.(context.requestId);
  const routeMatches =
    messages !== undefined &&
    origin !== undefined &&
    origin.sessionId === context.sessionId &&
    origin.requestClient === context.requestClient;
  context.serverOwnedRequest = routeMatches && origin?.verifiedIngress === true;
  if (routeMatches && origin?.authenticatedOrigin) {
    context.requestInitiator = {
      platform: origin.authenticatedOrigin.platform,
      userId: origin.authenticatedOrigin.userId,
    };
    context.requestInitiatorSessionId = origin.authenticatedOrigin.sessionRef.channelId;
  }
  return messages;
}

function projectPublicHealth({ ok, live, ready }: ToolServerHealthSnapshot) {
  return { ok, live, ready };
}

type SafetyMode = "trusted" | "restricted";

const RESTRICTED_LEVEL2_ALLOWED = new Set([
  "fetch",
  "search",
  "discovery.search",
  "generate.video",
  "attachment.add_files",
  "resource.materialize",
  "skills.list",
  "skills.read",
  "surface.help",
  "surface.sessions.listParticipants",
  "surface.messages.list",
  "surface.messages.read",
  "surface.messages.send",
  "surface.messages.edit",
  "surface.messages.delete",
  "surface.reactions.list",
  "surface.reactions.listDetailed",
  "surface.reactions.add",
  "surface.reactions.remove",
]);

function isCurrentSessionScopedSurfaceCall(params: {
  callableId: string;
  input: unknown;
  sessionId?: string;
  requestClient?: string;
}): boolean {
  if (!params.callableId.startsWith("surface.")) return true;
  if (!params.sessionId) return false;
  if (!params.input || typeof params.input !== "object" || Array.isArray(params.input)) return true;

  const inputSessionId = Reflect.get(params.input, "sessionId");
  if (inputSessionId === undefined || inputSessionId === null || inputSessionId === "") return true;
  if (typeof inputSessionId !== "string") return false;
  if (params.requestClient === "native" && params.sessionId.startsWith("native:")) {
    return inputSessionId === params.sessionId || inputSessionId === params.sessionId.slice(7);
  }
  return inputSessionId === params.sessionId;
}

function isRestrictedCallableAllowed(params: {
  callableId: string;
  input?: unknown;
  ctx: RequestContext;
}): boolean {
  if (!RESTRICTED_LEVEL2_ALLOWED.has(params.callableId)) return false;
  return isCurrentSessionScopedSurfaceCall({
    callableId: params.callableId,
    input: params.input,
    sessionId: params.ctx.sessionId,
    requestClient: params.ctx.requestClient,
  });
}

function estimateJsonBytes(value: ToolJsonObject): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export type ToolServerOptions = {
  tools?: ServerTool[];
  pluginManager?: ToolPluginManagerLike;
  app?: Elysia;
  logger?: Logger;
  toolCallTimeouts?: ToolCallTimeoutOptions;
  healthConfig?: ToolServerHealthConfig;
  healthProvider?: (options?: {
    includeMemoryDiagnostics?: boolean;
  }) => ToolServerHealthProviderResult | Promise<ToolServerHealthProviderResult>;
  activeLevel1WorkProvider?: () => readonly ToolServerActiveLevel1Work[];
  onUnhealthy?: (snapshot: ToolServerHealthSnapshot) => void | Promise<void>;
  getConfig?: () => Promise<CoreConfig>;
  requestMessageCache?: {
    get(requestId: string): readonly unknown[] | undefined;
    getOrigin?(requestId: string): AuthenticatedRequestOrigin | undefined;
  };
  canonicalWorkspaceRoot?: string;
  operatorTokenSha256?: string;
  authorizeControlRequest?: (input: {
    requestId: string;
    token: string;
    sessionId: string;
    platform: string;
    now: number;
  }) => {
    kind: "primary" | "heartbeat";
    principal: SurfacePrincipal | null;
    authenticatedOrigin: AuthenticatedSurfaceOrigin | null;
    allowedCallables: readonly string[] | null;
    profile: string;
    canonicalCwd: string;
    safetyMode: SafetyMode;
  } | null;
  resolveServerSafetyMode?: (context: RequestContext) => Promise<SafetyMode>;
  reportFatalToolCallDefect?: (defect: FatalToolCallDefect) => void;
};

const DEFAULT_TOOL_CALL_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_RELOAD_WAIT_MS = 5 * 60 * 1000;
const SERVER_OWNED_RELOAD_CALLABLE_ID = "onboarding.reload_tools";
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

function adaptResultToHost<T, E>(result: ResultType<T, E>, toError: (error: E) => unknown): T {
  return result.match<() => T>({
    ok: (value) => () => value,
    err: (error) => () => {
      throw toError(error);
    },
  })();
}

function validateToolServerOptions(
  options: ToolServerOptions,
): ResultType<string | undefined, ToolServerOptionsInvalid> {
  const operatorTokenSha256 = options.operatorTokenSha256?.trim().toLowerCase();
  if (!operatorTokenSha256 || /^[0-9a-f]{64}$/u.test(operatorTokenSha256)) {
    return Result.ok(operatorTokenSha256);
  }
  return Result.err(
    new ToolServerOptionsInvalid({
      message: "operatorTokenSha256 must be a SHA-256 hex digest",
    }),
  );
}

function adaptToolServerOptionsResultToHost(
  result: ResultType<string | undefined, ToolServerOptionsInvalid>,
): string | undefined {
  return adaptResultToHost(result, (error) => new Error(error.message));
}

function adaptToolAuthenticationResultToElysia(
  result: ResultType<AuthenticatedToolRequest, ToolRequestAuthenticationError>,
): AuthenticatedToolRequest {
  return adaptResultToHost(result, (error) =>
    Object.assign(new Error(error.message), { status: 403 }),
  );
}

function adaptToolRequestHeadersResultToElysia(
  result: ResultType<ToolRequestHeaders, ToolRequestHeadersInvalid>,
): ToolRequestHeaders {
  return adaptResultToHost(result, (error) => new Error(error.message));
}

function adaptSafetyModeResultToElysia(
  result: ResultType<SafetyMode, ToolSafetyModeResolutionError>,
): SafetyMode {
  return adaptResultToHost(result, (error) => new Error(error.message));
}

function adaptToolRouteResultToElysia<TValue>(
  result: ResultType<TValue, ToolRouteNotFound>,
): TValue {
  return adaptResultToHost(result, (error) => new NotFoundError(error.message));
}

function adaptPluginLifecycleResultToHost(
  operation: string,
  result: ResultType<void, ToolPluginManagerError | ToolPluginCleanupError>,
): void {
  adaptResultToHost(result, (error) => {
    const formatted = formatTaggedErrorForLog(error);
    return new Error(`Tool plugin ${operation} failed: ${formatted.errorMessage}`);
  });
}

function adaptPanicToToolServerHost(panic: Panic): never {
  throw panic;
}

function projectUnhandledRejectionReason(reason: unknown): string {
  return opaquePluginExceptionMessage(reason);
}

function createDeadlineSignal(timeoutMs: number): {
  signal: AbortSignal;
  cancel(): void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`tool call exceeded deadline (${timeoutMs}ms)`));
  }, timeoutMs);
  timer.unref?.();

  return {
    signal: controller.signal,
    cancel() {
      clearTimeout(timer);
    },
  };
}

function countLoadedExternalPlugins(statuses: readonly ToolPluginStatus[] | undefined): number {
  if (!statuses) return 0;
  return statuses.filter((status) => status.source === "external" && status.state === "loaded")
    .length;
}

const TOOL_CALL_OUTPUT_CONTRACT_DEFECT_MESSAGE =
  "Plugin tool output violated the JSON wire contract";

export function normalizeSuccessfulToolValue(
  value: unknown,
): ResultType<ToolJsonValue, ToolPayloadInvalid> {
  let containsNonFiniteNumber = false;
  const normalized = Result.try({
    try: () => {
      const serialized = JSON.stringify(value, (_key, nested: unknown) => {
        if (typeof nested === "number" && !Number.isFinite(nested)) {
          containsNonFiniteNumber = true;
        }
        return nested;
      });
      if (serialized === undefined || containsNonFiniteNumber) {
        return { kind: "invalid" as const };
      }
      const parsed: unknown = JSON.parse(serialized);
      const decoded = toolJsonValueSchema.safeParse(parsed);
      return decoded.success
        ? { kind: "valid" as const, value: decoded.data }
        : { kind: "invalid" as const };
    },
    catch: (cause) => ({ restoreCause: () => cause }),
  });
  const settlement = normalized.match<
    | {
        readonly kind: "normalized";
        readonly outcome:
          | { readonly kind: "valid"; readonly value: ToolJsonValue }
          | { readonly kind: "invalid" };
      }
    | { readonly kind: "serialization-failed"; readonly restoreCause: () => unknown }
  >({
    ok: (outcome) => ({ kind: "normalized", outcome }),
    err: ({ restoreCause }) => ({ kind: "serialization-failed", restoreCause }),
  });
  if (settlement.kind === "serialization-failed") {
    const classified = Result.try({
      try: () => {
        const cause = settlement.restoreCause();
        return isPluginPanic(cause)
          ? ({ kind: "panic", panic: cause } as const)
          : ({ kind: "ordinary" } as const);
      },
      catch: () => ({ kind: "ordinary" }) as const,
    }).match<{ readonly kind: "panic"; readonly panic: Panic } | { readonly kind: "ordinary" }>({
      ok: (outcome) => outcome,
      err: () => ({ kind: "ordinary" }) as const,
    });
    if (classified.kind === "panic") {
      return adaptPanicToToolServerHost(classified.panic);
    }
    return Result.err(
      new ToolPayloadInvalid({ message: TOOL_CALL_OUTPUT_CONTRACT_DEFECT_MESSAGE }),
    );
  }
  const outcome = settlement.outcome;
  return outcome.kind === "valid"
    ? Result.ok(outcome.value)
    : Result.err(new ToolPayloadInvalid({ message: TOOL_CALL_OUTPUT_CONTRACT_DEFECT_MESSAGE }));
}

function signalFatalToolCallDefectToProcess(defect: FatalToolCallDefect): void {
  queueMicrotask(() => {
    throw defect;
  });
}

type ToolCallDefect = { readonly panic: boolean; readonly message: string };

function projectToolCallDefect(reason: unknown): ToolCallDefect {
  return { panic: isPluginPanic(reason), message: opaquePluginExceptionMessage(reason) };
}

async function containToolCallDefect(
  promise: Promise<ServerToolResult>,
  report: (defect: ToolCallDefect) => void,
  failure: ServerToolFailure,
): Promise<ServerToolResult> {
  const captured = await Result.tryPromise({
    try: () => promise,
    catch: captureError,
  });
  return captured.match<() => ServerToolResult>({
    ok: (result) => () => result,
    err:
      ({ cause }) =>
      () => {
        Result.try({ try: () => report(projectToolCallDefect(cause)), catch: captureError });
        return Result.err(failure);
      },
  })();
}

export function createToolServer(options: ToolServerOptions) {
  const operatorTokenSha256 = adaptToolServerOptionsResultToHost(
    validateToolServerOptions(options),
  );
  const logger =
    options.logger ??
    createLogger({
      module: "tool-server",
    });

  const staticTools = options.tools ?? [];
  const serverStartedAt = Date.now();
  const buildInfo = getBuildInfo({ cwd: MODULE_DIR });
  const reportFatalToolCallDefect =
    options.reportFatalToolCallDefect ?? signalFatalToolCallDefectToProcess;

  let callMapping = new Map<string, ServerTool>();
  let level2ContributionMapping = new Map<string, Level2ContributionInfo>();
  let toolCatalog: ServerToolListResult = [];
  let mappedTools: readonly ServerTool[] = [];
  let toolReloadBarrier: Promise<void> | null = null;
  let activeToolCallLeases = 0;
  let toolCallsDrained: ReturnType<typeof Promise.withResolvers<void>> | null = null;
  const healthState = createToolServerHealthState({
    logger,
    listeningProbe: probeUnixServer,
    pluginManager: options.pluginManager,
    externalHealthProvider: options.healthProvider,
    activeLevel1WorkProvider: options.activeLevel1WorkProvider,
    onUnhealthy: options.onUnhealthy,
    reportFatalDefect: reportFatalToolCallDefect,
    ...options.healthConfig,
  });

  function logPluginError(
    operation: string,
    error: ToolPluginManagerError | ToolPluginCleanupError,
    context: Readonly<Record<string, unknown>> = {},
  ): void {
    logger.error(
      "tool plugin operation failed",
      toolServerTaggedErrorLogProjection(error, { operation, ...context }),
    );
  }

  async function requirePluginLifecycle(
    operation: "init" | "reload",
    run: () => Promise<Result<void, ToolPluginManagerError>>,
  ): Promise<ResultType<void, ToolPluginManagerError>> {
    const result = await run();
    return result.match<() => ResultType<void, ToolPluginManagerError>>({
      ok: () => () => result,
      err: (error) => () => {
        logPluginError(operation, error);
        return error._tag === "ToolPluginReloadCommittedCleanupError" ? Result.ok() : result;
      },
    })();
  }

  function contributionForTool(tool: ServerTool): Level2ContributionInfo {
    return (
      options.pluginManager?.getLevel2ContributionInfo?.().get(tool) ?? {
        pluginId: `static:${toolId(tool)}`,
        source: "builtin",
      }
    );
  }

  function toolId(tool: ServerTool): string {
    return options.pluginManager?.getLevel2Capabilities?.().get(tool)?.id ?? tool.id;
  }

  async function listTool(tool: ServerTool) {
    const contribution = contributionForTool(tool);
    return invokeLevel2List({
      pluginId: contribution.pluginId,
      source: contribution.source,
      tool,
      capability: options.pluginManager?.getLevel2Capabilities?.().get(tool),
    });
  }

  async function runStaticToolLifecycle(
    operation: "level2.init" | "level2.destroy",
  ): Promise<void> {
    const settledResults = await Promise.allSettled(
      staticTools.map((tool) => {
        const contribution = contributionForTool(tool);
        const params = {
          pluginId: contribution.pluginId,
          source: contribution.source,
          tool,
          capability: options.pluginManager?.getLevel2Capabilities?.().get(tool),
        };
        return operation === "level2.init" ? invokeLevel2Init(params) : invokeLevel2Destroy(params);
      }),
    );
    let panic: Panic | undefined;
    for (const settled of settledResults) {
      if (settled.status === "rejected") {
        if (!isPluginPanic(settled.reason)) {
          return adaptPanicToToolServerHost(
            new Panic({
              message: `Unexpected ${operation} cleanup rejection`,
              cause: settled.reason,
            }),
          );
        }
        if (panic === undefined) panic = settled.reason;
      } else {
        settled.value.match<() => void>({
          ok: () => () => undefined,
          err: (error) => () => logPluginError(operation, error),
        })();
      }
    }
    if (panic) return adaptPanicToToolServerHost(panic);
  }

  async function getActiveTools(): Promise<readonly ServerTool[]> {
    const pluginManager = options.pluginManager;
    if (pluginManager) return pluginManager.getLevel2Tools();
    return staticTools;
  }

  async function acquireToolCallLease() {
    while (toolReloadBarrier) await toolReloadBarrier;
    const generation = options.pluginManager?.acquireGeneration?.();
    activeToolCallLeases++;
    let transferred = false;
    let released = false;
    let blocksReload = true;
    let reloadWaitTimer: ReturnType<typeof setTimeout> | undefined;
    const stopBlockingReload = () => {
      if (!blocksReload) return;
      blocksReload = false;
      clearTimeout(reloadWaitTimer);
      activeToolCallLeases--;
      if (activeToolCallLeases === 0 && toolCallsDrained) {
        const drained = toolCallsDrained;
        toolCallsDrained = null;
        drained.resolve();
      }
    };
    const release = async () => {
      if (released) return;
      released = true;
      stopBlockingReload();
      const cleanup = await generation?.release();
      cleanup?.match({
        ok: () => undefined,
        err: (error) => logPluginError("generation.release", error),
      });
    };
    return {
      transfer() {
        transferred = true;
      },
      // A reload holds back every new call while it waits, so a long invocation must not hold it.
      // Without a generation, a reload would destroy the tool under a call that still works.
      limitReloadWait() {
        if (!generation) return;
        reloadWaitTimer = setTimeout(stopBlockingReload, MAX_RELOAD_WAIT_MS);
        reloadWaitTimer.unref?.();
      },
      // A timed-out call may never settle. It keeps its plugin generation but must not hold reloads.
      abandon: stopBlockingReload,
      release,
      async [Symbol.asyncDispose]() {
        if (!transferred) await release();
      },
    };
  }

  async function acquireToolReloadLease() {
    while (toolReloadBarrier) await toolReloadBarrier;
    const completed = Promise.withResolvers<void>();
    toolReloadBarrier = completed.promise;
    if (activeToolCallLeases > 0) {
      toolCallsDrained = Promise.withResolvers<void>();
      await toolCallsDrained.promise;
    }
    return {
      [Symbol.dispose]() {
        if (toolReloadBarrier === completed.promise) toolReloadBarrier = null;
        completed.resolve();
      },
    };
  }

  async function refreshToolMapping() {
    const nextCallMapping = new Map<string, ServerTool>();
    const nextContributionMapping = new Map<string, Level2ContributionInfo>();
    const nextToolCatalog: ServerToolListResult = [];
    const activeTools = await getActiveTools();
    const contributionByTool = options.pluginManager?.getLevel2ContributionInfo?.();
    for (const tool of activeTools) {
      const listed = await listTool(tool);
      if (listed.isErr()) {
        logPluginError("level2.list", listed.error, { toolId: toolId(tool) });
        continue;
      }
      const entries = listed.value;
      nextToolCatalog.push(...entries);
      for (const { callableId } of entries) {
        nextCallMapping.set(callableId, tool);
        const contribution = contributionByTool?.get(tool);
        if (contribution) nextContributionMapping.set(callableId, contribution);
      }
    }
    callMapping = nextCallMapping;
    level2ContributionMapping = nextContributionMapping;
    toolCatalog = nextToolCatalog;
    mappedTools = activeTools;
  }

  async function activeToolsChanged(): Promise<boolean> {
    const activeTools = await getActiveTools();
    return (
      activeTools.length !== mappedTools.length ||
      activeTools.some((tool, index) => tool !== mappedTools[index])
    );
  }

  async function captureSafetyModeProvider<TValue extends SafetyMode | CoreConfig>(
    ctx: RequestContext,
    source: "server-provider" | "config",
    provider: () => Promise<TValue>,
  ): Promise<ResultType<TValue, ToolSafetyModeResolutionError>> {
    const captured = await Result.tryPromise({
      try: provider,
      catch: captureError,
    });
    return captured.match<() => ResultType<TValue, ToolSafetyModeResolutionError>>({
      ok: (value) => () => Result.ok(value),
      err:
        ({ cause }) =>
        () => {
          if (isPanic(cause)) return adaptPanicToToolServerHost(cause);
          return Result.err(
            new ToolSafetyModeResolutionError({
              source,
              sessionId: ctx.sessionId,
              cause: safePluginExceptionCause(cause),
              message: opaquePluginExceptionMessage(cause),
            }),
          );
        },
    })();
  }

  function captureAuthenticationOperation<TValue>(
    run: () => TValue,
  ): Promise<ResultType<Awaited<TValue>, ToolRequestAuthenticationError>> {
    return capture();

    async function capture(): Promise<ResultType<Awaited<TValue>, ToolRequestAuthenticationError>> {
      const captured = await Result.tryPromise({
        try: () => Promise.resolve(run()),
        catch: captureError,
      });
      return captured.match<() => ResultType<Awaited<TValue>, ToolRequestAuthenticationError>>({
        ok: (value) => () => Result.ok(value),
        err:
          ({ cause }) =>
          () => {
            if (isPanic(cause)) return adaptPanicToToolServerHost(cause);
            return Result.err(
              new ToolRequestAuthenticationError({
                cause: safePluginExceptionCause(cause),
                message: opaquePluginExceptionMessage(cause),
              }),
            );
          },
      })();
    }
  }

  async function resolveSafetyMode(
    ctx: RequestContext,
    getConfig = options.getConfig,
  ): Promise<ResultType<SafetyMode, ToolSafetyModeResolutionError>> {
    if (ctx.operator) return Result.ok("trusted");
    if (ctx.controlPolicy) return Result.ok(ctx.safetyMode ?? "restricted");
    if (ctx.safetyMode === "restricted") return Result.ok("restricted");
    if (!ctx.serverOwnedRequest) return Result.ok("restricted");
    let assertedSafetyMode: SafetyMode = "restricted";
    if (ctx.requestClient === "discord") {
      const serverSafetyModeProvider = options.resolveServerSafetyMode;
      if (serverSafetyModeProvider) {
        const resolved = await captureSafetyModeProvider(ctx, "server-provider", () =>
          serverSafetyModeProvider(ctx),
        );
        const resolvedValue = resolved.match({ ok: (value) => value, err: () => null });
        if (!resolvedValue) return resolved;
        assertedSafetyMode = resolvedValue;
      } else {
        const sessionId = ctx.sessionId;
        if (!sessionId || !getConfig) return Result.ok("restricted");
        const loaded = await captureSafetyModeProvider(ctx, "config", getConfig);
        const loadedValue = loaded.match({ ok: (value) => value, err: () => null });
        if (!loadedValue) return loaded.map(() => "restricted");
        assertedSafetyMode = resolveSessionSafetyMode(loadedValue, sessionId);
      }
    }
    return Result.ok(
      resolveAuthenticatedRequestSafetyMode({
        projection: {
          requestClient: ctx.requestClient ?? "unknown",
          source: "external",
          verifiedIngress: ctx.serverOwnedRequest,
        },
        assertedSafetyMode,
        correlatedAuthority: true,
      }),
    );
  }

  function resolveSafetyModeFailClosed(
    result: ResultType<SafetyMode, ToolSafetyModeResolutionError>,
  ): SafetyMode {
    return result.match<() => SafetyMode>({
      ok: (value) => () => value,
      err: (error) => () => {
        if (error.source === "server-provider") return adaptSafetyModeResultToElysia(result);
        logger.warn(
          "failed to resolve tool request safety mode",
          toolServerTaggedErrorLogProjection(error),
        );
        return "restricted";
      },
    })();
  }

  async function listToolsForContext(ctx: RequestContext) {
    let configPromise: Promise<CoreConfig> | undefined;
    const getConfig = options.getConfig;
    const loadConfig = getConfig ? () => (configPromise ??= getConfig()) : undefined;
    const safetyMode = resolveSafetyModeFailClosed(await resolveSafetyMode(ctx, loadConfig));

    const config = ctx.subagentProfile && loadConfig ? await loadConfig() : undefined;
    const visible: Array<{
      callableId: string;
      name: string;
      description: string;
      shortInput: string[];
      primaryPositional?: import("@stanley2058/lilac-plugin-runtime").ServerToolPrimaryPositional;
      hidden?: boolean;
    }> = [];
    for (const entry of toolCatalog) {
      if (!isCallableAllowedForControlCapability(entry.callableId, ctx)) continue;
      if (!(await isCallableAllowedForNativeProfile(entry.callableId, ctx, config))) continue;
      if (
        safetyMode === "restricted" &&
        !isRestrictedCallableAllowed({ callableId: entry.callableId, ctx })
      ) {
        continue;
      }
      visible.push({
        callableId: entry.callableId,
        name: entry.name,
        description: entry.description,
        shortInput: entry.shortInput,
        primaryPositional: entry.primaryPositional,
        hidden: entry.hidden,
      });
    }
    return { tools: visible };
  }

  async function isCallableAllowedForNativeProfile(
    callableId: string,
    ctx: RequestContext,
    config?: Awaited<ReturnType<NonNullable<typeof options.getConfig>>>,
  ): Promise<boolean> {
    if (!ctx.subagentProfile) return true;
    if (!options.getConfig) return options.pluginManager === undefined;
    const contribution = level2ContributionMapping.get(callableId);
    if (!contribution) return false;
    return isLevel2ContributionAllowedForNativeProfile({
      config: config ?? (await options.getConfig()),
      profileName: ctx.subagentProfile,
      pluginId: contribution.pluginId,
      callableId,
    });
  }

  function isCallableAllowedForControlCapability(callableId: string, ctx: RequestContext): boolean {
    if (ctx.controlPolicy?.kind !== "heartbeat") return true;
    return ctx.controlPolicy.allowedCallables?.includes(callableId) === true;
  }

  async function authenticateContext(
    headers: ToolRequestHeaders,
  ): Promise<ResultType<AuthenticatedToolRequest, ToolRequestAuthenticationError>> {
    const operatorToken = headers.operatorToken;
    if (operatorToken) {
      if (!operatorTokenSha256) {
        return Result.err(
          new ToolRequestAuthenticationError({ message: "Operator access is unavailable" }),
        );
      }
      const suppliedHash = createHash("sha256").update(operatorToken).digest();
      const expectedHash = Buffer.from(operatorTokenSha256, "hex");
      if (!timingSafeEqual(suppliedHash, expectedHash)) {
        return Result.err(
          new ToolRequestAuthenticationError({ message: "Operator token is invalid" }),
        );
      }
      if (!options.canonicalWorkspaceRoot) {
        return Result.err(
          new ToolRequestAuthenticationError({
            message: "Operator access requires a canonical workspace root",
          }),
        );
      }
      const operatorContext: RequestContext = {
        requestId: headers.requestId,
        toolCallId: headers.toolCallId,
        cwd: options.canonicalWorkspaceRoot,
        safetyMode: "trusted",
        serverOwnedRequest: true,
        operator: true,
      };
      bindRequestInvocationCwd(operatorContext, headers.cwd);
      return Result.ok({ context: operatorContext, messages: undefined });
    }
    const context = parseRequestContext(headers);
    bindRequestInvocationCwd(context, context.cwd);
    const cachedMessages = await captureAuthenticationOperation(() =>
      authenticateRequestContext(context, options.requestMessageCache),
    );
    if (cachedMessages.isErr()) return Result.err(cachedMessages.error);
    const messages = cachedMessages.value;
    if (options.authorizeControlRequest) {
      const authorizeControlRequest = options.authorizeControlRequest;
      if (
        !context.controlCapability ||
        !context.requestId ||
        !context.sessionId ||
        !context.requestClient ||
        !context.cwd
      ) {
        return Result.err(
          new ToolRequestAuthenticationError({
            message: "Level-2 tools require an active server-issued request capability",
          }),
        );
      }
      const requestId = context.requestId;
      const controlCapability = context.controlCapability;
      const sessionId = context.sessionId;
      const requestClient = context.requestClient;
      const authorization = await captureAuthenticationOperation(() =>
        authorizeControlRequest({
          requestId,
          token: controlCapability,
          sessionId,
          platform: requestClient,
          now: Date.now(),
        }),
      );
      if (authorization.isErr()) return Result.err(authorization.error);
      const authorized = authorization.value;
      if (!authorized) {
        return Result.err(
          new ToolRequestAuthenticationError({
            message: "Request control capability is invalid or expired",
          }),
        );
      }
      const cachedOrigin = options.requestMessageCache?.getOrigin?.(requestId);
      if (authorized.kind === "heartbeat") {
        if (authorized.authenticatedOrigin !== null || authorized.principal !== null) {
          return Result.err(
            new ToolRequestAuthenticationError({
              message: "Heartbeat capability must remain principal-less",
            }),
          );
        }
        context.serverOwnedRequest = true;
        context.cwd = authorized.canonicalCwd;
        context.safetyMode = "trusted";
        context.controlPolicy = {
          kind: authorized.kind,
          allowedCallables: authorized.allowedCallables,
        };
        context.subagentProfile = authorized.profile === "primary" ? undefined : authorized.profile;
        delete context.requestInitiator;
        delete context.requestInitiatorSessionId;
        delete context.currentTurnUserId;
        return Result.ok({ context, messages });
      }
      if (!cachedOrigin) {
        return Result.err(
          new ToolRequestAuthenticationError({
            message: "Request control capability requires a live cached request projection",
          }),
        );
      }
      if (cachedOrigin.requestClient !== requestClient || cachedOrigin.sessionId !== sessionId) {
        return Result.err(
          new ToolRequestAuthenticationError({
            message: "Request control capability route conflicts with cached request projection",
          }),
        );
      }
      const cachedAuthenticatedOrigin = cachedOrigin?.authenticatedOrigin ?? null;
      const authorizedOrigin = authorized.authenticatedOrigin;
      const originsMatch =
        cachedAuthenticatedOrigin === null
          ? authorizedOrigin === null
          : authorizedOrigin !== null &&
            cachedAuthenticatedOrigin.platform === authorizedOrigin.platform &&
            cachedAuthenticatedOrigin.userId === authorizedOrigin.userId &&
            cachedAuthenticatedOrigin.sessionRef.platform ===
              authorizedOrigin.sessionRef.platform &&
            cachedAuthenticatedOrigin.sessionRef.channelId ===
              authorizedOrigin.sessionRef.channelId;
      const capabilityIdentityValid =
        (authorizedOrigin === null && authorized.principal === null) ||
        (authorizedOrigin !== null &&
          authorized.principal !== null &&
          authorizedOrigin.platform === authorized.principal.platform &&
          authorizedOrigin.userId === authorized.principal.userId);
      if (!originsMatch || !capabilityIdentityValid) {
        return Result.err(
          new ToolRequestAuthenticationError({
            message: "Request control capability identity conflicts with cached request origin",
          }),
        );
      }
      context.serverOwnedRequest = cachedOrigin.verifiedIngress;
      context.cwd = authorized.canonicalCwd;
      context.safetyMode = authorized.safetyMode;
      context.controlPolicy = {
        kind: authorized.kind,
        allowedCallables: authorized.allowedCallables,
      };
      context.subagentProfile = authorized.profile === "primary" ? undefined : authorized.profile;
      delete context.requestInitiator;
      delete context.requestInitiatorSessionId;
      if (authorizedOrigin && authorized.principal) {
        context.requestInitiator = authorized.principal;
        context.requestInitiatorSessionId = authorizedOrigin.sessionRef.channelId;
      }
    }
    return Result.ok({ context, messages });
  }

  function lookupTool(callableId: string): ResultType<ServerTool, ToolRouteNotFound> {
    const tool = callMapping.get(callableId);
    if (tool) return Result.ok(tool);
    return Result.err(
      new ToolRouteNotFound({
        callableId,
        message: `Unknown callable ID '${callableId}'`,
      }),
    );
  }

  async function lookupHelpTool(params: {
    readonly callableId: string;
    readonly context: RequestContext;
    readonly safetyMode: SafetyMode;
  }): Promise<ResultType<ServerTool, ToolRouteNotFound>> {
    if (
      !isCallableAllowedForControlCapability(params.callableId, params.context) ||
      !(await isCallableAllowedForNativeProfile(params.callableId, params.context)) ||
      (params.safetyMode === "restricted" &&
        !isRestrictedCallableAllowed({ callableId: params.callableId, ctx: params.context }))
    ) {
      return Result.err(
        new ToolRouteNotFound({
          callableId: params.callableId,
          message: `Unknown callable ID '${params.callableId}'`,
        }),
      );
    }
    return lookupTool(params.callableId);
  }

  const app = options.app ?? new Elysia();

  app.onError(({ code, error }) => {
    logger.error("tool-server error", { code, ...frameworkErrorLogProjection(error) });
  });

  async function healthResponse(
    headers: Record<string, string | undefined>,
  ): Promise<ToolServerHealthSnapshot | Pick<ToolServerHealthSnapshot, "ok" | "live" | "ready">> {
    const snapshot = await healthState.getSnapshot();
    const decodedHeaders = decodeToolRequestHeaders(headers);
    if (decodedHeaders.isErr()) return projectPublicHealth(snapshot);
    if (!decodedHeaders.value.operatorToken) return projectPublicHealth(snapshot);
    const authenticated = await authenticateContext(decodedHeaders.value);
    return authenticated.match({
      ok: ({ context }) => (context.operator ? snapshot : projectPublicHealth(snapshot)),
      err: () => projectPublicHealth(snapshot),
    });
  }

  for (const path of ["/health", "/healthz"]) {
    app.get(path, async ({ set, headers }) => {
      const health = await healthResponse(headers);
      if (!health.live) set.status = 503;
      return health;
    });
  }

  app.get("/readyz", async ({ set, headers }) => {
    const health = await healthResponse(headers);
    if (!health.ready) set.status = 503;
    return health;
  });

  app.get(
    "/versionz",
    async () => {
      const loadedExternalPlugins = countLoadedExternalPlugins(
        options.pluginManager?.getStatuses?.(),
      );

      return {
        ok: true as const,
        version: buildInfo.version,
        commit: buildInfo.commit,
        dirty: buildInfo.dirty,
        builtAt: buildInfo.builtAt,
        plugins: {
          loadedExternal: loadedExternalPlugins,
        },
        startedAt: serverStartedAt,
        pid: process.pid,
      };
    },
    {
      response: BridgeVersionResponse,
    },
  );

  app.get(
    "/list",
    async ({ headers }) => {
      await using _toolCatalogLease = await acquireToolCallLease();
      const decodedHeaders = adaptToolRequestHeadersResultToElysia(
        decodeToolRequestHeaders(headers),
      );
      const { context } = adaptToolAuthenticationResultToElysia(
        await authenticateContext(decodedHeaders),
      );
      return await listToolsForContext(context);
    },
    {
      response: BridgeListResponse,
    },
  );

  async function reloadToolGeneration(): Promise<void> {
    if (options.pluginManager) {
      const pluginManager = options.pluginManager;
      adaptPluginLifecycleResultToHost(
        "reload",
        await requirePluginLifecycle("reload", () => pluginManager.reload()),
      );
      return;
    }
    await runStaticToolLifecycle("level2.destroy");
    await runStaticToolLifecycle("level2.init");
  }

  async function reloadTools(): Promise<void> {
    using _reloadLease = await acquireToolReloadLease();
    const reloaded = await Result.tryPromise({ try: reloadToolGeneration, catch: captureError });
    // A reload can install the new generation and then fail its cleanup, so routing must follow it.
    const committed = reloaded.match({ ok: () => true, err: () => false });
    if (committed || (await activeToolsChanged())) await refreshToolMapping();
    adaptResultToHost(reloaded, ({ cause }) => cause);
  }

  async function completeServerOwnedPostCall(
    callableId: string,
    result: ServerToolResult,
  ): Promise<ServerToolResult> {
    if (callableId !== SERVER_OWNED_RELOAD_CALLABLE_ID) return result;
    const shouldReload = result.match({ ok: () => true, err: () => false });
    if (!shouldReload) return result;

    const reloaded = await Result.tryPromise({
      try: reloadTools,
      catch: captureError,
    });
    return reloaded.match<() => ServerToolResult>({
      ok: () => () => result,
      err:
        ({ cause }) =>
        () => {
          if (isPanic(cause)) return adaptPanicToToolServerHost(cause);
          return Result.err(
            serverToolFailure({
              kind: "unavailable",
              code: "onboarding_unavailable",
              message: "Tool reload failed",
              retryable: true,
            }),
          );
        },
    })();
  }

  app.post("/reload", async ({ headers }) => {
    const decodedHeaders = adaptToolRequestHeadersResultToElysia(decodeToolRequestHeaders(headers));
    const authenticated = await authenticateContext(decodedHeaders);
    adaptToolAuthenticationResultToElysia(
      authenticated.andThen((request) =>
        request.context.operator
          ? Result.ok(request)
          : Result.err(
              new ToolRequestAuthenticationError({ message: "Reload requires operator access" }),
            ),
      ),
    );
    await reloadTools();
    return { ok: true as const };
  });

  app.get("/help/:callableId", async ({ params, headers }) => {
    await using _toolCatalogLease = await acquireToolCallLease();
    const decodedHeaders = adaptToolRequestHeadersResultToElysia(decodeToolRequestHeaders(headers));
    const { context: ctx } = adaptToolAuthenticationResultToElysia(
      await authenticateContext(decodedHeaders),
    );
    const safetyMode = resolveSafetyModeFailClosed(await resolveSafetyMode(ctx));
    adaptToolRouteResultToElysia(
      await lookupHelpTool({ callableId: params.callableId, context: ctx, safetyMode }),
    );
    const output = toolCatalog.find(
      (entry: Awaited<ReturnType<ServerTool["list"]>>[number]) =>
        entry.callableId === params.callableId,
    );
    if (!output) {
      return adaptToolRouteResultToElysia(
        Result.err(
          new ToolRouteNotFound({
            callableId: params.callableId,
            message: `Unknown callable ID '${params.callableId}'`,
          }),
        ),
      );
    }
    return output;
  });

  app.post(
    "/call",
    async ({ body, request, headers }) => {
      await using toolCallLease = await acquireToolCallLease();
      const startedAt = Date.now();

      const toolResult = lookupTool(body.callableId);
      const tool = toolResult.match({ ok: (value) => value, err: () => null });
      if (!tool) {
        return {
          status: "error" as const,
          error: serverToolFailure({
            kind: "not_found",
            code: "unknown_callable",
            message: `Unknown callable ID '${body.callableId}'`,
            retryable: false,
          }),
        };
      }

      const decodedHeaders = decodeToolRequestHeaders(headers);
      if (decodedHeaders.isErr()) {
        return {
          status: "error" as const,
          error: serverToolFailure({
            kind: "usage",
            code: "invalid_headers",
            message: decodedHeaders.error.message,
            retryable: false,
          }),
        };
      }
      const decodedHeaderValues = decodedHeaders.value;
      const authenticated = await authenticateContext(decodedHeaderValues ?? {});
      if (authenticated.isErr()) {
        return {
          status: "error" as const,
          error: serverToolFailure({
            kind: "denied",
            code: "authentication_failed",
            message: authenticated.error.message,
            retryable: false,
          }),
        };
      }
      const authenticatedRequest = authenticated.value;
      const { context: ctx, messages } = authenticatedRequest ?? {
        context: {},
        messages: undefined,
      };
      const decodedInput = decodeToolPayload(body.input);
      if (decodedInput.isErr()) {
        return {
          status: "error" as const,
          error: serverToolFailure({
            kind: "usage",
            code: "invalid_input",
            message: decodedInput.error.message,
            retryable: false,
          }),
        };
      }
      const input = decodedInput.value ?? {};
      const safetyModeResult = await resolveSafetyMode(ctx);
      const safetyModeOutcome = safetyModeResult.match<
        { readonly safetyMode: SafetyMode } | { readonly error: ToolSafetyModeResolutionError }
      >({
        ok: (value) => ({ safetyMode: value }),
        err: (error) => ({ error }),
      });
      let safetyMode: SafetyMode;
      if ("error" in safetyModeOutcome) {
        if (safetyModeOutcome.error.source === "server-provider") {
          logger.error(
            "failed to resolve tool request safety mode",
            toolServerTaggedErrorLogProjection(safetyModeOutcome.error),
          );
          return {
            status: "error" as const,
            error: serverToolFailure({
              kind: "internal",
              code: "safety_mode_resolution_failed",
              message: "Internal tool server failure",
              retryable: false,
            }),
          };
        }
        logger.warn(
          "failed to resolve tool request safety mode",
          toolServerTaggedErrorLogProjection(safetyModeOutcome.error),
        );
        safetyMode = "restricted";
      } else {
        safetyMode = safetyModeOutcome.safetyMode;
      }
      ctx.safetyMode = safetyMode;
      if (
        ctx.controlPolicy?.kind === "heartbeat" &&
        body.callableId === "surface.messages.send" &&
        isRecord(input) &&
        ["paths", "filenames", "mimeTypes"].some((key) => input[key] !== undefined)
      ) {
        return {
          status: "error" as const,
          error: serverToolFailure({
            kind: "denied",
            code: "heartbeat_attachments_denied",
            message: "Heartbeat surface messages are text-only and cannot include attachments",
            retryable: false,
          }),
        };
      }
      if (!isCallableAllowedForControlCapability(body.callableId, ctx)) {
        return {
          status: "error" as const,
          error: serverToolFailure({
            kind: "denied",
            code: "capability_denied",
            message: `Tool '${body.callableId}' is outside the internal request capability`,
            retryable: false,
          }),
        };
      }
      if (!(await isCallableAllowedForNativeProfile(body.callableId, ctx))) {
        return {
          status: "error" as const,
          error: serverToolFailure({
            kind: "denied",
            code: "profile_denied",
            message: `Tool '${body.callableId}' is not enabled for this subagent profile`,
            retryable: false,
          }),
        };
      }
      if (
        safetyMode === "restricted" &&
        !isRestrictedCallableAllowed({ callableId: body.callableId, input, ctx })
      ) {
        return {
          status: "error" as const,
          error: serverToolFailure({
            kind: "denied",
            code: "restricted_mode_denied",
            message: `Tool '${body.callableId}' is not allowed in restricted public-session mode`,
            retryable: false,
          }),
        };
      }
      const inputBytes = estimateJsonBytes(input);
      const capturedToolId = toolId(tool);
      const contribution = contributionForTool(tool);
      const builtinCallableId = contribution.source === "builtin" ? body.callableId : undefined;
      const timeoutMs =
        (builtinCallableId === undefined
          ? undefined
          : builtinToolCallTimeoutMs(builtinCallableId)) ??
        options.toolCallTimeouts?.defaultTimeoutMs ??
        DEFAULT_TOOL_CALL_TIMEOUT_MS;
      const deadlineAt = Date.now() + timeoutMs;
      const timeoutSignal = createDeadlineSignal(timeoutMs);
      const combinedSignal = AbortSignal.any([request.signal, timeoutSignal.signal]);
      const callToken = healthState.beginToolCall({
        toolId: capturedToolId,
        callableId: body.callableId,
        deadlineAt,
        requestId: ctx.requestId,
      });

      logger.debug("tool call", {
        callableId: body.callableId,
        requestId: ctx.requestId,
        sessionId: ctx.sessionId,
        requestClient: ctx.requestClient,
        operator: ctx.operator === true,
        cwd: ctx.cwd,
        inputBytes,
        timeoutMs,
        input: safeToolInputPreview(body.callableId, input),
      });

      const toolFailureResponse = (failure: ServerToolFailure) => {
        const safeFailure =
          body.callableId === "mcp.add"
            ? serverToolFailure({
                kind: failure.kind,
                code:
                  failure.kind === "usage" && failure.code === "invalid_input"
                    ? "invalid_input"
                    : "mcp_add_failed",
                message:
                  failure.kind === "usage" && failure.code === "invalid_input"
                    ? "mcp.add input validation failed"
                    : "mcp.add failed without exposing sensitive configuration",
                retryable: failure.retryable,
              })
            : failure;
        const errorLogDetails = {
          callableId: body.callableId,
          requestId: ctx.requestId,
          sessionId: ctx.sessionId,
          requestClient: ctx.requestClient,
          inputBytes,
          durationMs: Date.now() - startedAt,
          timeoutMs,
          ok: false,
          errorKind: safeFailure.kind,
          errorCode: safeFailure.code,
          builtinCallableId,
          cancelled: combinedSignal.aborted,
        };
        if (TOOL_SERVER_FAULT_KINDS.has(safeFailure.kind)) {
          logger.error("tool.call.result", errorLogDetails);
        } else {
          logger.warn("tool.call.result", errorLogDetails);
        }
        return {
          status: "error" as const,
          error: safeFailure,
        };
      };
      const internalPluginCallFailure = serverToolFailure({
        kind: "internal",
        code: "plugin_call_failed",
        message: "Internal tool server failure",
        retryable: false,
      });

      if (!ctx.operator && (!ctx.requestId || !ctx.sessionId || !ctx.requestClient)) {
        logger.warn("tool.call.context_missing", {
          callableId: body.callableId,
          requestId: ctx.requestId,
          sessionId: ctx.sessionId,
          requestClient: ctx.requestClient,
          hasRequestId: Boolean(ctx.requestId),
          hasSessionId: Boolean(ctx.sessionId),
          hasRequestClient: Boolean(ctx.requestClient),
        });
      }

      let toolCallTimedOut = false;
      toolCallLease.limitReloadWait();
      const invocationResult = Promise.resolve()
        .then(() =>
          invokeLevel2Call({
            pluginId: contribution.pluginId,
            source: contribution.source,
            tool,
            capability: options.pluginManager?.getLevel2Capabilities?.().get(tool),
            callableId: body.callableId,
            input,
            opts: {
              signal: combinedSignal,
              context: ctx,
              messages,
            },
          }),
        )
        .then((output) => {
          return output.match<() => ServerToolResult>({
            ok: (result) => () => result,
            err: (error) => () => {
              if (body.callableId !== "mcp.add") {
                logPluginError("level2.call", error, {
                  toolId: capturedToolId,
                  callableId: body.callableId,
                });
              } else {
                logger.error("tool plugin operation failed", {
                  operation: "level2.call",
                  toolId: capturedToolId,
                  callableId: body.callableId,
                  errorTag: formatTaggedErrorForLog(error).errorTag,
                });
              }
              return Result.err(internalPluginCallFailure);
            },
          })();
        })
        .finally(() => {
          return toolCallLease.release();
        });
      toolCallLease.transfer();
      const callResult = containToolCallDefect(
        invocationResult
          .then((result) => completeServerOwnedPostCall(body.callableId, result))
          .finally(() => {
            healthState.endToolCall(callToken, {
              settled: true,
            });
          })
          .finally(() => {
            timeoutSignal.cancel();
          }),
        (defect) => {
          logger.error("tool call defect contained", {
            callableId: body.callableId,
            toolId: capturedToolId,
            requestId: ctx.requestId,
            afterTimeout: toolCallTimedOut,
            panic: defect.panic,
            errorMessage: defect.message,
          });
        },
        internalPluginCallFailure,
      );

      const timeoutResult = new Promise<"timeout">((resolve) => {
        timeoutSignal.signal.addEventListener(
          "abort",
          () => {
            toolCallTimedOut = true;
            resolve("timeout");
          },
          { once: true },
        );
      });

      const result = await Promise.race([callResult, timeoutResult]);

      if (result === "timeout") {
        toolCallLease.abandon();
        healthState.endToolCall(callToken, {
          settled: false,
          timedOut: true,
          failed: true,
          cancelled: true,
        });
        const timeoutFailure = serverToolFailure({
          kind: "timeout",
          code: "tool_timeout",
          message: `Tool call timed out after ${timeoutMs}ms. It may have taken effect, so check before you repeat it.`,
          retryable: false,
        });
        logger.error("tool.call.result", {
          callableId: body.callableId,
          requestId: ctx.requestId,
          sessionId: ctx.sessionId,
          requestClient: ctx.requestClient,
          inputBytes,
          durationMs: Date.now() - startedAt,
          ok: false,
          timeoutMs,
          timedOut: true,
          errorKind: timeoutFailure.kind,
          errorCode: timeoutFailure.code,
          builtinCallableId,
        });
        return {
          status: "error" as const,
          error: timeoutFailure,
        };
      }

      const completed: ServerToolResult = result;
      const completedOutcome = completed.match<
        | { readonly kind: "success"; readonly value: unknown }
        | { readonly kind: "failure"; readonly failure: ServerToolFailure }
      >({
        ok: (value) => ({ kind: "success", value }),
        err: (failure) => ({ kind: "failure", failure }),
      });
      if (completedOutcome.kind === "failure") {
        return toolFailureResponse(completedOutcome.failure);
      }
      const normalizedValue = normalizeSuccessfulToolValue(completedOutcome.value);
      if (normalizedValue.isErr()) {
        logger.error("tool plugin operation failed", {
          operation: "level2.call",
          toolId: capturedToolId,
          callableId: body.callableId,
          errorTag: "ToolPluginCapabilityError",
        });
        return toolFailureResponse(internalPluginCallFailure);
      }
      const outputValue = normalizedValue.value;
      logger.info("tool.call.result", {
        callableId: body.callableId,
        requestId: ctx.requestId,
        sessionId: ctx.sessionId,
        requestClient: ctx.requestClient,
        hasMessagesContext: Array.isArray(messages) && messages.length > 0,
        inputBytes,
        durationMs: Date.now() - startedAt,
        timeoutMs,
        ok: true,
      });
      return { status: "ok" as const, value: outputValue };
    },
    {
      // Elysia decodes form bodies before the handler can authenticate the caller.
      parse: "json",
      body: BridgeFnRequest,
      response: {
        200: BridgeFnResponse,
      },
    },
  );

  let started = false;
  let pendingStart: Promise<ResultType<void, Error>> | undefined;
  let unixServer: ReturnType<typeof Bun.serve> | undefined;
  let unixSocketPath: string | undefined;
  let unixSocketIdentity: UnixSocketIdentity | undefined;
  let unixSocketDirectory: string | undefined;

  async function probeUnixServer(): Promise<boolean> {
    if (!unixSocketPath) return true;
    const socketPath = unixSocketPath;
    const identity = unixSocketIdentity;
    const probe = await Result.tryPromise({
      try: async () => {
        const stat = lstatSync(socketPath);
        if (!identity || stat.dev !== identity.dev || stat.ino !== identity.ino) return false;
        const response = await fetch("http://localhost/versionz", {
          unix: socketPath,
          keepalive: false,
          signal: AbortSignal.timeout(1_000),
        });
        await response.arrayBuffer();
        return response.ok;
      },
      catch: captureError,
    });
    return probe.match({ ok: (ok) => ok, err: () => false });
  }

  function recordCleanupResult(
    label: string,
    result: ResultType<void, Error>,
  ): ToolServerCleanupFailure | undefined {
    const failure = result.match<ToolServerCleanupFailure | undefined>({
      ok: () => undefined,
      err: (cause) => ({ label, cause }),
    });
    if (!failure) return undefined;
    logger.error("tool server cleanup failed", {
      operation: failure.label,
      ...frameworkErrorLogProjection(failure.cause),
    });
    return failure;
  }

  function captureCleanupOperation(
    label: string,
    operation: () => void,
  ): ToolServerCleanupFailure | undefined {
    const result = Result.try({ try: operation, catch: captureError }).mapError(
      (error) => error.cause,
    );
    return recordCleanupResult(label, result);
  }

  function settleLifecycleFailure(
    priorFailure: Error | undefined,
    cleanupFailures: readonly ToolServerCleanupFailure[],
  ): void {
    if (priorFailure && isPanic(priorFailure)) adaptPanicToToolServerHost(priorFailure);
    for (const failure of cleanupFailures) {
      if (isPanic(failure.cause)) adaptPanicToToolServerHost(failure.cause);
    }
    if (priorFailure) adaptResultToHost(Result.err(priorFailure), (error) => error);
    const cleanupFailure = cleanupFailures[0];
    if (cleanupFailure) adaptResultToHost(Result.err(cleanupFailure.cause), (error) => error);
  }

  async function startUnixServer(socketPath: string): Promise<ResultType<void, Error>> {
    const prepared = await prepareUnixSocket(socketPath);
    return prepared.andThen(() =>
      Result.try({
        try: () => {
          // Bun.stop unlinks its bind path without checking who owns it now.
          unixSocketDirectory = mkdtempSync(join(dirname(socketPath), ".tools-"));
          const privatePath = join(unixSocketDirectory, "socket");
          unixServer = Bun.serve({ unix: privatePath, fetch: (request) => app.fetch(request) });
          chmodSync(privatePath, 0o600);
          const identity = lstatSync(privatePath);
          // Publishing with link fails if another startup has already claimed the public path.
          linkSync(privatePath, socketPath);
          unixSocketPath = socketPath;
          unixSocketIdentity = identity;
        },
        catch: captureError,
      }).mapError((error) => error.cause),
    );
  }

  function stopServers(): ToolServerCleanupFailure[] {
    const appWasStarted = started;
    const capturedUnixServer = unixServer;
    const capturedUnixSocketPath = unixSocketPath;
    const capturedIdentity = unixSocketIdentity;
    const capturedDirectory = unixSocketDirectory;
    started = false;
    unixServer = undefined;
    unixSocketPath = undefined;
    unixSocketIdentity = undefined;
    unixSocketDirectory = undefined;

    const failures: ToolServerCleanupFailure[] = [];
    if (appWasStarted) {
      const failure = captureCleanupOperation("http.stop", () => app.stop());
      if (failure) failures.push(failure);
    }
    if (capturedUnixServer) {
      const failure = captureCleanupOperation("unix.stop", () => capturedUnixServer.stop(true));
      if (failure) failures.push(failure);
    }
    if (capturedUnixSocketPath && capturedIdentity) {
      const failure = recordCleanupResult(
        "unix.remove",
        removeOwnedUnixSocket(capturedUnixSocketPath, capturedIdentity),
      );
      if (failure) failures.push(failure);
    }
    if (capturedDirectory) {
      const failure = captureCleanupOperation("unix.directory.remove", () =>
        rmdirSync(capturedDirectory),
      );
      if (failure) failures.push(failure);
    }
    return failures;
  }

  function rollbackServerStart(priorFailure: Error): void {
    const failures = stopServers();
    const markFailure = captureCleanupOperation("health.mark-not-listening", () => {
      healthState.markListening(false);
    });
    if (markFailure) failures.push(markFailure);
    const monitoringFailure = captureCleanupOperation("health.stop-monitoring", () => {
      healthState.stopMonitoring();
    });
    if (monitoringFailure) failures.push(monitoringFailure);
    settleLifecycleFailure(priorFailure, failures);
  }

  async function startServers(port: number): Promise<ResultType<void, Error>> {
    const configuredSocket = process.env.TOOL_SERVER_BACKEND_SOCKET;
    const startConfiguredUnixServer = async () =>
      configuredSocket ? startUnixServer(configuredSocket) : Result.ok(undefined);
    return (
      await Result.try({
        try: () => {
          healthState.startMonitoring();
          // The server becomes available shortly after listen.
          app.listen({ port, hostname: "127.0.0.1" });
        },
        catch: captureError,
      })
        .mapError((error) => error.cause)
        .andThenAsync(startConfiguredUnixServer)
    ).andThen(() =>
      Result.try({
        try: () => {
          healthState.markListening(true);
          logger.info(`Tool server listening on port ${app.server?.hostname}:${app.server?.port}`);
          if (unixSocketPath) logger.info(`Tool server listening on unix socket ${unixSocketPath}`);
        },
        catch: captureError,
      }).mapError((error) => error.cause),
    );
  }

  function recordUnhandledRejectionAtBoundary(reason: unknown): void {
    healthState.recordUnhandledRejection(projectUnhandledRejectionReason(reason));
  }

  return {
    app,
    init: async () => {
      if (options.pluginManager) {
        const pluginManager = options.pluginManager;
        adaptPluginLifecycleResultToHost(
          "init",
          await requirePluginLifecycle("init", () => pluginManager.init()),
        );
      } else {
        await runStaticToolLifecycle("level2.init");
      }
      await refreshToolMapping();
      healthState.markInitialized(true);
    },
    start: async (port: number) => {
      if (started) return;
      started = true;
      pendingStart = startServers(port);
      const startup = await pendingStart;
      pendingStart = undefined;
      startup.match<() => void>({
        ok: () => () => undefined,
        err: (error) => () => rollbackServerStart(error),
      })();
    },
    stop: async () => {
      await pendingStart;
      const destroy = async () => {
        if (options.pluginManager) {
          const destroyed = await options.pluginManager.destroy();
          destroyed.match<() => void>({
            ok: () => () => undefined,
            err: (error) => () => logPluginError("destroy", error),
          })();
        } else {
          await runStaticToolLifecycle("level2.destroy");
        }
      };
      const failures: ToolServerCleanupFailure[] = [];
      const markListeningFailure = captureCleanupOperation("health.mark-not-listening", () => {
        healthState.markListening(false);
      });
      if (markListeningFailure) failures.push(markListeningFailure);
      const markInitializedFailure = captureCleanupOperation("health.mark-not-initialized", () => {
        healthState.markInitialized(false);
      });
      if (markInitializedFailure) failures.push(markInitializedFailure);
      const monitoringFailure = captureCleanupOperation("health.stop-monitoring", () => {
        healthState.stopMonitoring();
      });
      if (monitoringFailure) failures.push(monitoringFailure);

      const destroyResult = (
        await Result.tryPromise({ try: destroy, catch: captureError })
      ).mapError((error) => error.cause);
      const destroyFailure = recordCleanupResult("tools.destroy", destroyResult);
      if (destroyFailure) failures.push(destroyFailure);
      failures.push(...stopServers());
      settleLifecycleFailure(undefined, failures);
    },
    reload: reloadTools,
    getHealthSnapshot: async () => await healthState.getSnapshot(),
    recordUnhandledRejection: recordUnhandledRejectionAtBoundary,
  };
}

export type {
  ToolServerActiveLevel1Work,
  ToolServerHealthCheck,
  ToolServerHealthConfig,
  ToolServerHealthProviderResult,
  ToolServerHealthSnapshot,
  ToolServerLagIncident,
};
