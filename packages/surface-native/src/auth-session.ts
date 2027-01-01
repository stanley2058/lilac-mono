import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { Result } from "better-result";
import {
  authFailure,
  checkNativeRequestOrigin,
  nativeBearer,
  nativeCookie,
  nativeSessionCookie,
  sameNativePrincipal,
  type NativeAuthContext,
  type NativeAuthenticator,
  type NativeAuthError,
  type NativeLogin,
  type NativePrincipal,
} from "./auth";
import type { NativeClerkAuthenticator } from "./auth-clerk";
import { describeDevice } from "./device-name";
import { nativeStoreTransaction } from "@stanley2058/lilac-native-store/store";

const HOUR = 60 * 60;
const DAY = 24 * HOUR;
const SESSION_LIFETIME = 90 * DAY;
const PROVIDER_RETRY = 5 * 60;
/** Starts the `provider_session_id` of each session that came from a password. */
const LOCAL_PREFIX = "local:";

export type NativeWebSession = {
  /** False when the request's own session was extended. */
  created: boolean;
  setCookie: string;
  /** Another account's session that this one took over from. */
  replacedSessionId?: string;
};
export type NativeDevice = {
  id: string;
  name: string;
  mobile: boolean;
  current: boolean;
  /** Milliseconds, accurate to the client's hourly renewal. */
  lastUsedAt: number;
};
export interface NativeWebSessions {
  /** Exchanges a provider session for a Lilac session, or extends the one in the request cookie. */
  establish(request: Request): Promise<Result<NativeWebSession, NativeAuthError>>;
  listDevices(request: Request): Promise<Result<NativeDevice[], NativeAuthError>>;
  /** Reports false when the device has no session to end. */
  logoutDevice(request: Request, id: string): Promise<Result<boolean, NativeAuthError>>;
  logoutAll(
    request: Request,
  ): Promise<Result<{ userId: string; setCookie: string }, NativeAuthError>>;
}
type NativeVerifiedUser = Pick<NativePrincipal, "userId" | "providerUserId" | "sessionId">;
export type NativeSessionAuthenticator = NativeAuthenticator &
  NativeWebSessions & {
    /**
     * Opens a session for a user whose password the caller has verified, in place of the one in the
     * request cookie. `credentials` names the password.
     */
    signIn(
      request: Request,
      user: Pick<NativePrincipal, "userId" | "providerUserId">,
      credentials: string,
    ): Promise<Result<NativeLogin, NativeAuthError>>;
    /** Ends the local sessions of a user that other credentials opened. */
    endSessionsOfOtherCredentials(
      userId: string,
      credentials: string,
    ): Result<void, NativeAuthError>;
  };

export type NativeSessionAuthConfig = {
  database: Database;
  provider: NativeAuthenticator &
    Pick<
      NativeClerkAuthenticator,
      "isSessionActive" | "isUserActive" | "endSession" | "endUserSessions"
    >;
  allowedOrigins: readonly string[];
  resolveUser: (providerUserId: string) => Promise<Result<{ userId: string }, NativeAuthError>>;
  /** Set when Core checks the password itself. A bearer credential then carries a Lilac session. */
  local?: { checkTransport: (request: Request) => Result<void, NativeAuthError> };
};

type SessionRow = {
  id: string;
  user_id: string;
  provider_user_id: string;
  provider_session_id: string;
  expires_at: number;
  provider_checked_at: number;
};
type CurrentSession = SessionRow & { token: string };

type DeviceRow = {
  id: string;
  provider_session_id: string;
  user_agent: string;
  last_used_at: number;
};

