import { Database } from "bun:sqlite";
import path from "node:path";
import type { NativeSurfaceConfig } from "@stanley2058/lilac-utils";
import { Result, TaggedError } from "better-result";
import { NativeStore, type NativeStoreError } from "@stanley2058/lilac-native-store/store";
import type { NativeAuthenticator, NativeAuthError, NativeLogin } from "./auth";
import { authFailure } from "./auth";
import { createNativeLocalAuthenticator, type NativeLoginClient } from "./auth-local";
import { createNativeSessionAuthenticator, type NativeWebSessions } from "./auth-session";
import { createNativeClerkAuthenticator, type NativeClerkAuthenticator } from "./auth-clerk";

export class NativeInstallationFailed extends TaggedError("NativeInstallationFailed")<{
  readonly message: string;
}> {}

export type NativeInstallationError = NativeInstallationFailed | NativeStoreError | NativeAuthError;
export type NativeInstallationSecrets = {
  operatorTokenSha256?: string;
  localUsername?: string;
  localPasswordHash?: string;
  sessionSecret?: string;
  clerkSecretKey?: string;
  clerkPublishableKey?: string;
  clerkJwtKey?: string;
};
export type NativeInstallation = {
  database: Database;
  store: NativeStore;
  auth: NativeAuthenticator;
  clerk?: NativeClerkAuthenticator;
  webSessions?: NativeWebSessions;
  login?: (
    request: Request,
    client: NativeLoginClient,
  ) => Promise<Result<NativeLogin, NativeAuthError>>;
};

export async function openNativeInstallation(input: {
  config: NativeSurfaceConfig;
  secrets: NativeInstallationSecrets;
  dataDir: string;
}): Promise<Result<NativeInstallation, NativeInstallationError>> {
  return Result.gen(async function* () {
    yield* Result.await(validateNativeInstallation(input.config, input.secrets));
    const database = yield* Result.try({
      try: () => new Database(path.join(input.dataDir, "native-surface.db"), { create: true }),
      catch: () => new NativeInstallationFailed({ message: "Cannot open native surface storage" }),
    });
    const initialized = await initializeNativeInstallation(database, input);
    const failed = initialized.match({ ok: () => false, err: () => true });
    if (failed) {
      yield* Result.try({
        try: () => database.close(),
        catch: () =>
          new NativeInstallationFailed({ message: "Cannot close native surface storage" }),
      });
    }
    return initialized;
  });
}

async function validateNativeInstallation(
  config: NativeSurfaceConfig,
  secrets: NativeInstallationSecrets,
): Promise<Result<void, NativeInstallationFailed>> {
  if (
    (!config.enabled && !secrets.operatorTokenSha256) ||
    (config.enabled && !config.installationId) ||
    config.auth.ownerId === "lilac"
  ) {
    return Result.err(
      new NativeInstallationFailed({ message: "Native installation configuration is invalid" }),
    );
  }
  if (secrets.operatorTokenSha256 && !/^[0-9a-f]{64}$/.test(secrets.operatorTokenSha256))
    return Result.err(
      new NativeInstallationFailed({ message: "Operator token digest is invalid" }),
    );
  if (!config.enabled) return Result.ok();
  if (config.auth.provider === "clerk") {
    if (
      !secrets.clerkSecretKey ||
      !secrets.clerkPublishableKey ||
      !config.auth.ownerProviderUserId ||
      !config.auth.clerkIssuer
    ) {
      return Result.err(
        new NativeInstallationFailed({ message: "Native Clerk authentication is not configured" }),
      );
    }
    return Result.ok();
  }
  const username = secrets.localUsername ?? "owner";
  if (
    !username ||
    username.includes(":") ||
    username.length > 256 ||
    !secrets.localPasswordHash ||
    !/^\$argon2id\$v=19\$m=[1-9]\d*,t=[1-9]\d*,p=[1-9]\d*\$[A-Za-z0-9+/]{11,}\$[A-Za-z0-9+/]{22,}$/.test(
      secrets.localPasswordHash ?? "",
    ) ||
    new TextEncoder().encode(secrets.sessionSecret ?? "").byteLength < 32
  ) {
    return Result.err(
      new NativeInstallationFailed({
        message:
          "Native local authentication requires an Argon2id password hash and a session secret of at least 32 bytes",
      }),
    );
  }
  const passwordHash = secrets.localPasswordHash;
  return (
    await Result.tryPromise({
      try: () => Bun.password.verify("", passwordHash),
      catch: () =>
        new NativeInstallationFailed({ message: "Native local password hash is invalid" }),
    })
  ).map(() => undefined);
}

export function canonicalNativeAuthRequest(request: Request, publicUrl: string): Request {
  const incoming = new URL(request.url);
  const canonical = new URL(publicUrl);
  canonical.pathname = incoming.pathname;
  canonical.search = incoming.search;
  canonical.hash = "";
  const headers = new Headers(request.headers);
  headers.delete("forwarded");
  for (const key of Array.from(headers.keys()))
    if (key.toLowerCase().startsWith("x-forwarded-")) headers.delete(key);
  headers.set("host", canonical.host);
  return new Request(canonical, { method: request.method, headers, signal: request.signal });
}

