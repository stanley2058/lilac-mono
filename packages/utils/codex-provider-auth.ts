import { createHash } from "node:crypto";
import { logOAuthFailure, shareOAuthRefresh, waitForOAuthRefresh } from "./oauth-refresh";
import { settlePromiseResult } from "./runtime-utils";
import {
  extractAccountId,
  readCodexTokens,
  refreshAccessTokenResult,
  saveRotatedCodexTokens,
  writeCodexTokens,
  type CodexOAuthFetch,
  type CodexOAuthTokens,
} from "./codex-oauth";

const CODEX_OAUTH_REFRESH_SKEW_MS = 30_000;

export function shouldRefreshCodexOAuthTokens(tokens: CodexOAuthTokens, now = Date.now()): boolean {
  return !tokens.access || tokens.expires <= now + CODEX_OAUTH_REFRESH_SKEW_MS;
}

export type RefreshCodexOAuthTokensOptions = {
  readTokens?: () => Promise<CodexOAuthTokens | null>;
  fetch?: CodexOAuthFetch;
  writeTokens?: (tokens: CodexOAuthTokens) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
};

type CodexStore = NonNullable<RefreshCodexOAuthTokensOptions["writeTokens"]>;
const refreshes = new WeakMap<CodexStore, Map<string, Promise<CodexOAuthTokens>>>();
const rejected = new WeakMap<CodexStore, Map<string, Error>>();

export async function refreshCodexOAuthTokens(
  current: CodexOAuthTokens,
  options: RefreshCodexOAuthTokensOptions = {},
): Promise<CodexOAuthTokens> {
  options.signal?.throwIfAborted();
  const write = options.writeTokens ?? writeCodexTokens;
  const key = createHash("sha256").update(current.refresh).digest("hex");
  const failures = rejected.get(write) ?? new Map<string, Error>();
  rejected.set(write, failures);
  const failure = failures.get(key);
  if (failure) throw failure;
  const pending = refreshes.get(write) ?? new Map<string, Promise<CodexOAuthTokens>>();
  refreshes.set(write, pending);
  const work = shareOAuthRefresh(pending, key, () =>
    rotateCodexTokens(current, options, write, (error) => failures.set(key, error)),
  );
  const signal = options.signal;
  if (!signal) return work;
  const outcome = await waitForOAuthRefresh<CodexOAuthTokens | undefined>(
    work,
    signal,
    () => undefined,
  );
  if (!outcome) throw signal.reason;
  return outcome;
}

async function rotateCodexTokens(
  current: CodexOAuthTokens,
  options: RefreshCodexOAuthTokensOptions,
  write: CodexStore,
  rejectGrant: (error: Error) => void,
): Promise<CodexOAuthTokens> {
  const read = options.readTokens ?? (options.writeTokens ? undefined : readCodexTokens);
  const expected = read ? await read() : current;
  if (!expected)
    throw new Error("Codex OAuth not configured. Complete a Codex OAuth login to authenticate.");
  if (expected.refresh !== current.refresh || (read && !shouldRefreshCodexOAuthTokens(expected)))
    return expected;
  const result = await refreshAccessTokenResult(current.refresh, options.fetch);
  if (result.isErr()) {
    const error = result.error;
    if (error._tag === "CodexOAuthResponseInvalid") {
      const invalid = new Error(
        "Invalid Codex OAuth refresh response. Complete a new Codex OAuth login.",
      );
      rejectGrant(invalid);
      throw invalid;
    }
    if (error.status === 401 || error.status === 403 || error.status === 400) {
      rejectGrant(error);
    }
    throw error;
  }
  const tokens = result.value;
  const next: CodexOAuthTokens = {
    type: "oauth",
    refresh: tokens.refresh_token ?? current.refresh,
    access: tokens.access_token,
    expires: (options.now ?? Date.now)() + (tokens.expires_in ?? 3600) * 1000,
    accountId: extractAccountId(tokens) ?? expected.accountId,
    idToken: tokens.id_token ?? expected.idToken,
  };
  const saved = await settlePromiseResult(async () => {
    if (write === writeCodexTokens && read === readCodexTokens) {
      const result = await saveRotatedCodexTokens(expected, next);
      return result.unwrapOr(undefined);
    }
    const latest = read ? await read() : expected;
    if (latest?.refresh !== expected.refresh || latest.access !== expected.access) return latest;
    await write(next);
    return next;
  });
  if (saved.kind === "panic") throw saved.panic;
  if (saved.kind === "failure" || saved.value === undefined) {
    logOAuthFailure({ provider: "codex" }, "storage");
    const error = new Error(
      "Could not save rotated Codex credentials. Complete a new Codex OAuth login.",
    );
    rejectGrant(error);
    throw error;
  }
  if (!saved.value) throw new Error("Codex OAuth credentials removed during refresh");
  if (saved.value.refresh === expected.refresh && next.refresh !== expected.refresh) {
    rejectGrant(
      new Error("Codex refresh token already rotated. Complete a new Codex OAuth login."),
    );
  }
  return saved.value;
}

export type CodexOAuthAuthorizationOptions = {
  readTokens?: () => Promise<CodexOAuthTokens | null>;
  writeTokens?: (tokens: CodexOAuthTokens) => Promise<void>;
};

const CODEX_SESSION_NAMESPACE = "0c9c2f0e-6d0b-4f0e-9a53-5b1c7d1f2a64";

/**
 * ChatGPT routes by these headers before it reads the body, so the prompt cache key alone cannot
 * reach the backend that holds the cached prompt. Codex only sends UUIDs here.
 */
export function codexSessionHeaders(promptCacheKey: string): Record<string, string> {
  const id = Bun.randomUUIDv5(promptCacheKey, CODEX_SESSION_NAMESPACE);
  return { "session-id": id, "thread-id": id, "x-client-request-id": id };
}

type CodexOAuthAuthorization = (signal?: AbortSignal) => Promise<Record<string, string>>;
let defaultAuthorization: CodexOAuthAuthorization | undefined;

export function createCodexOAuthAuthorization(
  options: CodexOAuthAuthorizationOptions = {},
): CodexOAuthAuthorization {
  if (!options.readTokens && !options.writeTokens) {
    defaultAuthorization ??= createCodexOAuthAuthorization({
      readTokens: readCodexTokens,
      writeTokens: writeCodexTokens,
    });
    return defaultAuthorization;
  }
  const readTokens = options.readTokens ?? readCodexTokens;
  const writeTokens = options.writeTokens ?? writeCodexTokens;

  return async (signal?: AbortSignal): Promise<Record<string, string>> => {
    signal?.throwIfAborted();
    let auth = await readTokens();
    signal?.throwIfAborted();
    if (!auth) {
      logOAuthFailure({ provider: "codex" }, "authorization");
      throw new Error("Codex OAuth not configured. Complete a Codex OAuth login to authenticate.");
    }
    if (shouldRefreshCodexOAuthTokens(auth)) {
      auth = await refreshCodexOAuthTokens(auth, { readTokens, writeTokens, signal });
      if (!auth?.access) {
        throw new Error("Codex OAuth token refresh failed. Complete a new Codex OAuth login.");
      }
    }
    signal?.throwIfAborted();
    return {
      authorization: `Bearer ${auth.access}`,
      ...(auth.accountId ? { "chatgpt-account-id": auth.accountId } : {}),
      originator: "lilac",
    };
  };
}
