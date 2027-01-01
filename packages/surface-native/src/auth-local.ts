import type { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { Result } from "better-result";
import {
  authFailure,
  checkNativeRequestOrigin,
  type NativeAuthError,
  type NativeLogin,
} from "./auth";
import { createNativeSessionAuthenticator, type NativeSessionAuthenticator } from "./auth-session";
import { isPublicLinkAddress } from "@stanley2058/lilac-utils/public-resource";

export type NativeLocalAuthConfig = {
  database: Database;
  ownerUserId: string;
  username: string;
  passwordHash: string;
  sessionSecret: Uint8Array;
  allowedOrigins: readonly string[];
};

/** `proxy` is the direct peer when `address` came from its X-Forwarded-For header. */
export type NativeLoginClient = { address: string; proxy?: string };

export type NativeLocalAuthenticator = Omit<
  NativeSessionAuthenticator,
  "signIn" | "endSessionsOfOtherCredentials"
> & {
  login(request: Request, client: NativeLoginClient): Promise<Result<NativeLogin, NativeAuthError>>;
};

type AttemptBucket = { count: number; resetAt: number };
const MAX_CLIENT_FAILURES = 5;
// Bounds guessing through a proxy that passes on a forged X-Forwarded-For.
const MAX_PROXY_FAILURES = 100;
const MAX_TRACKED_LOGINS = 1024;

// One IPv6 customer usually controls a whole /64.
function clientNetwork(address: string): string {
  if (isIP(address) !== 6) return address;
  const [head = "", tail = ""] = address.split("::");
  const start = head.split(":").filter(Boolean);
  const end = tail.split(":").filter(Boolean);
  const zeros = Array.from({ length: Math.max(0, 8 - start.length - end.length) }, () => "0");
  const network = [...start, ...zeros, ...end]
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(":");
  // Mapped IPv4 addresses all sit in the zero /64.
  return network === "0:0:0:0" ? address : network;
}

function unmapIpv4(address: string): string {
  return address.replace(/^::ffff:(?=\d+\.)/iu, "");
}

export function nativeLoginClient(
  request: Request,
  peerAddress: string | undefined,
): NativeLoginClient {
  if (!peerAddress) return { address: "unknown" };
  const peer = unmapIpv4(peerAddress);
  if (isPublicLinkAddress(peer)) return { address: clientNetwork(peer) };
  // Only the last entry comes from the proxy; a client can send the earlier ones.
  const forwarded = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  if (!forwarded || !isIP(forwarded)) return { address: peer };
  return { address: clientNetwork(unmapIpv4(forwarded)), proxy: peer };
}

function evictOldest<T>(entries: Map<string, T>): void {
  if (entries.size < MAX_TRACKED_LOGINS) return;
  const oldest = entries.keys().next();
  if (!oldest.done) entries.delete(oldest.value);
}

/**
 * Names the credentials that opened a session, so that a changed password or secret ends the sessions
 * from before.
 */
function credentialFingerprint({
  sessionSecret,
  username,
  passwordHash,
}: NativeLocalAuthConfig): string {
  return createHmac("sha256", sessionSecret)
    .update(JSON.stringify([username, passwordHash]))
    .digest("hex");
}

export function createNativeLocalAuthenticator(
  config: NativeLocalAuthConfig,
  now: () => number = () => Math.floor(Date.now() / 1000),
): Result<NativeLocalAuthenticator, NativeAuthError> {
  const clientFailures = new Map<string, AttemptBucket>();
  const proxyFailures = new Map<string, AttemptBucket>();
  const credentials = credentialFingerprint(config);
  let passwordWork = 0;

  const noProviderSession = () =>
    Result.err(authFailure("unauthorized", "Authentication required"));
  const { signIn, endSessionsOfOtherCredentials, ...sessions } = createNativeSessionAuthenticator(
    {
      database: config.database,
      allowedOrigins: config.allowedOrigins,
      local: { checkTransport },
      resolveUser: async (username) =>
        username === config.username
          ? Result.ok({ userId: config.ownerUserId })
          : Result.err(authFailure("unauthorized", "Session is no longer active")),
      // A password has no session of its own.
      provider: {
        checkSession: noProviderSession,
        authenticate: async () => noProviderSession(),
        reauthenticate: async () => noProviderSession(),
        logout: async () => noProviderSession(),
        isSessionActive: async () => Result.ok(false),
        isUserActive: async () => Result.ok(true),
        endSession: async () => Result.ok(),
        endUserSessions: async () => Result.ok(),
      },
    },
    now,
  );

  function prune(): void {
    const time = now();
    for (const buckets of [clientFailures, proxyFailures])
      for (const [id, bucket] of buckets) if (bucket.resetAt <= time) buckets.delete(id);
  }

  function countAttempt(buckets: Map<string, AttemptBucket>, key: string): AttemptBucket {
    const current = buckets.get(key);
    if (current) {
      current.count += 1;
      return current;
    }
    evictOldest(buckets);
    const created = { count: 1, resetAt: now() + 60 };
    buckets.set(key, created);
    return created;
  }

  /** Returns a callback that forgives this client's attempts after a successful login. */
  function rateLimit({ address, proxy }: NativeLoginClient): Result<() => void, NativeAuthError> {
    prune();
    if (passwordWork >= 4)
      return Result.err(authFailure("rate_limited", "Login capacity exceeded"));
    if (
      (clientFailures.get(address)?.count ?? 0) >= MAX_CLIENT_FAILURES ||
      (proxy !== undefined && (proxyFailures.get(proxy)?.count ?? 0) >= MAX_PROXY_FAILURES)
    )
      return Result.err(authFailure("rate_limited", "Too many login attempts"));
    // Count before verifying so parallel guesses cannot pass the limit together.
    const clientBucket = countAttempt(clientFailures, address);
    const proxyBucket = proxy === undefined ? undefined : countAttempt(proxyFailures, proxy);
    return Result.ok(() => {
      clientBucket.count = 0;
      if (proxyBucket) proxyBucket.count -= 1;
    });
  }

  function checkTransport(request: Request): Result<void, NativeAuthError> {
    const url = new URL(request.url);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !loopback)
      return Result.err(authFailure("forbidden", "Local authentication requires HTTPS"));
    if (config.sessionSecret.byteLength < 32 || !config.passwordHash.startsWith("$argon2id$")) {
      return Result.err(authFailure("unavailable", "Local authentication is not configured"));
    }
    return Result.ok();
  }

  async function verifyPassword(password: string): Promise<Result<boolean, NativeAuthError>> {
    passwordWork += 1;
    const verified = await Result.tryPromise({
      try: () => Bun.password.verify(password, config.passwordHash),
      catch: () => authFailure("unavailable", "Password verification is unavailable"),
    });
    passwordWork -= 1;
    return verified;
  }

  async function login(
    request: Request,
    client: NativeLoginClient,
  ): Promise<Result<NativeLogin, NativeAuthError>> {
    return Result.gen(async function* () {
      yield* checkTransport(request);
      yield* checkNativeRequestOrigin(request, config.allowedOrigins, { mutation: true });
      const forgiveAttempts = yield* rateLimit(client);
      if (request.method !== "POST")
        return Result.err(authFailure("forbidden", "Login requires POST"));
      const header = request.headers.get("authorization");
      if (!header?.startsWith("Basic ") || header.length > 8192)
        return Result.err(authFailure("unauthorized", "Basic credentials required"));
      const decoded = yield* Result.try({
        try: () =>
          new TextDecoder("utf-8", { fatal: true }).decode(
            Uint8Array.from(atob(header.slice(6)), (character) => character.charCodeAt(0)),
          ),
        catch: () => authFailure("unauthorized", "Invalid Basic credentials"),
      });
      const separator = decoded.indexOf(":");
      const username = decoded.slice(0, separator);
      const valid = yield* Result.await(verifyPassword(decoded.slice(separator + 1)));
      if (separator < 0 || username !== config.username || !valid)
        return Result.err(authFailure("unauthorized", "Invalid Basic credentials"));
      forgiveAttempts();
      return signIn(
        request,
        { userId: config.ownerUserId, providerUserId: config.username },
        credentials,
      );
    });
  }

  return endSessionsOfOtherCredentials(config.ownerUserId, credentials).map(() => ({
    ...sessions,
    login,
  }));
}
