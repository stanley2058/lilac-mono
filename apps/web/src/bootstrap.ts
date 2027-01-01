import { threadIdFromUrl } from "./thread-location";
import { NativeClient, type CacheScope } from "@stanley2058/lilac-client";
import type { BootstrapInput, BootstrapReply } from "@stanley2058/lilac-client-protocol";
import { ORPCError } from "@orpc/client";
import { Result } from "better-result";
import { z } from "zod";
import { WebNativeCache } from "./cache";
import {
  logoutHttp,
  openNativeSocket,
  openNativeHttp,
  readBootstrap,
  nativeWebHttpFailure,
  WebRequestFailed,
} from "./http";
import { prepareWebConnection } from "./connection-credentials";

export type WebSession = {
  client: NativeClient;
  scope: CacheScope;
  initial: BootstrapReply;
  initialThreadId?: string;
};
export type WebState =
  | { kind: "starting" }
  | { kind: "ready"; session: WebSession }
  | { kind: "login"; message?: string; signingOut?: boolean; logoutFailed?: boolean }
  | { kind: "offline"; message: string };
export type WebSessionOptions = {
  cache?: WebNativeCache;
  openSocket?: () => WebSocket;
  openHttp?: typeof openNativeHttp;
  bootstrap?: typeof readBootstrap;
  socketBootstrap?: SocketBootstrap;
  logout?: () => Promise<Result<void, Error>>;
  currentUrl?: () => URL;
  channel?: BroadcastChannel | null;
};

/** The user signs out here, Core has ended the session, or another page says that its user signs out. */
type SessionEnd = "sign-out" | "ended" | "notice";

type SocketBootstrap = (
  rpc: NonNullable<NativeClient["rpc"]>,
  input: BootstrapInput,
  signal: AbortSignal,
) => Promise<BootstrapReply>;

export const webCache = new WebNativeCache();

function socketOpened(socket: WebSocket, signal: AbortSignal): Promise<boolean> {
  if (socket.readyState === WebSocket.OPEN) return Promise.resolve(true);
  if (socket.readyState !== WebSocket.CONNECTING || signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const finish = (opened: boolean) => {
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("close", onClose);
      signal.removeEventListener("abort", onClose);
      resolve(opened);
    };
    const onOpen = () => finish(true);
    const onClose = () => finish(false);
    socket.addEventListener("open", onOpen, { once: true });
    socket.addEventListener("close", onClose, { once: true });
    signal.addEventListener("abort", onClose, { once: true });
  });
}

function requestError(error: unknown): WebState {
  if (
    error instanceof ORPCError &&
    (error.code === "UNAUTHENTICATED" || error.code === "FORBIDDEN")
  ) {
    return { kind: "login", message: error.message };
  }
  return {
    kind: "offline",
    message: "Could not connect to Lilac. Your drafts are saved on this device.",
  };
}

/** Core said that nobody is signed in here. A proxy or an outage never counts. */
function isSignedOut(error: unknown): boolean {
  return error instanceof ORPCError && error.code === "UNAUTHENTICATED";
}

/** For how long another page can stay silent about the sign-out that it began. It may be gone. */
const SIGN_OUT_LIMIT_MS = 30_000;
const SIGN_OUT_UNFINISHED = "Could not finish signing out. Retry before leaving this device.";

/**
 * A page that stood still hears late, and its user can have signed in again since. In less than this time
 * nobody signs out, signs in and writes something.
 */
const NOTICE_FRESH_MS = 1_000;

/** The id tells when the sign-out began. Pages with older code ignore a notice with another field. */
function createSignoutId(): string {
  return `${Date.now()}:${crypto.randomUUID()}`;
}

/** An id from older code tells no time. */
function isFreshSignout(id: string): boolean {
  const age = Date.now() - Number(/^(\d+):/u.exec(id)?.[1]);
  return age >= 0 && age <= NOTICE_FRESH_MS;
}

const sessionNoticeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("ending"), id: z.string().min(1).max(128) }),
  z.strictObject({
    kind: z.literal("ended"),
    id: z.string().min(1).max(128).optional(),
    failed: z.boolean().optional(),
  }),
]);
function decodeSessionNotice(value: unknown): z.infer<typeof sessionNoticeSchema> | undefined {
  const parsed = sessionNoticeSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function createSessionChannel(): BroadcastChannel | undefined {
  if (typeof BroadcastChannel === "undefined") return undefined;
  return Result.try({
    try: () => new BroadcastChannel("lilac-session"),
    catch: () => undefined,
  }).unwrapOr(undefined);
}

export class WebSessionController {
  private state: WebState = { kind: "starting" };
  private readonly listeners = new Set<() => void>();
  private epoch = 0;
  private disposed = false;
  private readonly pendingSignouts = new Set<string>();
  private readonly signoutLimits = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly givenUpSignouts = new Set<string>();
  private logoutFailed = false;
  private logoutTask: Promise<void> | undefined;
  private active: NativeClient | undefined;
  private activeScope: CacheScope | undefined;
  private stopEvents: (() => void) | undefined;
  private startup = new AbortController();
  private cleanup: Promise<void> = Promise.resolve();
  private purgeFailure: string | undefined;
  private readonly saves = new Set<Promise<void>>();
  private readonly cache: WebNativeCache;
  private readonly openSocket: () => WebSocket;
  private readonly openHttp: typeof openNativeHttp;
  private readonly fetchBootstrap: typeof readBootstrap;
  private readonly socketBootstrap: SocketBootstrap;
  private readonly endRemoteSession: () => Promise<Result<void, Error>>;
  private readonly currentUrl: () => URL;
  private readonly channel: BroadcastChannel | undefined;

  constructor(options: WebSessionOptions = {}) {
    this.cache = options.cache ?? webCache;
    this.openSocket = options.openSocket ?? openNativeSocket;
    this.openHttp = options.openHttp ?? openNativeHttp;
    this.fetchBootstrap = options.bootstrap ?? readBootstrap;
    this.socketBootstrap =
      options.socketBootstrap ?? ((rpc, input, signal) => rpc.bootstrap.get(input, { signal }));
    this.endRemoteSession = options.logout ?? logoutHttp;
    this.currentUrl = options.currentUrl ?? (() => new URL(location.href));
    this.channel =
      options.channel === undefined ? createSessionChannel() : (options.channel ?? undefined);
    this.channel?.addEventListener("message", this.receiveSessionEvent);
  }
  private readonly receiveSessionEvent = (event: MessageEvent<unknown>): void => {
    const notice = decodeSessionNotice(event.data);
    if (!notice) return;
    if (notice.kind === "ending") return this.beginSignout(notice.id);
    this.endSignout(notice.id, notice.failed ?? false);
  };
  private beginSignout(id: string): void {
    if (!isFreshSignout(id)) return this.active?.reconnect();
    this.settleSignout(id);
    this.pendingSignouts.add(id);
    this.signoutLimits.set(
      id,
      setTimeout(() => this.giveUpSignout(id), SIGN_OUT_LIMIT_MS),
    );
    void this.clearSession("notice");
  }
  /** Removes nothing. The first notice has, and this one can come after a new session began. */
  private endSignout(id: string | undefined, failed: boolean): void {
    if (id && this.pendingSignouts.has(id)) {
      this.settleSignout(id);
      return this.showSignoutEnd(failed);
    }
    if (id && this.givenUpSignouts.delete(id)) {
      // Its user has signed out here since, and can have signed in again.
      if (this.logoutFailed) this.showSignoutEnd(failed);
      return;
    }
    if (failed) return this.active?.reconnect();
    this.checkSession();
  }
  private showSignoutEnd(failed: boolean): void {
    this.logoutFailed = failed;
    this.set({
      kind: "login",
      signingOut: this.pendingSignouts.size > 0,
      logoutFailed: failed,
      message: failed ? SIGN_OUT_UNFINISHED : this.purgeFailure,
    });
  }
  /** Core has told another page that its session ended. Only Core knows whether this one has a newer one. */
  private checkSession(): void {
    if (this.active) return this.active.reconnect();
    if (this.logoutFailed) this.showSignoutEnd(false);
  }
  private settleSignout(id: string): void {
    this.pendingSignouts.delete(id);
    clearTimeout(this.signoutLimits.get(id));
    this.signoutLimits.delete(id);
  }
  /** The user can then sign out here. The notice has removed everything, and a new page may have begun since. */
  private giveUpSignout(id: string): void {
    this.settleSignout(id);
    this.givenUpSignouts.add(id);
    this.showSignoutEnd(true);
  }
  getSnapshot = (): WebState => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  private set(state: WebState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
  async start(): Promise<void> {
    if (this.disposed || this.pendingSignouts.size || this.logoutFailed) return;
    const epoch = ++this.epoch;
    this.startup.abort();
    this.startup = new AbortController();
    const signal = this.startup.signal;
    this.stopEvents?.();
    this.stopEvents = undefined;
    const previous = this.active;
    this.active = undefined;
    await previous?.dispose();
    await this.cleanup;
    if (epoch !== this.epoch) return;
    const result = await Result.tryPromise({
      try: () => this.startSession(epoch, signal),
      catch: (error) => ({ state: requestError(error), signedOut: isSignedOut(error) }),
    });
    if (epoch !== this.epoch) return;
    if (result.isErr()) {
      if (result.error.signedOut) this.purgeEverything();
      await this.settleStartFailure(result.error.state);
    }
  }
  /** Without a stored user, nobody could tell later whose drafts these are. */
  private purgeEverything(): void {
    const saves = [...this.saves];
    this.cleanup = this.cleanup.then(() => this.purgeSession(undefined, undefined, saves, "ended"));
  }
  private async settleStartFailure(failure: WebState): Promise<void> {
    this.stopEvents?.();
    this.stopEvents = undefined;
    const active = this.active;
    this.active = undefined;
    this.set(failure);
    await active?.dispose();
  }
  private async startSession(epoch: number, signal: AbortSignal): Promise<void> {
    const threadId = threadIdFromUrl(this.currentUrl());
    const cached = await this.cache.readLatestBootstrap();
    if (epoch !== this.epoch) return;
    if (cached) {
      const {
        selectedThread: _selected,
        selectedThreadUnavailable: _unavailable,
        ...initial
      } = cached.bootstrap;
      const session = this.create(cached.scope, initial, threadId, this.openSocket);
      this.set({ kind: "ready", session });
      await session.client.start(threadId);
      return;
    }
    const bootstrap = await this.fetchBootstrap({ threadId }, signal);
    if (epoch !== this.epoch) return;
    const scope: CacheScope = {
      installationId: bootstrap.installationId,
      principalId: bootstrap.viewer.id,
      protocolVersion: 1,
      projectionVersion: 1,
    };
    const session = this.create(scope, bootstrap, threadId, this.openSocket, bootstrap);
    this.set({ kind: "ready", session });
    await session.client.start(threadId);
  }
  private create(
    scope: CacheScope,
    initial: BootstrapReply,
    initialThreadId: string | undefined,
    openSocket: () => WebSocket,
    prefetched?: BootstrapReply,
  ): WebSession {
    let socket: WebSocket | undefined;
    let pending = prefetched;
    const client: NativeClient = new NativeClient({
      scope,
      transport: initial.transport,
      openHttp: this.openHttp,
      cache: this.cache,
      openSocket: () => {
        socket = openSocket();
        return socket;
      },
      bootstrap: async (input, signal) => {
        const reply = pending;
        pending = undefined;
        return reply ?? this.connectionBootstrap(client, socket, input, signal);
      },
      prepareConnection: prepareWebConnection,
      networkUnavailable: () => navigator.onLine === false,
    });
    if (initial.catalog.kind === "catalog") client.catalogs.put(scope, initial.catalog.catalog);
    if (initialThreadId && initial.selectedThread)
      client.thread(initialThreadId).replay(initial.selectedThread);
    this.active = client;
    this.activeScope = scope;
    this.stopEvents = client.subscribe((event) => {
      if (this.active !== client) return;
      if (event.kind === "connection" && event.state === "logged-out") {
        void this.clearSession("ended");
        return;
      }
      if (event.kind !== "bootstrap") return;
      const catalog = client.catalogs.get(scope);
      const snapshot: BootstrapReply = catalog
        ? { ...event.bootstrap, catalog: { kind: "catalog", catalog } }
        : event.bootstrap;
      const save = this.saveSnapshot(this.epoch, client, scope, snapshot);
      this.saves.add(save);
      void save.then(() => {
        this.saves.delete(save);
      });
    });
    return { client, scope, initial, initialThreadId };
  }
  private async connectionBootstrap(
    client: NativeClient,
    socket: WebSocket | undefined,
    input: BootstrapInput,
    signal: AbortSignal,
  ): Promise<BootstrapReply> {
    const rpc = client.rpc;
    // A resumed page can reuse a pooled HTTP connection that died in the background, while each
    // socket opens a new connection.
    if (
      client.currentTransport === "websocket" &&
      socket &&
      rpc &&
      (await socketOpened(socket, signal))
    )
      return this.socketBootstrap(rpc, input, signal);
    if (signal.aborted)
      return nativeWebHttpFailure(
        new WebRequestFailed({ code: "canceled", message: "Request canceled" }),
      );
    // Browsers hide the status of a rejected upgrade, so HTTP reports whether the session ended.
    return this.fetchBootstrap(input, signal);
  }
  private async saveSnapshot(
    epoch: number,
    client: NativeClient,
    scope: CacheScope,
    snapshot: BootstrapReply,
  ): Promise<void> {
    if (epoch !== this.epoch || this.active !== client) return;
    const result = await Result.tryPromise({
      try: () => this.cache.saveBootstrap(scope, snapshot),
      catch: () => undefined,
    });
    result.match({ ok: () => {}, err: () => {} });
  }
  logout(providerOperation?: () => Promise<Result<void, Error>>): Promise<void> {
    if (this.logoutTask) return this.logoutTask;
    const task = this.performLogout(providerOperation);
    this.logoutTask = task;
    void task.then(() => {
      if (this.logoutTask === task) this.logoutTask = undefined;
    });
    return task;
  }
  private async performLogout(
    providerOperation?: () => Promise<Result<void, Error>>,
  ): Promise<void> {
    const id = createSignoutId();
    this.pendingSignouts.add(id);
    this.broadcast({ kind: "ending", id });
    const remote = Result.tryPromise({
      try: () => this.endRemoteSession(),
      catch: () => new Error("Could not sign out of Lilac. Retry before leaving this device."),
    });
    const provider = Result.tryPromise({
      try: () => providerOperation?.() ?? Promise.resolve(Result.ok()),
      catch: () => new Error("Could not sign out of the authentication provider. Try again."),
    });
    await this.clearSession("sign-out");
    const [result, providerResult] = await Promise.all([remote, provider]);
    const remoteMessage = result
      .andThen((value) => value)
      .match({
        ok: () => undefined,
        err: () => "Could not sign out of Lilac. Retry before leaving this device.",
      });
    const providerMessage = providerResult
      .andThen((value) => value)
      .match({ ok: () => undefined, err: (error) => error.message });
    this.logoutFailed = !!(remoteMessage ?? providerMessage);
    this.pendingSignouts.delete(id);
    this.broadcast({ kind: "ended", id, failed: this.logoutFailed });
    if (!this.disposed)
      this.set({
        kind: "login",
        signingOut: this.pendingSignouts.size > 0,
        logoutFailed: this.logoutFailed,
        message: remoteMessage ?? providerMessage ?? this.purgeFailure,
      });
  }
  private broadcast(notice: z.infer<typeof sessionNoticeSchema>): void {
    Result.try({ try: () => this.channel?.postMessage(notice), catch: () => undefined }).match({
      ok: () => {},
      err: () => {},
    });
  }
  private clearSession(cause: SessionEnd): Promise<void> {
    ++this.epoch;
    this.startup.abort();
    const client = this.active;
    const scope = this.activeScope;
    this.active = undefined;
    this.activeScope = undefined;
    this.stopEvents?.();
    this.stopEvents = undefined;
    this.set({
      kind: "login",
      signingOut: this.pendingSignouts.size > 0,
      logoutFailed: this.logoutFailed,
      ...(this.logoutFailed ? { message: SIGN_OUT_UNFINISHED } : {}),
    });
    if (cause === "ended") this.broadcast({ kind: "ended" });
    const saves = [...this.saves];
    this.cleanup = this.cleanup.then(() => this.purgeSession(client, scope, saves, cause));
    return this.cleanup;
  }
  private async purgeSession(
    client: NativeClient | undefined,
    scope: CacheScope | undefined,
    saves: Promise<void>[],
    cause: SessionEnd,
  ): Promise<void> {
    const result = await Result.tryPromise({
      try: async () => {
        const loggedOut = client?.logout();
        // Another page can still store its last text during a sign-out, and nobody can sign in before its
        // end. In the other cases a later purge could remove what a new session has stored since.
        if (cause === "sign-out") await loggedOut;
        await Promise.all(saves);
        await (scope ? this.cache.purge(scope) : this.cache.purgeAll());
        await loggedOut;
      },
      catch: () =>
        "This browser could not delete its copies of your conversations. Clear this site's data to remove them.",
    });
    this.purgeFailure = result.match({ ok: () => undefined, err: (message) => message });
    if (this.purgeFailure && this.state.kind === "login" && !this.state.message)
      this.set({ ...this.state, message: this.purgeFailure });
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    ++this.epoch;
    this.startup.abort();
    this.stopEvents?.();
    this.stopEvents = undefined;
    const active = this.active;
    this.active = undefined;
    this.channel?.removeEventListener("message", this.receiveSessionEvent);
    for (const id of [...this.signoutLimits.keys()]) this.settleSignout(id);
    await active?.dispose();
    await this.cleanup;
    await Promise.all(this.saves);
    await this.logoutTask;
    this.channel?.close();
  }
}
