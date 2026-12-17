import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { createLogger } from "./logging";
import { errorCode, settlePromiseResult } from "./runtime-utils";

const logger = createLogger({ module: "utils:oauth" });

type OAuthContext = { provider: "codex" } | { provider: "mcp"; serverId: string };

export function startOAuthRefreshDeadline(context: OAuthContext) {
  const controller = new AbortController();
  const deadline: Disposable & { signal: AbortSignal; status?: number } = {
    signal: controller.signal,
    [Symbol.dispose]: () => clearTimeout(timeout),
  };
  const timeout = setTimeout(() => {
    logOAuthFailure(context, "timeout", deadline.status);
    controller.abort(
      new DOMException("OAuth token refresh timed out after 45 seconds", "TimeoutError"),
    );
  }, 45_000);
  return deadline;
}

export function shareOAuthRefresh<T>(
  pending: Map<string, Promise<T>>,
  key: string,
  refresh: () => Promise<T>,
): Promise<T> {
  const active = pending.get(key);
  if (active) return active;
  const next = refresh().finally(() => pending.delete(key));
  pending.set(key, next);
  return next;
}

export async function waitForOAuthRefresh<T>(
  work: Promise<T>,
  signal: AbortSignal,
  cancelled: () => T,
): Promise<T> {
  if (signal.aborted) return cancelled();
  const aborted = Promise.withResolvers<T>();
  const onAbort = () => aborted.resolve(cancelled());
  signal.addEventListener("abort", onAbort, { once: true });
  return Promise.race([work, aborted.promise]).finally(() =>
    signal.removeEventListener("abort", onAbort),
  );
}

const oauthErrorCode = z.enum([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "invalid_token",
  "access_denied",
  "server_error",
  "temporarily_unavailable",
  "refresh_token_reused",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_revoked",
]);
const oauthFailure = z.object({
  error: z.union([oauthErrorCode, z.object({ code: oauthErrorCode })]),
});

const networkCodes = new Set([
  "ConnectionClosed",
  "ConnectionRefused",
  "SocketClosed",
  "FailedToOpenSocket",
  "EAI_AGAIN",
  "ENOTFOUND",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export function isNetworkFailure(error: Error): boolean {
  if (error.name === "AbortError") return false;
  if (error.name === "TimeoutError" || error.name === "NetworkError") return true;
  if (networkCodes.has(errorCode(error) ?? errorCode(error.cause) ?? "")) return true;
  return /^(?:fetch failed|failed to fetch|network error|network request failed|socket hang up|connection reset)$/i.test(
    error.message,
  );
}

export function logOAuthFailure(
  context: OAuthContext,
  reason: "invalid_response" | "timeout" | "storage" | "authorization",
  status?: number,
) {
  logger.warn("OAuth authentication failed", { ...context, reason, status });
}

export async function requestOAuthRefresh(
  context: OAuthContext,
  send: (signal: AbortSignal) => Promise<Response>,
  deadline: ReturnType<typeof startOAuthRefreshDeadline>,
): Promise<{ response: Response; code?: z.infer<typeof oauthErrorCode> }> {
  const { signal } = deadline;
  for (let attempt = 1; ; attempt++) {
    if (attempt > 1) await sleep(250, undefined, { signal });
    signal.throwIfAborted();
    deadline.status = undefined;
    const result = await settlePromiseResult(() => send(signal));
    if (result.kind === "panic") throw result.panic;
    if (result.kind === "failure") {
      const error = result.restoreCause();
      signal.throwIfAborted();
      const network = error instanceof Error && isNetworkFailure(error);
      const retry = network && attempt === 1;
      logger.warn("OAuth refresh failed", {
        ...context,
        attempt,
        retry,
        reason: network ? "network" : "request",
      });
      if (retry) continue;
      throw error;
    }

    const response = result.value;
    // An unreadable body must not turn a rejection or completed rotation into a network retry.
    deadline.status = response.status;
    if (response.ok) return { response };
    const status = response.status;
    const retry = status >= 500 && status < 600 && attempt === 1;
    const body = await settlePromiseResult(() => response.json());
    if (body.kind === "panic") throw body.panic;
    signal.throwIfAborted();
    const parsed = oauthFailure.safeParse(body.kind === "value" ? body.value : undefined);
    const error = parsed.data?.error;
    const code = typeof error === "string" ? error : error?.code;
    const id = response.headers.get("x-request-id");
    const requestId = id && /^(?:req_[a-f0-9]{16,64}|[a-f0-9-]{32,36})$/i.test(id) ? id : undefined;
    logger.warn("OAuth refresh failed", { ...context, attempt, status, code, requestId, retry });
    if (retry) continue;
    // The MCP SDK includes unrecognized response bodies in exceptions.
    return { response: Response.json({ error: code ?? "server_error" }, { status }), code };
  }
}
