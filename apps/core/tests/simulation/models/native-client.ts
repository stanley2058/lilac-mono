import type {
  BootstrapInput,
  BootstrapReply,
  NativeInput,
  NativeThread,
} from "@stanley2058/lilac-client-protocol";
import type { Generation, Simulation } from "../engine/simulation";
import {
  OWNER,
  type ClientThread,
  type NativeProduction,
  type SimulatedClient,
  type SubmitOutcome,
  type WebCache,
  type WebSession,
} from "../native-production";
import type { BrowserChannel } from "./browser-channel";
import type { BrowserLocks } from "./browser-locks";
import { PageHttp, type CookieJar, type Credentials } from "./browser-http";
import { pageOf, type BrowserPage } from "./browser-page";
import type { BrowserProfile } from "./browser-storage";
import { INSTALLATION } from "./native-core";
import { NativePage, type PageEvents } from "./native-page";
import { PageSignIn, SESSION_COOKIE, signInDevice, type SignInOptions } from "./native-sign-in";
import { ThreadList } from "./native-thread-list";
import { ORIGIN, type SimulatedWebServer } from "./web-server";

const HEADERS = { origin: ORIGIN };
/** How long a user waits before pressing the button that sends or starts again. */
const PATIENCE_MS = 3_000;
const ATTEMPTS = 20;

type DeviceSignIn = Pick<SignInOptions, "provider" | "browser" | "user" | "reload">;

export type ClientInput = {
  readonly simulation: Simulation;
  readonly native: NativeProduction;
  readonly web: SimulatedWebServer;
};

function readBootstrap({ native, web }: ClientInput, generation: Generation) {
  return async (input: BootstrapInput): Promise<BootstrapReply> => {
    const query = new URLSearchParams();
    if (input.threadId) query.set("threadId", input.threadId);
    if (input.checkpoint) query.set("checkpoint", JSON.stringify(input.checkpoint));
    if (input.catalogRevision) query.set("catalogRevision", input.catalogRevision);
    const { status, body } = await web.request(generation, {
      operation: "bootstrap",
      url: `/api/bootstrap?${query}`,
      headers: HEADERS,
    });
    if (status !== 200) throw new Error(`HTTP ${status}`);
    return native.webHttp.decodeWebBootstrap(JSON.parse(new TextDecoder().decode(body))).match({
      ok: (decoded) => decoded,
      err: (error) => {
        throw error;
      },
    });
  };
}

/** One life of a client with its user, who opens conversations and sends messages. */
export class ClientSession {
  #client: SimulatedClient | undefined;
  #list: ThreadList | undefined;
  /** Counts how often this client went online. */
  connections = 0;
  /** Only a tab has one. The client of its own sends without the page's code. */
  page: NativePage | undefined;
  /** Only a tab of a case with sessions has one. */
  signIn: PageSignIn | undefined;
  /** When the client of now was new. */
  usedSince = 0;

  constructor(
    readonly generation: Generation,
    readonly name: string,
    /** The address of the page. A browser keeps it when it opens a tab again. */
    readonly location: { threadId: string | undefined },
    private readonly native: NativeProduction,
    readonly user = OWNER,
  ) {}

  get client(): SimulatedClient | undefined {
    return this.#client;
  }

  get list(): ThreadList | undefined {
    return this.#list;
  }

  /** Undefined while the page shows no conversation, as after a deletion. */
  get threadId(): string | undefined {
    return this.location.threadId;
  }

  get browser(): BrowserPage {
    return pageOf(this.generation);
  }

