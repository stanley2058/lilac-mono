import type { Domain } from "../engine/decisions";
import { running } from "../engine/globals";
import type { Generation, Simulation } from "../engine/simulation";
import type { SimulatedClient, WebSessionController } from "../native-production";
import type { AuthInfo, SignInProduction } from "../sign-in-production";
import type { IdentityProvider } from "./identity-provider";

/** How long a user looks at the page that asks to sign in, and at one that says that something failed. */
const HESITATION: Domain = [3_000, 100, 45_000];
const PATIENCE_MS = 3_000;
const SIGNING_OUT_MS = 60_000;

const signIns = new WeakMap<Generation, PageSignIn>();

/** The page asks for a new session with these. They belong to the module, which here all pages share. */
export function followCredentials({ authInfo, credentials }: SignInProduction): Disposable {
  const current = () => signIns.get(running.getStore()!);
  credentials.requireConnectionCredentials(() => {
    const signIn = current();
    return signIn ? authInfo.providerTokenRequired(signIn.authInfo) : Promise.resolve(false);
  });
  const release = credentials.registerConnectionCredentials(() => current()!.token());
  return {
    [Symbol.dispose]() {
      release();
      credentials.requireConnectionCredentials(() => Promise.resolve(false));
    },
  };
}

/** The cookie of a session with Core */
export const SESSION_COOKIE = "lilac_native_session";

export type SignInOptions = {
  readonly simulation: Simulation;
  readonly production: SignInProduction;
  readonly provider: IdentityProvider;
  /** The browser profile, with which the provider has its session. */
  readonly browser: string;
  readonly user: string;
  readonly reload: () => void;
  /** The page has shown for a minute that the user signs out. */
  readonly stuck: () => void;
  /** The user of this page signs out. Returns what to call at the end. */
  readonly signsOut: () => () => void;
  /** The page has begun to ask its user to sign in. */
  readonly signedOut: () => void;
};

/**
 * What a page does around its session. The steps repeat `main.tsx` and `clerk.tsx`, whose components do not run
 * without a browser. The page of the provider is always there at once, unlike in a real browser.
 */
export class PageSignIn {
  readonly authInfo: AuthInfo;
  #form: AbortController | undefined;
  #stopRenewal: (() => void) | undefined;
  #isRetrying = false;
  /** Whether the page asks to sign in, and has removed everything of the user before. */
  isClean = false;
  isOut = false;
  outSince = 0;
  #hasWarned = false;

  constructor(
    private readonly page: Generation,
    private readonly controller: WebSessionController,
    private readonly options: SignInOptions,
  ) {
    this.authInfo = options.production.authInfo.createAuthInfoLoader();
    signIns.set(page, this);
    void this.authInfo.load();
    controller.subscribe(() => this.#follow());
  }

  token(): Promise<string | null> {
    return this.options.provider.tokenFor(this.page, this.options.browser);
  }

  /** The effects of `Root` for a client that is new on the page */
  uses(client: SimulatedClient): void {
    const { production } = this.options;
    this.#hasWarned = false;
    this.#stopRenewal?.();
    let isCurrent = true;
    let stop: (() => void) | undefined;
    client.subscribe(({ kind, ...event }) => {
      if (isCurrent && kind === "connection" && Reflect.get(event, "state") === "online")
        void this.authInfo.load();
    });
    void this.authInfo.load().then((loaded) => {
      const renews = loaded.match({
        ok: ({ publishableKey }) => !!publishableKey,
        err: () => false,
      });
      if (renews && isCurrent) stop = production.renewal.watchSessionRenewal(client);
    });
    this.#stopRenewal = () => {
      isCurrent = false;
      stop?.();
    };
  }

  /** `logout` in `main.tsx` */
  async logout(): Promise<void> {
    const { provider, browser, production, signsOut } = this.options;
    const end = signsOut();
    await this.authInfo.load();
    await this.controller.logout(() => {
      production.signOut.registerClerkSignOut(() => provider.signOut(this.page, browser));
      return production.signOut.signOutActiveClerk();
    });
    end();
  }

  /** What `SignedInDevices` does with "Sign out everywhere" */
  async logoutEverywhere(): Promise<string> {
    const outcome = await this.options.production.http.logoutEverywhereHttp();
    const failure = outcome.match({ ok: () => undefined, err: ({ message }) => message });
    if (failure) return failure;
    await this.logout();
    return "signed out everywhere";
  }

