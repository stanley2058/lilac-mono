import type { Domain } from "../engine/decisions";
import type { Generation, Simulation } from "../engine/simulation";
import type { Production } from "../production";
import type {
  Principal,
  ProviderAuthenticator,
  ResolveUser,
  SignInProduction,
} from "../sign-in-production";

/** A token of the provider, and how often a page that is open asks for the next one. */
const TOKEN_MS = 60_000;
const REFRESH_MS = 50_000;
/** `PROVIDER_CHECK_TIMEOUT_MS` and `REVOKED_TOKEN_SECONDS` in `auth-clerk.ts` */
const PATIENCE_MS = 5_000;
const REVOKED_SECONDS = 120;
const FAR_FUTURE_SECONDS = 4_000_000_000;
/** What the provider does with a request. A number is how long it is down from now on. */
const FATES: Domain = ["answers", "fails", 20_000, 600_000];
const DOWN = "The provider is down";

type ProviderSession = {
  readonly id: string;
  readonly user: string;
  readonly startedAt: number;
  endedAt: number | undefined;
};

/** A client that is no browser shows this token of its user, which lives longer than a case. */
export function accessTokenOf(user: string): string {
  return `access.${user}`;
}

/**
 * The service that knows the users, as Clerk. A browser has one session with it, which all of its pages share.
 * What Core does with it repeats `auth-clerk.ts`.
 */
export class IdentityProvider {
  readonly #sessions = new Map<string, ProviderSession>();
  readonly #browsers = new Map<string, ProviderSession>();
  #downUntil = 0;

  constructor(
    private readonly simulation: Simulation,
    private readonly isUnplugged: (process: string) => boolean,
  ) {}

  /** The user signs in with this browser. */
  begin(browser: string, user: string): string {
    const id = `sess_${this.#sessions.size + 1}`;
    const session = { id, user, startedAt: this.simulation.wallNow, endedAt: undefined };
    this.#sessions.set(id, session);
    this.#browsers.set(browser, session);
    return id;
  }

  end(id: string): void {
    const session = this.#sessions.get(id);
    if (session) session.endedAt ??= this.simulation.wallNow;
  }

  isSignedIn(browser: string): boolean {
    return this.#activeIn(browser) !== undefined;
  }