  use(client: SimulatedClient, listed: readonly NativeThread[] = []): ThreadList {
    this.#client = client;
    this.usedSince = this.generation.simulation.now;
    if (client.connectionState === "online") this.connections += 1;
    client.subscribe((event) => {
      if (event.kind === "connection" && event.state === "online") this.connections += 1;
    });
    this.#list = new ThreadList(this.native, client, listed, {
      selected: () => this.location.threadId,
      leave: () => void this.open(undefined),
      forget: (threadId) => this.page?.forget(threadId),
    });
    return this.#list;
  }

  /** The page with the conversations makes way for the one to sign in, and writes what it still has. */
  unmount(cache: WebCache): void {
    if (!this.page) return;
    this.page.files.stop();
    this.page = undefined;
    this.#client = undefined;
    this.#list = undefined;
    queueMicrotask(() => void cache.flushDrafts());
  }

  /** `serverActive` in `Chat.tsx` */
  isBusy(threadId: string): boolean {
    if (this.#list?.threads.find(({ id }) => id === threadId)?.activeRunId !== undefined)
      return true;
    const view = this.threads().get(threadId);
    const last = view?.slotIds.at(-1);
    const slot = last === undefined ? undefined : view!.get(last);
    return slot?.kind === "ready" && (slot.state === "pending" || slot.state === "running");
  }

  usePage(session: WebSession, cache: WebCache, events: PageEvents): void {
    const { generation, native } = this;
    const { client, scope, initial } = session;
    const list = this.use(client, initial.threads.items);
    this.page = new NativePage({
      native,
      client,
      cache,
      scope,
      list,
      events,
      uuid: () => generation.uuid(),
      isBusy: (threadId) => this.isBusy(threadId),
      open: (threadId) => void this.open(threadId),
      warn: (message) => generation.note(`warns its user: ${message}`),
    });
    void this.page.restore();
  }

  /** The conversations in memory. Asking the client for one would count as opening it. */
  threads(): ReadonlyMap<string, ClientThread> {
    if (!this.#client) return new Map();
    return Reflect.get(this.#client, "stores") as Map<string, ClientThread>;
  }

  async open(threadId: string | undefined): Promise<void> {
    this.location.threadId = threadId;
    await this.#client?.selectThread(threadId);
  }

  /** Sends again what may not have arrived, as a user does. */
  async send(input: NativeInput, heard: (kind: SubmitOutcome["kind"]) => void): Promise<string> {
    const client = this.#client;
    if (!client) return "not sent";
    let outcome = await client.submit(input);
    heard(outcome.kind);
    for (let attempt = 0; outcome.kind === "uncertain" && attempt < ATTEMPTS; attempt += 1) {
      await new Promise<void>((resolve) => {
        this.generation.after("sends again", PATIENCE_MS, resolve);
      });
      // It forgets everything of its user, so another client would have to ask again.
      if (client.connectionState === "logged-out") return "signed out";
      outcome = await client.retry(input.commandId);
      heard(outcome.kind);
    }
    return outcome.error?.message ?? outcome.kind;
  }
}

type Listener = (this: AbortSignal, event: Event) => unknown;

/**
 * Reports the rejection of an async abort listener. The runtime reports it outside every promise, where a
 * test runner takes it for a failure of its own test. It also removes the listeners at the end of a case,
 * because Bun keeps a signal of `AbortSignal.any`, and all that its listeners hold, until it aborts.
 */
export function followAbortListeners(onRejection: (error: unknown) => void): Disposable {
  const followed = new WeakMap<Listener, Listener>();
  const removals: Array<() => void> = [];
  const follow = (listener: Listener): Listener => {
    const known = followed.get(listener);
    if (known) return known;
    const following: Listener = function (event) {
      void Promise.resolve(listener.call(this, event)).catch(onRejection);
    };
    followed.set(listener, following);
    return following;
  };
  const { addEventListener, removeEventListener } = EventTarget.prototype;
  const through = (
    method: typeof addEventListener,
    signal: AbortSignal,
    [type, listener, options]: readonly unknown[],
  ): void => {
    const passed = typeof listener === "function" ? follow(listener as Listener) : listener;
    Reflect.apply(method, signal, [type, passed, options]);
  };
  Object.assign(AbortSignal.prototype, {
    addEventListener(this: AbortSignal, ...input: readonly unknown[]): void {
      through(addEventListener, this, input);
      removals.push(() => through(removeEventListener, this, input));
    },
    removeEventListener(this: AbortSignal, ...input: readonly unknown[]): void {
      through(removeEventListener, this, input);
    },
  });
  return {
    [Symbol.dispose]() {
      Reflect.deleteProperty(AbortSignal.prototype, "addEventListener");
      Reflect.deleteProperty(AbortSignal.prototype, "removeEventListener");
      for (const remove of removals) remove();
    },
  };
}

export function bootTab(
  input: ClientInput,
  session: ClientSession,
  options: {
    readonly profile: BrowserProfile;
    readonly cookies: CookieJar;
    readonly locks: BrowserLocks;
    readonly maxThreads: number;
    readonly events: PageEvents;
    /** The pages of the browser tell each other about the end of a session. */
    readonly channel?: BrowserChannel;
    readonly signIn?: Omit<SignInOptions, "simulation" | "production">;
  },
): void {
  const { native, web, simulation } = input;
  const { generation, location, browser } = session;
  const http = new PageHttp(web, generation, options.cookies);
  browser.http = http;
  const cache = new native.webCache.WebNativeCache({
    indexedDB: options.profile.forTab(generation),
    maxThreads: options.maxThreads,
    locks: options.locks.forPage(generation),
  });
  const controller = new native.webBootstrap.WebSessionController({
    cache,
    openSocket: () => web.connect(generation, http.headers),
    openHttp: () => simulation.defect("The web client asked for the HTTP transport"),
    bootstrap: native.webHttp.readBootstrap,
    currentUrl: () => new URL(location.threadId ? `/threads/${location.threadId}` : "/", ORIGIN),
    channel: options.channel?.open(generation) ?? null,
  });
  if (options.signIn)
    session.signIn = new PageSignIn(generation, controller, {
      ...options.signIn,
      simulation,
      production: native.signIn,
    });
  let stopWatching: (() => void) | undefined;
  controller.subscribe(() => {
    const state = controller.getSnapshot();
    if (state.kind === "offline")
      generation.after("starts again", PATIENCE_MS, () => void controller.start());
    if (state.kind === "login") {
      if (!session.signIn) simulation.defect(`${generation.id} was signed out`);
      stopWatching?.();
      stopWatching = undefined;
      return session.unmount(cache);
    }
    if (state.kind !== "ready" || state.session.client === session.client) return;
    stopWatching?.();
    session.usePage(state.session, cache, options.events);
    session.signIn?.uses(state.session.client);
    stopWatching = native.connectionLifecycle.watchConnectionLifecycle(
      state.session.client,
      session.browser.document,
      session.browser.window,
    );
  });
  void controller.start();
}

export function bootIndependent(
  input: ClientInput,
  session: ClientSession,
  options: {
    readonly caches: boolean;
    /** Core takes a client without any for one of the owner. */
    readonly credentials?: Credentials;
  },
): void {
  const { native, web } = input;
  const { generation, browser } = session;
  const http = options.credentials && new PageHttp(web, generation, options.credentials);
  browser.http = http;
  const client = new native.client.NativeClient({
    scope: {
      installationId: INSTALLATION,
      principalId: session.user,
      protocolVersion: 1,
      projectionVersion: 1,
    },
    transport: "websocket",
    openSocket: () => web.connect(generation, http?.headers ?? HEADERS),
    bootstrap: http ? native.webHttp.readBootstrap : readBootstrap(input, generation),
    ...(options.caches ? { cache: new native.client.MemoryNativeCache() } : {}),
  });
  session.use(client);
  native.connectionLifecycle.watchConnectionLifecycle(
    client,
    session.browser.document,
    session.browser.window,
  );
  void client.start(session.threadId);
}

/** A client of its own on another device, with a session of its own. Without one, its user signs in first. */
export async function bootDevice(
  input: ClientInput,
  session: ClientSession,
  options: { readonly caches: boolean; readonly cookies: CookieJar; readonly signIn: DeviceSignIn },
): Promise<void> {
  const { native, web, simulation } = input;
  const { generation, browser } = session;
  browser.http = new PageHttp(web, generation, options.cookies);
  const signIn = { ...options.signIn, simulation, production: native.signIn };
  if (!options.cookies.value(SESSION_COOKIE)) await signInDevice(generation, signIn);
  bootIndependent(input, session, { caches: options.caches, credentials: options.cookies });
  session.client!.subscribe((event) => {
    if (event.kind !== "connection" || event.state !== "logged-out") return;
    void signInDevice(generation, signIn).then(() => signIn.reload());
  });
}
