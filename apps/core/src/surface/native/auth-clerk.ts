import { Result } from "better-result";
import { decodeJwt } from "jose";
import { z } from "zod";
import {
  authFailure,
  checkNativeRequestOrigin,
  sameNativePrincipal,
  type NativeAuthenticator,
  type NativeAuthContext,
  type NativeAuthError,
  type NativePrincipal,
} from "./auth";

export type NativeClerkAuthConfig = {
  secretKey: string;
  publishableKey: string;
  jwtKey?: string;
  issuer: string;
  oauthClientId?: string;
  allowedOrigins: readonly string[];
  resolveUser: (providerUserId: string) => Promise<Result<{ userId: string }, NativeAuthError>>;
};

export type NativeProviderUser = {
  providerUserId: string;
  discordUserIds?: readonly string[];
  displayName: string;
  avatarUrl?: string;
};

export function providerProfile(user: {
  id: string;
  firstName: string | null;
  lastName: string | null;
  username: string | null;
  hasImage: boolean;
  imageUrl: string;
  externalAccounts?: readonly {
    provider: string;
    providerUserId: string;
    verification: { status: string } | null;
  }[];
}): NativeProviderUser {
  const discordUserIds = (user.externalAccounts ?? [])
    .filter(
      (account) =>
        (account.provider === "discord" || account.provider === "oauth_discord") &&
        account.verification?.status === "verified" &&
        /^\d+$/.test(account.providerUserId),
    )
    .map((account) => account.providerUserId);
  return {
    providerUserId: user.id,
    ...(discordUserIds.length ? { discordUserIds } : {}),
    displayName:
      [user.firstName, user.lastName].filter(Boolean).join(" ") || user.username || user.id,
    ...(user.hasImage ? { avatarUrl: user.imageUrl } : {}),
  };
}

/** The verified Discord accounts linked to a Clerk user, or none when the lookup fails. */
export async function linkedDiscordIds(
  provider: Pick<NativeClerkAuthenticator, "lookupUser">,
  providerUserId: string,
): Promise<readonly string[]> {
  const profile = await provider.lookupUser(providerUserId);
  return profile.match({
    ok: (value) => (value.providerUserId === providerUserId ? (value.discordUserIds ?? []) : []),
    err: () => [],
  });
}

export interface NativeClerkAuthenticator extends NativeAuthenticator {
  updateDisplayName(
    providerUserId: string,
    displayName: string,
  ): Promise<Result<NativeProviderUser, NativeAuthError>>;
  updateAvatar(
    providerUserId: string,
    file: File | null,
  ): Promise<Result<NativeProviderUser, NativeAuthError>>;
  lookupUsers(query: string): Promise<Result<NativeProviderUser[], NativeAuthError>>;
  lookupUser(providerUserId: string): Promise<Result<NativeProviderUser, NativeAuthError>>;
  isUserActive(providerUserId: string): Promise<Result<boolean, NativeAuthError>>;
  isSessionActive(sessionId: string): Promise<Result<boolean, NativeAuthError>>;
  endSession(sessionId: string): Promise<Result<void, NativeAuthError>>;
  /** Ends the user's browser sessions, except those `keep` returns once they are listed. */
  endUserSessions(
    providerUserId: string,
    keep?: () => Result<readonly string[], NativeAuthError>,
  ): Promise<Result<void, NativeAuthError>>;
}

const PROVIDER_CHECK_TIMEOUT_MS = 5_000;
const SESSION_PAGE = 500;
// Clerk session tokens live for a minute, so a revoked session's last token is dead by then.
const REVOKED_TOKEN_SECONDS = 120;

function providerReadFailure(error: unknown): NativeAuthError {
  return error instanceof Error && "status" in error && error.status === 404
    ? authFailure("unauthorized", "Provider record no longer exists")
    : authFailure("unavailable", "Authentication provider is unavailable");
}

function missingIsInactive(error: NativeAuthError): Result<boolean, NativeAuthError> {
  return error.code === "unauthorized" ? Result.ok(false) : Result.err(error);
}

const tokenClaims = z.object({
  exp: z.number().int().positive(),
  iss: z.string(),
  sub: z.string().min(1),
  azp: z.string().optional(),
});

export function decodeNativeClerkClaims(
  token: string,
): Result<z.infer<typeof tokenClaims>, NativeAuthError> {
  return Result.gen(function* () {
    const decoded = yield* Result.try({
      try: () => decodeJwt(token),
      catch: () => authFailure("unauthorized", "JWT access token required"),
    });
    const parsed = tokenClaims.safeParse(decoded);
    if (!parsed.success)
      return Result.err(authFailure("unauthorized", "Token claims are incomplete"));
    return Result.ok(parsed.data);
  });
}