  #activeIn(browser: string): ProviderSession | undefined {
    const session = this.#browsers.get(browser);
    return session && session.endedAt === undefined ? session : undefined;
  }

  #tokenAt(session: ProviderSession, issuedAt: number): string {
    return `${session.id}.${Math.floor((issuedAt + TOKEN_MS) / 1_000)}`;
  }

  /** The cookie that a page keeps fresh. It has the last token from before the end of the session. */
  cookieOf(browser: string): string | undefined {
    const session = this.#browsers.get(browser);
    if (!session) return undefined;
    const age = (session.endedAt ?? this.simulation.wallNow) - session.startedAt;
    const issuedAt = session.startedAt + Math.floor(age / REFRESH_MS) * REFRESH_MS;
    return `__session=${this.#tokenAt(session, issuedAt)}`;
  }

  /** The last token of a browser outlives its session by up to a minute, and Core accepts it until then. */
  letsIn(browser: string): boolean {
    return this.accepts(new Headers({ cookie: this.cookieOf(browser) ?? "" }));
  }

  /** Whether a request with these headers can still pass for one of a session with the provider. */
  accepts(headers: Headers): boolean {
    const claims = this.#claimsOf(headers);
    return claims !== undefined && claims.expiresAt * 1_000 > this.simulation.wallNow;
  }

  #claimsOf(headers: Headers) {
    const [, cookie] = /(?:^|; )__session=([^;]*)/u.exec(headers.get("cookie") ?? "") ?? [];
    const token = headers.get("authorization")?.slice("Bearer ".length) ?? cookie;
    if (!token) return undefined;
    const [id = "", rest = ""] = token.split(".");
    if (id === "access") return { user: rest, id: `access_${rest}`, expiresAt: FAR_FUTURE_SECONDS };
    const session = this.#sessions.get(id);
    return session && { user: session.user, id, expiresAt: Number(rest) };
  }

  /** One request to the provider, from a page or from Core. */
  #ask<T>(client: Generation, operation: string, execute: () => T): Promise<T> {
    if (this.isUnplugged(client.process)) return Promise.reject(new TypeError("Failed to fetch"));
    const { simulation } = this;
    const id = simulation.uniqueId(`${client.id} ${operation}`);
    return client.exchange<T>("provider", operation, (answer) => {
      if (simulation.now < this.#downUntil) return answer({ error: new Error(DOWN) });
      const fate = simulation.choose(`provider:${id}`, FATES);
      if (typeof fate === "number") this.#downUntil = simulation.now + fate;
      if (fate !== "answers") return answer({ error: new Error(DOWN) });
      answer({ value: execute() });
    }).answer;
  }

  /** The provider answers again, once the faults are over. */
  recover(): void {
    this.#downUntil = 0;
  }

  signIn(page: Generation, browser: string, user: string): Promise<void> {
    return this.#ask(page, "sign in", () => void this.begin(browser, user));
  }

  /** `getToken` of Clerk without its cache */
  tokenFor(page: Generation, browser: string): Promise<string | null> {
    return this.#ask(page, "token", () => {
      const session = this.#activeIn(browser);
      return session ? this.#tokenAt(session, this.simulation.wallNow) : null;
    });
  }

  /** `signOut` of Clerk */
  signOut(page: Generation, browser: string): Promise<void> {
    return this.#ask(page, "sign out", () => {
      const session = this.#browsers.get(browser);
      if (session) this.end(session.id);
    });
  }

  /** What `createNativeClerkAuthenticator` returns, for one life of Core. */
  authenticatorFor(
    core: Generation,
    { Result }: Production,
    { authFailure, checkNativeRequestOrigin, sameNativePrincipal }: SignInProduction["auth"],
    config: { readonly allowedOrigins: readonly string[]; readonly resolveUser: ResolveUser },
  ): ProviderAuthenticator {
    const revoked = new Map<string, number>();
    const seconds = () => Math.floor(Date.now() / 1_000);
    const unavailable = () => authFailure("unavailable", "Authentication provider is unavailable");
    const ask = <T>(operation: string, execute: () => T) =>
      Result.tryPromise({ try: () => this.#ask(core, operation, execute), catch: unavailable });

    const checkSession: ProviderAuthenticator["checkSession"] = ({ sessionId, expiresAt }) =>
      expiresAt <= seconds() || revoked.has(sessionId)
        ? Result.err(authFailure("unauthorized", "Session is no longer active"))
        : Result.ok();

    const authenticate: ProviderAuthenticator["authenticate"] = (request, context = {}) =>
      Result.gen(async function* (this: IdentityProvider) {
        yield* checkNativeRequestOrigin(request, config.allowedOrigins, context);
        const claims = this.#claimsOf(request.headers);
        if (!claims)
          return Result.err(authFailure("unauthorized", "Provider authentication did not succeed"));
        const now = seconds();
        if (claims.expiresAt <= now)
          return Result.err(authFailure("expired", "Refresh the provider session"));
        for (const [id, expiry] of revoked) if (expiry <= now) revoked.delete(id);
        if (revoked.has(claims.id))
          return Result.err(authFailure("unauthorized", "Session has been logged out"));
        const user = yield* Result.await(config.resolveUser(claims.user));
        const principal: Principal = {
          userId: user.userId,
          providerUserId: claims.user,
          provider: "clerk",
          expiresAt: claims.expiresAt,
          sessionId: claims.id,
        };
        return Result.ok(principal);
      }, this);

    const endSession: ProviderAuthenticator["endSession"] = (id) => {
      revoked.set(id, seconds() + REVOKED_SECONDS);
      return ask("end session", () => this.end(id));
    };

    return {
      checkSession,
      authenticate,
      endSession,
      reauthenticate: async (current, request) =>
        (await authenticate(request, { socket: true })).andThen((fresh) =>
          sameNativePrincipal(current, fresh),
        ),
      logout: (request) =>
        Result.gen(async function* () {
          const principal = yield* Result.await(authenticate(request, { mutation: true }));
          revoked.set(principal.sessionId, principal.expiresAt);
          yield* Result.await(endSession(principal.sessionId));
          return Result.ok({ setCookie: "__session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0" });
        }),
      isUserActive: async () => {
        // test-wait-justification: the simulator's own clock, which takes no real time
        const givesUp = Bun.sleep(PATIENCE_MS).then(() => undefined);
        const answered = await Promise.race([ask("user", () => true), givesUp]);
        return answered ?? Result.err(unavailable());
      },
      isSessionActive: (id) =>
        ask("session", () => {
          const session = this.#sessions.get(id);
          return session !== undefined && session.endedAt === undefined;
        }),
      endUserSessions: (user, keep = () => Result.ok([])) =>
        Result.gen(async function* (this: IdentityProvider) {
          const active = yield* Result.await(
            ask("sessions", () =>
              [...this.#sessions.values()]
                .filter((session) => session.user === user && session.endedAt === undefined)
                .map(({ id }) => id),
            ),
          );
          const kept = yield* keep();
          const ended = await Promise.all(
            active.filter((id) => !kept.includes(id)).map((id) => endSession(id)),
          );
          yield* Result.all(ended);
          return Result.ok();
        }, this),
    };
  }
}