function canonicalAuthenticator(auth: NativeAuthenticator, publicUrl: string): NativeAuthenticator {
  return {
    checkSession: (principal) => auth.checkSession(principal),
    authenticate: (request, context) =>
      auth.authenticate(canonicalNativeAuthRequest(request, publicUrl), context),
    reauthenticate: (principal, request) =>
      auth.reauthenticate(principal, canonicalNativeAuthRequest(request, publicUrl)),
    logout: (request) => auth.logout(canonicalNativeAuthRequest(request, publicUrl)),
  };
}

function canonicalWebSessions(sessions: NativeWebSessions, publicUrl: string): NativeWebSessions {
  const canonical = (request: Request) => canonicalNativeAuthRequest(request, publicUrl);
  return {
    establish: (request) => sessions.establish(canonical(request)),
    listDevices: (request) => sessions.listDevices(canonical(request)),
    logoutDevice: (request, id) => sessions.logoutDevice(canonical(request), id),
    logoutAll: (request) => sessions.logoutAll(canonical(request)),
  };
}

async function initializeNativeInstallation(
  database: Database,
  input: {
    config: NativeSurfaceConfig;
    secrets: NativeInstallationSecrets;
    dataDir: string;
  },
): Promise<Result<NativeInstallation, NativeInstallationError>> {
  const { config, secrets } = input;
  const store = new NativeStore(database);
  return Result.gen(async function* () {
    yield* store.initialize();
    let providerId = config.auth.ownerProviderUserId;
    if (config.auth.provider === "local") providerId = secrets.localUsername ?? "owner";
    if (!config.enabled) providerId = `operator:${config.auth.ownerId}`;
    if (!providerId)
      return Result.err(
        new NativeInstallationFailed({ message: "Native owner provider identity is required" }),
      );
    const owner = yield* store
      .getUser(config.auth.ownerId)
      .tryRecover((error) =>
        error._tag === "NativeStoreFailure" && error.code === "not-found"
          ? Result.ok(undefined)
          : Result.err(error),
      );
    yield* store.upsertUser({
      ...owner,
      id: config.auth.ownerId,
      providerId,
      displayName: owner?.displayName ?? "Owner",
      role: "owner",
      toolMode: "full",
    });
    const serviceUser = yield* store.findUserByProviderId("service:lilac");
    yield* store.upsertUser({
      ...serviceUser,
      id: "lilac",
      providerId: "service:lilac",
      displayName: serviceUser?.displayName ?? "Lilac",
      role: "service",
      toolMode: "full",
    });
    if (!config.enabled) {
      const unavailable = () =>
        Result.err(authFailure("unauthorized", "Public native access is disabled"));
      const auth: NativeAuthenticator = {
        checkSession: unavailable,
        authenticate: async () => unavailable(),
        reauthenticate: async () => unavailable(),
        logout: async () => unavailable(),
      };
      return Result.ok({ database, store, auth });
    }
    if (config.auth.provider === "local") {
      if (!secrets.localPasswordHash || !secrets.sessionSecret || !config.installationId) {
        return Result.err(
          new NativeInstallationFailed({
            message: "Native local authentication secrets are not configured",
          }),
        );
      }
      const auth = yield* createNativeLocalAuthenticator({
        database,
        ownerUserId: config.auth.ownerId,
        username: providerId,
        passwordHash: secrets.localPasswordHash,
        sessionSecret: new TextEncoder().encode(secrets.sessionSecret),
        allowedOrigins: config.allowedOrigins,
      });
      return Result.ok({
        database,
        store,
        auth: canonicalAuthenticator(auth, config.publicUrl),
        webSessions: canonicalWebSessions(auth, config.publicUrl),
        login: (request: Request, client: NativeLoginClient) =>
          auth.login(canonicalNativeAuthRequest(request, config.publicUrl), client),
      });
    }
    if (!secrets.clerkSecretKey || !secrets.clerkPublishableKey || !config.auth.clerkIssuer) {
      return Result.err(
        new NativeInstallationFailed({ message: "Native Clerk authentication is not configured" }),
      );
    }
    const resolveUser = async (providerUserId: string) =>
      store
        .findUserByProviderId(providerUserId)
        .mapError(() => authFailure("unavailable", "User directory is unavailable"))
        .andThen((user) =>
          user && user.role !== "service"
            ? Result.ok({ userId: user.id })
            : Result.err(authFailure("forbidden", "The owner has not added this participant")),
        );
    const clerk = yield* Result.await(
      createNativeClerkAuthenticator({
        secretKey: secrets.clerkSecretKey,
        publishableKey: secrets.clerkPublishableKey,
        jwtKey: secrets.clerkJwtKey,
        issuer: config.auth.clerkIssuer,
        oauthClientId: config.auth.clerkOAuthClientId,
        allowedOrigins: config.allowedOrigins,
        resolveUser,
      }),
    );
    const sessions = createNativeSessionAuthenticator({
      database,
      provider: clerk,
      allowedOrigins: config.allowedOrigins,
      resolveUser,
    });
    return Result.ok({
      database,
      store,
      auth: canonicalAuthenticator(sessions, config.publicUrl),
      clerk,
      webSessions: canonicalWebSessions(sessions, config.publicUrl),
    });
  });
}