export async function createNativeClerkAuthenticator(
  config: NativeClerkAuthConfig,
): Promise<Result<NativeClerkAuthenticator, NativeAuthError>> {
  return Result.gen(async function* () {
    const sdk = yield* Result.await(
      Result.tryPromise({
        try: () => import("@clerk/backend"),
        catch: () => authFailure("unavailable", "Authentication provider is unavailable"),
      }),
    );
    const client = yield* Result.try({
      try: () =>
        sdk.createClerkClient({
          secretKey: config.secretKey,
          publishableKey: config.publishableKey,
          jwtKey: config.jwtKey,
        }),
      catch: () => authFailure("unavailable", "Authentication provider is not configured"),
    });
    const revoked = new Map<string, number>();

    async function lookupUsers(
      query: string,
    ): Promise<Result<NativeProviderUser[], NativeAuthError>> {
      if (query.length > 256)
        return Result.err(authFailure("forbidden", "User search is too long"));
      const users = await Result.tryPromise({
        try: () => client.users.getUserList({ query, limit: 25, orderBy: "+first_name" }),
        catch: () => authFailure("unavailable", "Provider user directory is unavailable"),
      });
      return users.map(({ data }) => data.map(providerProfile));
    }

    async function lookupUser(
      providerUserId: string,
    ): Promise<Result<NativeProviderUser, NativeAuthError>> {
      const user = await Result.tryPromise({
        try: () => client.users.getUser(providerUserId),
        catch: () => authFailure("unavailable", "Provider user is unavailable"),
      });
      return user.map(providerProfile);
    }

    async function updateDisplayName(
      providerUserId: string,
      displayName: string,
    ): Promise<Result<NativeProviderUser, NativeAuthError>> {
      const saved = await Result.tryPromise({
        try: () =>
          client.users.updateUser(providerUserId, { firstName: displayName, lastName: "" }),
        catch: () =>
          authFailure("unavailable", "Could not save your display name in Clerk. Try again."),
      });
      return saved.map(providerProfile);
    }

    async function updateAvatar(
      providerUserId: string,
      file: File | null,
    ): Promise<Result<NativeProviderUser, NativeAuthError>> {
      const saved = await Result.tryPromise({
        try: () =>
          file
            ? client.users.updateUserProfileImage(providerUserId, { file })
            : client.users.deleteUserProfileImage(providerUserId),
        catch: () => authFailure("unavailable", "Could not save your avatar in Clerk. Try again."),
      });
      return saved.map(providerProfile);
    }

    async function isUserActive(providerUserId: string): Promise<Result<boolean, NativeAuthError>> {
      const user = await Result.tryPromise({
        try: () =>
          Promise.race([
            client.users.getUser(providerUserId),
            Bun.sleep(PROVIDER_CHECK_TIMEOUT_MS).then(() => undefined),
          ]),
        catch: providerReadFailure,
      });
      return user
        .andThen((value) =>
          value
            ? Result.ok(!value.banned)
            : Result.err(authFailure("unavailable", "Provider user check timed out")),
        )
        .tryRecover(missingIsInactive);
    }

    async function isSessionActive(sessionId: string): Promise<Result<boolean, NativeAuthError>> {
      const session = await Result.tryPromise({
        try: () => client.sessions.getSession(sessionId),
        catch: providerReadFailure,
      });
      return session.map((value) => value.status === "active").tryRecover(missingIsInactive);
    }

    async function endSession(sessionId: string): Promise<Result<void, NativeAuthError>> {
      revoked.set(sessionId, Math.floor(Date.now() / 1000) + REVOKED_TOKEN_SECONDS);
      const ended = await Result.tryPromise({
        try: () => client.sessions.revokeSession(sessionId),
        catch: () => authFailure("unavailable", "Provider session revocation is unavailable"),
      });
      return ended.map(() => undefined);
    }

    async function activeSessionIds(
      providerUserId: string,
    ): Promise<Result<string[], NativeAuthError>> {
      return Result.tryPromise({
        try: async () => {
          const ids: string[] = [];
          while (true) {
            const page = await client.sessions.getSessionList({
              userId: providerUserId,
              status: "active",
              limit: SESSION_PAGE,
              offset: ids.length,
            });
            ids.push(...page.data.map((session) => session.id));
            if (page.data.length < SESSION_PAGE) return ids;
          }
        },
        catch: () => authFailure("unavailable", "Provider sessions are unavailable"),
      });
    }

    async function endUserSessions(
      providerUserId: string,
      keep: () => Result<readonly string[], NativeAuthError> = () => Result.ok([]),
    ): Promise<Result<void, NativeAuthError>> {
      return Result.gen(async function* () {
        const sessions = yield* Result.await(activeSessionIds(providerUserId));
        // Revocation starts in the same turn as `keep`, so no session can be claimed in between.
        const ended = yield* Result.await(
          keep().andThenAsync(async (kept) =>
            Result.ok(
              await Promise.all(sessions.filter((id) => !kept.includes(id)).map(endSession)),
            ),
          ),
        );
        yield* Result.all(ended);
        return Result.ok();
      });
    }

    function checkSession(principal: NativePrincipal): Result<void, NativeAuthError> {
      if (
        principal.provider !== "clerk" ||
        principal.expiresAt <= Math.floor(Date.now() / 1000) ||
        revoked.has(principal.sessionId)
      ) {
        return Result.err(authFailure("unauthorized", "Session is no longer active"));
      }
      return Result.ok();
    }

    async function authenticate(
      request: Request,
      context: NativeAuthContext = {},
    ): Promise<Result<NativePrincipal, NativeAuthError>> {
      return Result.gen(async function* () {
        yield* checkNativeRequestOrigin(request, config.allowedOrigins, context);
        const state = yield* Result.await(
          Result.tryPromise({
            try: () =>
              client.authenticateRequest(request, {
                acceptsToken: config.oauthClientId
                  ? ["session_token", "oauth_token"]
                  : ["session_token"],
                jwtKey: config.jwtKey,
                clockSkewInMs: 0,
              }),
            catch: () => authFailure("unavailable", "Authentication provider is unavailable"),
          }),
        );
        if (state.status === "handshake")
          return Result.err(authFailure("handshake", "Refresh the provider session"));
        if (state.status !== "signed-in") {
          if (state.reason === "session-token-expired") {
            return Result.err(authFailure("expired", "Refresh the provider session"));
          }
          const unavailable = [
            "unexpected-error",
            "jwk-remote-failed-to-load",
            "jwk-failed-to-resolve",
            "jwk-local-missing",
            "jwk-remote-invalid",
          ].includes(state.reason);
          const code = unavailable ? "unavailable" : "unauthorized";
          return Result.err(authFailure(code, "Provider authentication did not succeed"));
        }
        const identity = state.toAuth();
        if (!identity.isAuthenticated)
          return Result.err(authFailure("unauthorized", "Provider session is not active"));
        const claims = yield* decodeNativeClerkClaims(state.token);
        const now = Math.floor(Date.now() / 1000);
        if (claims.iss !== config.issuer || claims.exp <= now || claims.sub !== identity.userId) {
          return Result.err(authFailure("unauthorized", "Token identity or expiry is invalid"));
        }
        if (
          identity.tokenType === "session_token" &&
          (!claims.azp || !config.allowedOrigins.includes(claims.azp))
        ) {
          return Result.err(authFailure("forbidden", "Session authorized party is not allowed"));
        }
        if (
          identity.tokenType === "oauth_token" &&
          (!config.oauthClientId || identity.clientId !== config.oauthClientId)
        ) {
          return Result.err(authFailure("forbidden", "OAuth client is not allowed"));
        }
        const sessionId = identity.tokenType === "session_token" ? identity.sessionId : identity.id;
        if (
          !sessionId ||
          (identity.tokenType === "session_token" && !sessionId.startsWith("sess_"))
        ) {
          return Result.err(
            authFailure("unauthorized", "Session or access-token identity required"),
          );
        }
        for (const [id, expiry] of revoked) if (expiry <= now) revoked.delete(id);
        if (revoked.has(sessionId))
          return Result.err(authFailure("unauthorized", "Session has been logged out"));
        const user = yield* Result.await(config.resolveUser(identity.userId));
        return Result.ok({
          userId: user.userId,
          providerUserId: identity.userId,
          provider: "clerk" as const,
          expiresAt: claims.exp,
          sessionId,
        });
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

    async function logout(
      request: Request,
    ): Promise<Result<{ setCookie: string }, NativeAuthError>> {
      return Result.gen(async function* () {
        const principal = yield* Result.await(authenticate(request, { mutation: true }));
        revoked.set(principal.sessionId, principal.expiresAt);
        if (principal.sessionId.startsWith("sess_")) {
          yield* Result.await(
            Result.tryPromise({
              try: () => client.sessions.revokeSession(principal.sessionId),
              catch: () => authFailure("unavailable", "Provider session revocation is unavailable"),
            }),
          );
        }
        return Result.ok({
          setCookie: "__session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure",
        });
      });
    }

    return Result.ok({
      authenticate,
      checkSession,
      reauthenticate,
      logout,
      updateDisplayName,
      updateAvatar,
      lookupUsers,
      lookupUser,
      isUserActive,
      isSessionActive,
      endSession,
      endUserSessions,
    });
  });
}
