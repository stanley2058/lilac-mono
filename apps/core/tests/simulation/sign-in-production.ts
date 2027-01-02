import type { NativeRuntimeOptions } from "@stanley2058/lilac-surface-native/runtime";
import type { Result } from "better-result";
import type { Database } from "bun:sqlite";
import path from "node:path";
import type { SimulatedClient } from "./native-production";

export type Installation = NativeRuntimeOptions["installation"];
type Authenticator = Installation["auth"];
export type Clerk = NonNullable<Installation["clerk"]>;
type Authenticated = Awaited<ReturnType<Authenticator["authenticate"]>>;
export type Principal = Parameters<Authenticator["checkSession"]>[0];
export type AuthError = Extract<Authenticated, { readonly error: object }>["error"];
export type ProviderAuthenticator = Authenticator &
  Pick<Clerk, "isSessionActive" | "isUserActive" | "endSession" | "endUserSessions">;
export type ResolveUser = (user: string) => Promise<Result<{ userId: string }, AuthError>>;

type Outcome<T> = {
  match<U>(cases: { ok: (value: T) => U; err: (error: Error) => U }): U;
};
/** `AuthInfoLoader` of the page */
export type AuthInfo = {
  load(): Promise<Outcome<{ readonly publishableKey?: string }>>;
};
export type SignedInDevice = { readonly id: string; readonly current: boolean };

/** What production has around the session of a user, in Core and in a page. */
export type SignInProduction = {
  readonly auth: {
    authFailure(code: AuthError["code"], message: string): AuthError;
    checkNativeRequestOrigin(
      request: Request,
      allowedOrigins: readonly string[],
      context: { readonly socket?: boolean; readonly mutation?: boolean },
    ): Result<void, AuthError>;
    sameNativePrincipal(current: Principal, fresh: Principal): Result<Principal, AuthError>;
  };
  readonly sessions: {
    createNativeSessionAuthenticator(config: {
      readonly database: Database;
      readonly provider: ProviderAuthenticator;
      readonly allowedOrigins: readonly string[];
      readonly resolveUser: ResolveUser;
    }): Authenticator & NonNullable<Installation["webSessions"]>;
  };
  readonly installation: {
    canonicalNativeAuthRequest(request: Request, publicUrl: string): Request;
  };
  readonly http: {
    exchangeSession(token?: string): Promise<Outcome<{ readonly created: boolean }>>;
    readSignedInDevices(): Promise<readonly SignedInDevice[]>;
    logoutDeviceHttp(id: string): Promise<Outcome<void>>;
    logoutEverywhereHttp(): Promise<Outcome<void>>;
  };
  readonly authInfo: {
    createAuthInfoLoader(): AuthInfo;
    providerTokenRequired(loader: AuthInfo): Promise<boolean>;
  };
  readonly credentials: {
    requireConnectionCredentials(isRequired: () => Promise<boolean>): void;
    registerConnectionCredentials(token: () => Promise<string | null>): () => void;
  };
  readonly renewal: {
    watchSessionRenewal(client: SimulatedClient): () => void;
  };
  readonly resume: {
    resumeClerkSession(options: {
      readonly getToken: () => Promise<string | null>;
      readonly establish: (token: string) => Promise<unknown>;
      readonly signal: AbortSignal;
      readonly onSignedIn: () => Promise<void>;
      readonly onError: (message: string) => void;
    }): Promise<void>;
  };
  readonly signOut: {
    registerClerkSignOut(signOut: () => Promise<void>): void;
    signOutActiveClerk(): Promise<Outcome<void>>;
  };
};

export async function loadSignInProduction(root: string): Promise<SignInProduction> {
  const load = <Name extends keyof SignInProduction>(
    file: string,
  ): Promise<SignInProduction[Name]> => import(path.join(root, file));
  return {
    auth: await load<"auth">("packages/surface-native/src/auth.ts"),
    sessions: await load<"sessions">("packages/surface-native/src/auth-session.ts"),
    installation: await load<"installation">("packages/surface-native/src/installation.ts"),
    http: await load<"http">("apps/web/src/http.ts"),
    authInfo: await load<"authInfo">("apps/web/src/auth-info.ts"),
    credentials: await load<"credentials">("apps/web/src/connection-credentials.ts"),
    renewal: await load<"renewal">("apps/web/src/session-renewal.ts"),
    resume: await load<"resume">("apps/web/src/clerk-session-resume.ts"),
    signOut: await load<"signOut">("apps/web/src/clerk-signout.ts"),
  };
}