function userAgent(request: Request): string {
  return (request.headers.get("user-agent") ?? "").slice(0, 512);
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function createNativeSessionAuthenticator(
  config: NativeSessionAuthConfig,
  now: () => number = () => Math.floor(Date.now() / 1000),
): NativeSessionAuthenticator {
  const { database, provider } = config;
  // An installation can switch its sign-in method, and each one may only use the sessions it opened.
  const ownSessions = `provider_session_id ${config.local ? "" : "NOT "}GLOB '${LOCAL_PREFIX}*'`;
  const checks = new Map<string, Promise<Result<boolean, NativeAuthError>>>();
  const retryAt = new Map<string, number>();

  function write<T>(operation: () => T): Result<T, NativeAuthError> {
    return nativeStoreTransaction(database, () => Result.ok(operation())).mapError(() =>
      authFailure("unavailable", "Session storage is unavailable"),
    );
  }

  function checkRequest(
    request: Request,
    context: NativeAuthContext,
  ): Result<void, NativeAuthError> {
    const transport = config.local?.checkTransport(request) ?? Result.ok();
    return transport.andThen(() =>
      checkNativeRequestOrigin(request, config.allowedOrigins, context),
    );
  }

  function cookieToken(request: Request): string | undefined {
    return nativeCookie(request, "lilac_native_session");
  }

  function sessionToken(request: Request): string | undefined {
    if (!request.headers.has("authorization")) return cookieToken(request);
    return config.local ? nativeBearer(request) : undefined;
  }

  function readSession(token: string | undefined): Result<CurrentSession | null, NativeAuthError> {
    if (!token) return Result.ok(null);
    return Result.try({
      try: () =>
        database
          .query<SessionRow, [string, number]>(
            `SELECT id,user_id,provider_user_id,provider_session_id,expires_at,provider_checked_at FROM native_web_sessions WHERE token_hash=? AND expires_at>? AND ${ownSessions}`,
          )
          .get(tokenHash(token), now()),
      catch: () => authFailure("unavailable", "Session storage is unavailable"),
    }).map((row) => row && { ...row, token });
  }

  /**
   * A subscription without a session could belong to a device that is signed out: those made before
   * sessions existed have no link. Any other device restores its own when it next connects.
   */
  function deleteUnclaimedSubscriptions(userId: string): void {
    database
      .query(
        "DELETE FROM native_push_subscriptions WHERE user_id=? AND endpoint NOT IN (SELECT push_endpoint FROM native_web_sessions WHERE push_endpoint IS NOT NULL)",
      )
      .run(userId);
  }

  /** Reports false when the session is gone, or is no longer linked to `providerSessionId`. */
  function deleteSession(id: string, providerSessionId?: string): Result<boolean, NativeAuthError> {
    return write(() => {
      const deleted = database
        .query<{ user_id: string }, [string, string | null]>(
          "DELETE FROM native_web_sessions WHERE id=?1 AND provider_session_id=COALESCE(?2,provider_session_id) RETURNING user_id",
        )
        .get(id, providerSessionId ?? null);
      if (!deleted) return false;
      deleteUnclaimedSubscriptions(deleted.user_id);
      return true;
    });
  }

  function endSessionsOfOtherCredentials(
    userId: string,
    credentials: string,
  ): Result<void, NativeAuthError> {
    return write(() => {
      database
        .query(
          `DELETE FROM native_web_sessions WHERE user_id=? AND ${ownSessions} AND provider_session_id NOT GLOB ?`,
        )
        .run(userId, `${LOCAL_PREFIX}${credentials}:*`);
      deleteUnclaimedSubscriptions(userId);
    });
  }

  function deleteUserSessions(
    user: Pick<SessionRow, "user_id" | "provider_user_id">,
  ): Result<void, NativeAuthError> {
    return write(() => {
      database
        .query(`DELETE FROM native_web_sessions WHERE provider_user_id=? AND ${ownSessions}`)
        .run(user.provider_user_id);
      database.query("DELETE FROM native_push_subscriptions WHERE user_id=?").run(user.user_id);
    });
  }

  function providerCheck(providerUserId: string): Promise<Result<boolean, NativeAuthError>> {
    const pending = checks.get(providerUserId);
    if (pending) return pending;
    const check = provider.isUserActive(providerUserId);
    checks.set(providerUserId, check);
    void check.then(() => checks.delete(providerUserId));
    return check;
  }

  // Returns when the principal must authenticate again. An unreachable provider keeps the session,
  // so a provider outage cannot sign everyone out.
  async function confirmUser(row: SessionRow): Promise<Result<number, NativeAuthError>> {
    if (config.local) return Result.ok(row.expires_at);
    const time = now();
    if (time < row.provider_checked_at + DAY)
      return Result.ok(Math.min(row.expires_at, row.provider_checked_at + DAY + HOUR));
    if (time < (retryAt.get(row.provider_user_id) ?? 0))
      return Result.ok(Math.min(row.expires_at, time + HOUR));
    const active = (await providerCheck(row.provider_user_id)).unwrapOr(undefined);
    // The machine can sleep during the check, and the answer must still count for a while.
    const answeredAt = now();
    if (active === undefined) {
      retryAt.set(row.provider_user_id, answeredAt + PROVIDER_RETRY);
      return Result.ok(Math.min(row.expires_at, answeredAt + HOUR));
    }
    retryAt.delete(row.provider_user_id);
    if (!active)
      return deleteUserSessions(row).andThen(() =>
        Result.err(authFailure("unauthorized", "Provider account is no longer active")),
      );
    return write(() => {
      database
        .query("UPDATE native_web_sessions SET provider_checked_at=? WHERE provider_user_id=?")
        .run(answeredAt, row.provider_user_id);
    }).map(() => Math.min(row.expires_at, answeredAt + DAY + HOUR));
  }

  async function sessionPrincipal(
    row: SessionRow,
  ): Promise<Result<NativePrincipal, NativeAuthError>> {
    return Result.gen(async function* () {
      const user = yield* Result.await(config.resolveUser(row.provider_user_id));
      if (user.userId !== row.user_id)
        return Result.err(authFailure("unauthorized", "Session is no longer active"));
      const expiresAt = yield* Result.await(confirmUser(row));
      const principal: NativePrincipal = {
        userId: row.user_id,
        providerUserId: row.provider_user_id,
        provider: config.local ? "local" : "clerk",
        expiresAt,
        sessionId: row.id,
      };
      // Another request can sign this session out while the provider check is pending.
      yield* checkSession(principal);
      return Result.ok(principal);
    });
  }

  function checkSession(principal: NativePrincipal): Result<void, NativeAuthError> {
    if (!principal.sessionId.startsWith("web_")) return provider.checkSession(principal);
    return Result.try({
      try: () =>
        database
          .query<{ id: string }, [string, string, number]>(
            "SELECT s.id FROM native_web_sessions s JOIN native_user_identity u ON u.id=s.user_id AND u.provider_id=s.provider_user_id WHERE s.id=? AND s.user_id=? AND s.expires_at>?",
          )
          .get(principal.sessionId, principal.userId, now()),
      catch: () => authFailure("unavailable", "Session storage is unavailable"),
    }).andThen((row) =>
      row && principal.expiresAt > now()
        ? Result.ok()
        : Result.err(authFailure("unauthorized", "Session is no longer active")),
    );
  }

  async function authenticate(
    request: Request,
    context: NativeAuthContext = {},
  ): Promise<Result<NativePrincipal, NativeAuthError>> {
    return Result.gen(async function* () {
      yield* checkRequest(request, context);
      const row = yield* readSession(sessionToken(request));
      if (!row) return provider.authenticate(request, context);
      return sessionPrincipal(row);
    });
  }

  /** Returns the token of the new session. */
  function issue(request: Request, user: NativeVerifiedUser): Result<string, NativeAuthError> {
    const token = randomBytes(32).toString("base64url");
    const time = now();
    return write(() => {
      database
        .query(
          "DELETE FROM native_push_subscriptions WHERE endpoint IN (SELECT push_endpoint FROM native_web_sessions WHERE expires_at<=?)",
        )
        .run(time);
      database.query("DELETE FROM native_web_sessions WHERE expires_at<=?").run(time);
      // Tabs can exchange one provider session at the same time. They are one device, so the last
      // exchange replaces the cookie.
      database
        .query(
          "INSERT INTO native_web_sessions(token_hash,id,user_id,provider_user_id,provider_session_id,user_agent,last_used_at,expires_at,provider_checked_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(provider_session_id) DO UPDATE SET token_hash=excluded.token_hash,user_agent=excluded.user_agent,last_used_at=excluded.last_used_at,expires_at=excluded.expires_at,provider_checked_at=excluded.provider_checked_at",
        )
        .run(
          tokenHash(token),
          `web_${crypto.randomUUID()}`,
          user.userId,
          user.providerUserId,
          user.sessionId,
          userAgent(request),
          time,
          time + SESSION_LIFETIME,
          time,
        );
    }).map(() => token);
  }

  /** Issues a session in place of the one this browser holds. */
  function replace(
    request: Request,
    current: CurrentSession | null,
    user: NativeVerifiedUser,
  ): Result<string, NativeAuthError> {
    if (!current) return issue(request, user);
    return deleteSession(current.id).andThen(() => issue(request, user));
  }

  function extend(
    request: Request,
    current: CurrentSession,
    linked: string | null = null,
  ): Result<NativeWebSession, NativeAuthError> {
    const time = now();
    return write(() => {
      if (linked)
        database
          .query("DELETE FROM native_web_sessions WHERE provider_session_id=? AND id<>?")
          .run(linked, current.id);
      // A renewal can finish after another request linked a newer provider session or replaced the
      // cookie, and must undo neither.
      return database
        .query(
          "UPDATE native_web_sessions SET token_hash=?1,expires_at=?2,last_used_at=?3,user_agent=?4,provider_session_id=COALESCE(?5,provider_session_id) WHERE id=?6 AND (?5 IS NOT NULL OR token_hash=?1)",
        )
        .run(
          tokenHash(current.token),
          time + SESSION_LIFETIME,
          time,
          userAgent(request),
          linked,
          current.id,
        ).changes;
    }).andThen((changes) =>
      changes
        ? Result.ok({ created: false, setCookie: sessionCookie(request, current.token) })
        : Result.err(authFailure("unauthorized", "Session is no longer active")),
    );
  }

  function sessionCookie(request: Request, token: string): string {
    const secure = new URL(request.url).protocol === "https:";
    return nativeSessionCookie(token, secure, token ? SESSION_LIFETIME : 0);
  }

  async function renew(
    request: Request,
    current: CurrentSession,
  ): Promise<Result<NativeWebSession, NativeAuthError>> {
    return (await sessionPrincipal(current)).andThen(() => extend(request, current));
  }

  // Signing this device out later must end the provider session it holds now.
  async function relink(
    request: Request,
    current: CurrentSession,
    providerSessionId: string,
  ): Promise<Result<NativeWebSession, NativeAuthError>> {
    const extended = extend(request, current, providerSessionId);
    const signedOut = extended.match({
      ok: () => false,
      err: (error) => error.code === "unauthorized",
    });
    // The device was signed out during the exchange, and this provider session would undo that.
    if (!signedOut) return extended;
    return (await provider.endSession(providerSessionId)).andThen(() => extended);
  }

  async function authenticateProvider(
    request: Request,
  ): Promise<Result<NativePrincipal, NativeAuthError>> {
    return Result.gen(async function* () {
      const principal = yield* Result.await(provider.authenticate(request, { mutation: true }));
      if (!principal.sessionId.startsWith("sess_"))
        return Result.err(authFailure("forbidden", "Browser session required"));
      // A signed provider token outlives its revoked session by up to a minute.
      if (!(yield* Result.await(provider.isSessionActive(principal.sessionId))))
        return Result.err(authFailure("unauthorized", "Provider session is not active"));
      yield* provider.checkSession(principal);
      return Result.ok(principal);
    });
  }

  async function establish(request: Request): Promise<Result<NativeWebSession, NativeAuthError>> {
    return Result.gen(async function* () {
      yield* checkRequest(request, { mutation: true });
      const current = yield* readSession(cookieToken(request));
      if (current && !request.headers.has("authorization")) return renew(request, current);
      const principal = yield* Result.await(authenticateProvider(request));
      if (current?.provider_user_id === principal.providerUserId)
        return relink(request, current, principal.sessionId);
      return replace(request, current, principal).map((token) => ({
        created: true,
        setCookie: sessionCookie(request, token),
        replacedSessionId: current?.id,
      }));
    });
  }

  async function signIn(
    request: Request,
    user: Pick<NativePrincipal, "userId" | "providerUserId">,
    credentials: string,
  ): Promise<Result<NativeLogin, NativeAuthError>> {
    return Result.gen(async function* () {
      const current = yield* readSession(cookieToken(request));
      const sessionId = `${LOCAL_PREFIX}${credentials}:${crypto.randomUUID()}`;
      const token = yield* replace(request, current, { ...user, sessionId });
      const session = yield* readSession(token);
      if (!session) return Result.err(authFailure("unauthorized", "Session is no longer active"));
      const principal = yield* Result.await(sessionPrincipal(session));
      return Result.ok({
        principal,
        token,
        setCookie: sessionCookie(request, token),
        replacedSessionId: current?.id,
      });
    });
  }

  async function listDevices(request: Request): Promise<Result<NativeDevice[], NativeAuthError>> {
    return Result.gen(async function* () {
      const principal = yield* Result.await(authenticate(request));
      const rows = yield* Result.try({
        try: () =>
          database
            .query<DeviceRow, [string, number]>(
              `SELECT id,provider_session_id,user_agent,last_used_at FROM native_web_sessions WHERE provider_user_id=? AND expires_at>? AND ${ownSessions} ORDER BY last_used_at DESC,id`,
            )
            .all(principal.providerUserId, now()),
        catch: () => authFailure("unavailable", "Session storage is unavailable"),
      });
      return Result.ok(
        rows.map((row) => ({
          id: row.id,
          ...describeDevice(row.user_agent),
          // A request sent before the Lilac cookie arrived carries the provider session.
          current: [row.id, row.provider_session_id].includes(principal.sessionId),
          lastUsedAt: row.last_used_at * 1000,
        })),
      );
    });
  }

  async function reauthenticate(
    current: NativePrincipal,
    request: Request,
  ): Promise<Result<NativePrincipal, NativeAuthError>> {
    return (await authenticate(request, { socket: true })).andThen((fresh) =>
      sameNativePrincipal(current, fresh),
    );
  }

  async function logout(request: Request): Promise<Result<{ setCookie: string }, NativeAuthError>> {
    return Result.gen(async function* () {
      yield* checkRequest(request, { mutation: true });
      const row = yield* readSession(sessionToken(request));
      if (!row) return provider.logout(request);
      yield* deleteSession(row.id);
      // The provider session usually expired long ago, so failing to end it is not a failed logout.
      await provider.endSession(row.provider_session_id);
      return Result.ok({ setCookie: sessionCookie(request, "") });
    });
  }

  /** Provider session IDs by device. */
  function linkedProviderSessions(
    providerUserId: string,
  ): Result<Map<string, string>, NativeAuthError> {
    return Result.try({
      try: () =>
        database
          .query<{ id: string; provider_session_id: string }, [string, number]>(
            `SELECT id,provider_session_id FROM native_web_sessions WHERE provider_user_id=? AND expires_at>? AND ${ownSessions}`,
          )
          .all(providerUserId, now()),
      catch: () => authFailure("unavailable", "Session storage is unavailable"),
    }).map((rows) => new Map(rows.map((row) => [row.id, row.provider_session_id])));
  }

  async function logoutDevice(
    request: Request,
    id: string,
  ): Promise<Result<boolean, NativeAuthError>> {
    return Result.gen(async function* () {
      const principal = yield* Result.await(authenticate(request, { mutation: true }));
      const readLinks = () => linkedProviderSessions(principal.providerUserId);
      const claimedByOthers = () =>
        readLinks().map((links) => {
          const own = links.get(id);
          links.delete(id);
          return [...links.values(), principal.sessionId].filter((session) => session !== own);
        });
      let target = (yield* readLinks()).get(id);
      if (!target) return Result.ok(false);
      // The device can hold a newer provider session that failed to link, and any that survived
      // would sign it straight back in. So every session that no other device claims ends, again if
      // the device links another meanwhile.
      while (target) {
        yield* Result.await(provider.endUserSessions(principal.providerUserId, claimedByOthers));
        if (yield* deleteSession(id, target)) return Result.ok(true);
        target = (yield* readLinks()).get(id);
      }
      return Result.ok(true);
    });
  }

  async function logoutAll(
    request: Request,
  ): Promise<Result<{ userId: string; setCookie: string }, NativeAuthError>> {
    return Result.gen(async function* () {
      const principal = yield* Result.await(authenticate(request, { mutation: true }));
      // Provider sessions end first: any that survived could be exchanged for a new Lilac session.
      yield* Result.await(provider.endUserSessions(principal.providerUserId));
      yield* deleteUserSessions({
        user_id: principal.userId,
        provider_user_id: principal.providerUserId,
      });
      return Result.ok({ userId: principal.userId, setCookie: sessionCookie(request, "") });
    });
  }

  return {
    authenticate,
    checkSession,
    endSessionsOfOtherCredentials,
    establish,
    listDevices,
    logout,
    logoutAll,
    logoutDevice,
    reauthenticate,
    signIn,
  };
}