  #follow(): void {
    const state = this.controller.getSnapshot();
    const wasOut = this.isOut;
    this.isOut = state.kind === "login";
    this.isClean = false;
    if (state.kind !== "login") return this.#closeForm();
    // The controller starts to remove everything right after it has told its listeners.
    queueMicrotask(() => void this.#follows(state));
    if (!wasOut) {
      this.outSince = this.options.simulation.now;
      this.options.signedOut();
    }
    this.#stopRenewal?.();
    this.#stopRenewal = undefined;
    if (state.signingOut) {
      this.#closeForm();
      return this.#waitForOthers();
    }
    if (state.logoutFailed) {
      this.#closeForm();
      return this.#retryLogout();
    }
    if (this.#form) return;
    this.#form = new AbortController();
    void this.#signIn(this.#form.signal);
  }

  async #follows(state: object): Promise<void> {
    await (Reflect.get(this.controller, "cleanup") as Promise<void>);
    if (this.controller.getSnapshot() === state) this.isClean = true;
  }

  /** What the page says when it could not remove everything */
  get warnsOfCopies(): boolean {
    // Another sign-out that has nothing to remove takes the message away again.
    this.#hasWarned ||= Reflect.get(this.controller, "purgeFailure") !== undefined;
    return this.#hasWarned;
  }

  #closeForm(): void {
    this.#form?.abort();
    this.#form = undefined;
  }

  #wait(what: string, delay: number): Promise<void> {
    return new Promise((resolve) => {
      this.page.after(what, delay, resolve);
    });
  }

  #retryLogout(): void {
    if (this.#isRetrying) return;
    this.#isRetrying = true;
    void this.#wait("signs out again", PATIENCE_MS).then(() => {
      this.#isRetrying = false;
      const state = this.controller.getSnapshot();
      if (state.kind === "login" && state.logoutFailed && !state.signingOut) void this.logout();
    });
  }

  #waitForOthers(): void {
    const state = this.controller.getSnapshot();
    void this.#wait("waits for the end of the sign-out", SIGNING_OUT_MS).then(() => {
      if (this.controller.getSnapshot() === state) this.options.stuck();
    });
  }

  /** `ClerkLogin`: a user who is still signed in at the provider gets a new session without a question. */
  async #signIn(signal: AbortSignal): Promise<void> {
    const { page, options } = this;
    const { provider, browser, user, simulation, production } = options;
    const failure = (await this.authInfo.load()).match({
      ok: () => undefined,
      err: (error) => error,
    });
    if (failure) {
      await this.#wait("loads the page again", PATIENCE_MS);
      return signal.aborted ? undefined : options.reload();
    }
    while (!signal.aborted) {
      if (!provider.isSignedIn(browser)) {
        const id = simulation.uniqueId(`${page.id} sign-in`);
        await this.#wait("signs in", Number(simulation.choose(`hesitation:${id}`, HESITATION)));
        if (signal.aborted) return;
        // Another page of the browser can have been faster.
        if (!provider.isSignedIn(browser))
          await provider.signIn(page, browser, user).catch(() => undefined);
        continue;
      }
      await production.resume.resumeClerkSession({
        getToken: () => this.token(),
        establish: (token) => production.http.exchangeSession(token),
        signal,
        onSignedIn: () => this.controller.start(),
        onError: (message) => page.note(`cannot sign in: ${message}`),
      });
      await this.#wait("signs in again", PATIENCE_MS);
    }
  }
}

/** Gets a session for a client that is no page. Its user tries until it works. */
export async function signInDevice(
  device: Generation,
  { provider, browser, user, production }: Omit<SignInOptions, "stuck" | "signsOut" | "signedOut">,
): Promise<void> {
  while (true) {
    if (!provider.isSignedIn(browser))
      await provider.signIn(device, browser, user).catch(() => undefined);
    const token = await provider.tokenFor(device, browser).catch(() => null);
    const exchanged = token && (await production.http.exchangeSession(token));
    if (exchanged && exchanged.match({ ok: () => true, err: () => false })) return;
    await new Promise<void>((resolve) => {
      device.after("signs in again", PATIENCE_MS, resolve);
    });
  }
}
