import type { NativeStore } from "@stanley2058/lilac-native-store/store";
import type { Database } from "bun:sqlite";
import type { Generation } from "../engine/simulation";
import type { Production } from "../production";
import type {
  Clerk,
  Installation,
  Principal,
  ResolveUser,
  SignInProduction,
} from "../sign-in-production";
import type { IdentityProvider } from "./identity-provider";
import { ORIGIN } from "./web-server";

const FAR_FUTURE_SECONDS = 4_000_000_000;

/** Who may use Core: one life of it asks this for every request. */
export type Authority = (
  core: Generation,
  store: NativeStore,
  database: Database,
) => Pick<Installation, "auth" | "webSessions" | "clerk">;

/** The same, where the users can have accounts of other services with the provider. */
export function linkedAuthority(
  production: Production,
  { auth }: SignInProduction,
  provider: IdentityProvider,
  owner: string,
): Authority {
  const open = openAuthority(production, owner);
  return (core, store, database) => ({
    ...open(core, store, database),
    // Core asks it for nothing but the accounts, because no session is one of the provider.
    clerk: provider.directoryFor(core, production, auth) as Clerk,
  });
}

/** Everybody is who the client says, without a session. */
export function openAuthority({ Result }: Production, owner: string): Authority {
  const principalOf = (request: Request): Principal => {
    const [, user = owner] = request.headers.get("authorization")?.split(".") ?? [];
    return {
      userId: user,
      providerUserId: user,
      provider: "local",
      expiresAt: FAR_FUTURE_SECONDS,
      sessionId: `session of ${user}`,
    };
  };
  return () => ({
    auth: {
      checkSession: () => Result.ok(undefined),
      authenticate: (request) => Promise.resolve(Result.ok(principalOf(request))),
      reauthenticate: (_, request) => Promise.resolve(Result.ok(principalOf(request))),
      logout: () => Promise.resolve(Result.ok({ setCookie: "" })),
    },
  });
}

/** Production's own sessions with the steps of `initializeNativeInstallation`. */
export function sessionAuthority(
  production: Production,
  { auth, sessions, installation }: SignInProduction,
  provider: IdentityProvider,
): Authority {
  const { Result } = production;
  const allowedOrigins = [ORIGIN];
  const canonical = (request: Request) => installation.canonicalNativeAuthRequest(request, ORIGIN);
  return (core, store, database) => {
    const resolveUser: ResolveUser = async (user) =>
      store
        .findUserByProviderId(user)
        .mapError(() => auth.authFailure("unavailable", "User directory is unavailable"))
        .andThen((found) =>
          found && found.role !== "service"
            ? Result.ok({ userId: found.id })
            : Result.err(auth.authFailure("forbidden", "The owner has not added this participant")),
        );
    const config = { allowedOrigins, resolveUser };
    const native = sessions.createNativeSessionAuthenticator({
      ...config,
      database,
      provider: provider.authenticatorFor(core, production, auth, config),
    });
    return {
      auth: {
        checkSession: (principal) => native.checkSession(principal),
        authenticate: (request, context) => native.authenticate(canonical(request), context),
        reauthenticate: (principal, request) =>
          native.reauthenticate(principal, canonical(request)),
        logout: (request) => native.logout(canonical(request)),
      },
      webSessions: {
        establish: (request) => native.establish(canonical(request)),
        listDevices: (request) => native.listDevices(canonical(request)),
        logoutDevice: (request, id) => native.logoutDevice(canonical(request), id),
        logoutAll: (request) => native.logoutAll(canonical(request)),
      },
    };
  };
}
