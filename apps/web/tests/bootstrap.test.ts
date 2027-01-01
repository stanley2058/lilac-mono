import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { ORPCError } from "@orpc/client";
import { Result } from "better-result";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { createNativeHttpRPC, type CacheScope } from "@stanley2058/lilac-client";
import type { BootstrapReply } from "@stanley2058/lilac-client-protocol";
import { WebSessionController, type WebSessionOptions } from "../src/bootstrap";
import { WebNativeCache } from "../src/cache";

globalThis.IDBKeyRange = IDBKeyRange;

const scope: CacheScope = {
  installationId: "install",
  principalId: "owner",
  protocolVersion: 1,
  projectionVersion: 1,
};
const checkpoint = {
  protocolVersion: 1 as const,
  historyGeneration: 0,
  projectionRevision: 1,
  cursor: "cursor",
};
const bootstrap: BootstrapReply = {
  installationId: "install",
  viewer: { id: "owner", displayName: "Owner", role: "owner", toolMode: "full" },
  threads: { items: [] },
  catalogCursor: "catalog",
  catalog: {
    kind: "catalog",
    catalog: { revision: "catalog", models: [], commands: [], skills: [] },
  },
};
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function setup(options: WebSessionOptions = {}) {
  const opened: WebSocket[] = [];
  const cache = options.cache ?? new WebNativeCache({ indexedDB: null });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (server.upgrade(request)) return;
      return new Response(null, { status: 400 });
    },
    websocket: { message() {} },
  });
  cleanup.push(() => {
    void server.stop(true);
    cache.close();
  });
  const fetchBootstrap = options.bootstrap ?? (async () => bootstrap);
  const controller = new WebSessionController({
    cache,
    openSocket: () => {
      const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
      opened.push(socket);
      return socket;
    },
    openHttp: () => createNativeHttpRPC({ url: server.url }),
    socketBootstrap: (_rpc, input, signal) => fetchBootstrap(input, signal),
    logout: async () => Result.ok(),
    currentUrl: () => new URL("http://localhost/threads/selected"),
    channel: null,
    ...options,
    bootstrap: fetchBootstrap,
  });
  cleanup.push(() => controller.dispose());
  return { controller, cache, opened };
}

/** As a page names a sign-out that began then. */
function signOutId(name: string, at = Date.now()) {
  return `${at}:${name}`;
}

/** Its purges begin at once, and end when the test lets them. */
function slowToPurge(factory: IDBFactory) {
  const purging = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  class SlowCache extends WebNativeCache {
    override async purge(identity: CacheScope): Promise<void> {
      const purged = super.purge(identity);
      purging.resolve();
      await release.promise;
      await purged;
    }
  }
  return {
    cache: new SlowCache({ indexedDB: factory, draftWriteDelayMs: 0 }),
    purging,
    release,
  };
}

describe("WebSessionController", () => {
  test("cold deep link reads deployment policy before opening a socket", async () => {
    const response = Promise.withResolvers<BootstrapReply>();
    const requested = Promise.withResolvers<void>();
    const inputs: unknown[] = [];
    const test = setup({
      bootstrap: async (input) => {
        inputs.push(input);
        requested.resolve();
        return response.promise;
      },
    });
    const starting = test.controller.start();
    await requested.promise;
    expect(test.opened).toHaveLength(0);
    expect(inputs).toEqual([{ threadId: "selected" }]);
    expect(test.controller.getSnapshot().kind).toBe("starting");
    response.resolve({ ...bootstrap, selectedThread: { kind: "window", checkpoint, slots: [] } });
    await starting;
    expect(test.controller.getSnapshot().kind).toBe("ready");
    expect(inputs).toHaveLength(1);
    expect(test.opened).toHaveLength(1);
  });

  test("cached shell never associates another thread's saved transcript with the URL", async () => {
    const cache = new WebNativeCache({ indexedDB: null });
    await cache.saveBootstrap(scope, {
      ...bootstrap,
      selectedThread: {
        kind: "window",
        checkpoint,
        slots: [{ kind: "ready", slotId: "wrong", turnId: "wrong", position: 0, messages: [] }],
      },
    });
    await cache.commit(scope, "selected", {
      checkpoint,
      replace: true,
      remove: [],
      put: [
        {
          revision: 1,
          slot: { kind: "ready", slotId: "correct", turnId: "correct", position: 0, messages: [] },
        },
      ],
    });
    const response = Promise.withResolvers<BootstrapReply>();
    const requested = Promise.withResolvers<void>();
    const test = setup({
      cache,
      bootstrap: async (input) => {
        expect(input.checkpoint).toEqual(checkpoint);
        requested.resolve();
        return response.promise;
      },
    });
    const starting = test.controller.start();
    await requested.promise;
    const state = test.controller.getSnapshot();
    expect(state.kind).toBe("ready");
    if (state.kind === "ready") {
      expect(state.session.initial.selectedThread).toBeUndefined();
      expect(state.session.client.thread("selected").get("correct")).toBeDefined();
      expect(state.session.client.thread("selected").get("wrong")).toBeUndefined();
    }
    response.resolve({ ...bootstrap, selectedThread: { kind: "unchanged", checkpoint } });
    await starting;
  });

  test("logout aborts a cold request and fences a provider that resolves after cancellation", async () => {
    const response = Promise.withResolvers<BootstrapReply>();
    const requested = Promise.withResolvers<AbortSignal | undefined>();
    const test = setup({
      bootstrap: async (_input, signal) => {
        requested.resolve(signal);
        return response.promise;
      },
    });
    const starting = test.controller.start();
    const signal = await requested.promise;
    await test.controller.logout();
    expect(signal?.aborted).toBe(true);
    expect(test.opened).toHaveLength(0);
    response.resolve(bootstrap);
    await starting;
    expect(test.controller.getSnapshot().kind).toBe("login");
    expect(await test.cache.readLatestBootstrap()).toBeUndefined();
  });

  test("a cached session bootstraps over its new socket instead of pooled HTTP", async () => {
    const cache = new WebNativeCache({ indexedDB: null });
    await cache.saveBootstrap(scope, bootstrap);
    const transports: string[] = [];
    const test = setup({
      cache,
      bootstrap: async () => {
        transports.push("http");
        return bootstrap;
      },
      socketBootstrap: async () => {
        transports.push("socket");
        return bootstrap;
      },
    });
    await test.controller.start();
    const state = test.controller.getSnapshot();
    if (state.kind !== "ready") throw new Error("Session did not start");
    state.session.client.reconnect();
    const recovered = Promise.withResolvers<void>();
    state.session.client.subscribe((event) => {
      if (event.kind === "connection" && event.state === "online") recovered.resolve();
    });
    await recovered.promise;
    expect(transports).toEqual(["socket", "socket"]);
  });

  test("a socket that cannot open falls back to HTTP so an ended session is reported", async () => {
    const cache = new WebNativeCache({ indexedDB: null });
    await cache.saveBootstrap(scope, bootstrap);
    const transports: string[] = [];
    const test = setup({
      cache,
      openSocket: () => new WebSocket("ws://127.0.0.1:1"),
      bootstrap: async () => {
        transports.push("http");
        throw new ORPCError("UNAUTHENTICATED");
      },
      socketBootstrap: async () => {
        transports.push("socket");
        return bootstrap;
      },
    });
    const ended = Promise.withResolvers<void>();
    test.controller.subscribe(() => {
      if (test.controller.getSnapshot().kind === "login") ended.resolve();
    });
    await test.controller.start();
    await ended.promise;
    expect(transports).toEqual(["http", "http"]);
    expect(await cache.readLatestBootstrap()).toBeUndefined();
  });

  test("a late bootstrap cache write is drained then purged by logout", async () => {
    const saving = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    class DelayedCache extends WebNativeCache {
      override async saveBootstrap(identity: CacheScope, value: BootstrapReply): Promise<void> {
        saving.resolve();
        await release.promise;
        await super.saveBootstrap(identity, value);
      }
    }
    const cache = new DelayedCache({ indexedDB: null });
    const test = setup({ cache });
    await test.controller.start();
    await saving.promise;
    const logout = test.controller.logout();
    expect(test.controller.getSnapshot().kind).toBe("login");
    release.resolve();
    await logout;
    expect(await cache.readLatestBootstrap()).toBeUndefined();
  });

  test("changing authenticated account purges the prior account's caches", async () => {
    const cache = new WebNativeCache({ indexedDB: null, draftWriteDelayMs: 0 });
    await cache.saveBootstrap(scope, bootstrap);
    await cache.saveDraft(scope, "selected", { text: "private draft", skillIds: [] });
    const test = setup({
      cache,
      bootstrap: async () => ({ ...bootstrap, viewer: { ...bootstrap.viewer, id: "different" } }),
    });
    await test.controller.start();
    await test.controller.dispose();
    expect(test.controller.getSnapshot().kind).toBe("login");
    expect(await cache.readLatestBootstrap()).toBeUndefined();
    expect(await cache.readDraft(scope, "selected")).toMatchObject({ text: "", skillIds: [] });
  });

  test("cross-tab logout clears private display and cache without rebroadcasting", async () => {
    const name = `lilac-test-${crypto.randomUUID()}`;
    const a = setup({ channel: new BroadcastChannel(name) });
    const b = setup({ channel: new BroadcastChannel(name) });
    await a.controller.start();
    await b.controller.start();
    const cleared = Promise.withResolvers<void>();
    b.controller.subscribe(() => {
      if (b.controller.getSnapshot().kind === "login") cleared.resolve();
    });
    await a.controller.logout();
    await cleared.promise;
    await b.controller.dispose();
    expect(b.controller.getSnapshot().kind).toBe("login");
    expect(await b.cache.readLatestBootstrap()).toBeUndefined();
  });

  describe("another page hears from Core that its session ended", () => {
    async function signedInPage(reply: () => Promise<BootstrapReply>) {
      const name = `lilac-test-${crypto.randomUUID()}`;
      const other = new BroadcastChannel(name);
      cleanup.push(() => other.close());
      let asks = 0;
      const { controller, cache } = setup({
        channel: new BroadcastChannel(name),
        bootstrap: async () => {
          asks++;
          return asks === 1 ? bootstrap : reply();
        },
      });
      await controller.start();
      await cache.saveDraft(scope, "selected", { text: "new draft", skillIds: [] });
      return { controller, cache, other, asks: () => asks };
    }

    test("a page with a newer session asks Core, and keeps it and its drafts", async () => {
      const asked = Promise.withResolvers<void>();
      const { controller, cache, other } = await signedInPage(async () => {
        asked.resolve();
        return bootstrap;
      });
      other.postMessage({ kind: "ended" });
      await asked.promise;
      expect(controller.getSnapshot().kind).toBe("ready");
      expect((await cache.readDraft(scope, "selected")).text).toBe("new draft");
    });

    test("a page with the same session asks to sign in, and keeps nothing", async () => {
      const { controller, cache, other } = await signedInPage(async () => {
        throw new ORPCError("UNAUTHENTICATED");
      });
      const signedOut = Promise.withResolvers<void>();
      controller.subscribe(() => {
        if (controller.getSnapshot().kind === "login") signedOut.resolve();
      });
      other.postMessage({ kind: "ended" });
      await signedOut.promise;
      await controller.dispose();
      expect((await cache.readDraft(scope, "selected")).text).toBe("");
    });
  });

  describe("a notice of a sign-out", () => {
    const HOUR_MS = 60 * 60_000;
    async function page(hasSession: () => boolean, factory: IDBFactory | null = null) {
      const name = `lilac-test-${crypto.randomUUID()}`;
      const other = new BroadcastChannel(name);
      cleanup.push(() => other.close());
      const cache = new WebNativeCache({ indexedDB: factory, draftWriteDelayMs: 0 });
      let asks = 0;
      const changed = new Set<() => void>();
      const { controller } = setup({
        cache,
        channel: new BroadcastChannel(name),
        bootstrap: async () => {
          asks++;
          for (const check of changed) check();
          if (asks === 1 || hasSession()) return bootstrap;
          throw new ORPCError("UNAUTHENTICATED");
        },
      });
      await controller.start();
      await cache.saveDraft(scope, "selected", { text: "new draft", skillIds: [] });
      const until = (isDone: () => boolean) =>
        new Promise<void>((resolve) => {
          const check = () => isDone() && resolve();
          changed.add(check);
          cleanup.push(controller.subscribe(check));
          check();
        });
      const state = () => controller.getSnapshot();
      return { controller, cache, other, until, state, asks: () => asks };
    }
    const late = [
      ["that is an hour old", signOutId("late", Date.now() - HOUR_MS)],
      ["from a page with older code", crypto.randomUUID()],
    ] as const;

    test.each(late)("%s keeps a newer session and its drafts", async (_, id) => {
      const f = await page(() => true);
      for (const notice of [
        { kind: "ending", id },
        { kind: "ended", id, failed: false },
      ]) {
        const before = f.asks();
        f.other.postMessage(notice);
        await f.until(() => f.asks() > before);
      }
      expect(f.state().kind).toBe("ready");
      expect((await f.cache.readDraft(scope, "selected")).text).toBe("new draft");
    });

    test.each(late)("%s signs out when Core has no session", async (_, id) => {
      const f = await page(() => false);
      f.other.postMessage({ kind: "ending", id });
      f.other.postMessage({ kind: "ended", id, failed: false });
      await f.until(() => f.state().kind === "login");
      await f.controller.dispose();
      expect((await f.cache.readDraft(scope, "selected")).text).toBe("");
    });

    test("whose end comes late removes nothing that a newer session stored", async () => {
      const factory = new IDBFactory();
      const f = await page(() => true, factory);
      const id = signOutId("slow");
      f.other.postMessage({ kind: "ending", id });
      await f.until(() => f.state().kind === "login");
      const newer = new WebNativeCache({ indexedDB: factory, draftWriteDelayMs: 0 });
      cleanup.push(() => newer.close());
      // Its read waits for the removal that the first notice began.
      expect((await newer.readDraft(scope, "selected")).text).toBe("");
      await newer.saveDraft(scope, "selected", { text: "newer draft", skillIds: [] });

      f.other.postMessage({ kind: "ended", id, failed: false });
      await f.until(() => {
        const state = f.state();
        return state.kind === "login" && !state.signingOut;
      });
      await f.controller.dispose();
      const next = new WebNativeCache({ indexedDB: factory });
      cleanup.push(() => next.close());
      expect((await next.readDraft(scope, "selected")).text).toBe("newer draft");
    });

    test("tells when it began, in a form that older code reads", async () => {
      const f = await page(() => false);
      const notices: { kind: string; id: string; failed?: boolean }[] = [];
      const ended = Promise.withResolvers<void>();
      f.other.addEventListener(
        "message",
        ({ data }: MessageEvent<{ kind: string; id: string }>) => {
          notices.push(data);
          if (data.kind === "ended") ended.resolve();
        },
      );
      const before = Date.now();
      await f.controller.logout();
      await ended.promise;
      const id = expect.stringMatching(/^\d+:[0-9a-f-]{36}$/u);
      expect(notices).toEqual([
        { kind: "ending", id },
        { kind: "ended", id, failed: false },
      ]);
      expect(Number.parseInt(notices[0]!.id, 10)).toBeWithin(before, Date.now() + 1);
    });
  });

  test("a page whose session ended removes nothing that a newer session stores during its purge", async () => {
    const factory = new IDBFactory();
    const open = () => new WebNativeCache({ indexedDB: factory, draftWriteDelayMs: 0 });
    const { cache: first, purging, release } = slowToPurge(factory);
    let hasSession = true;
    const { controller } = setup({
      cache: first,
      bootstrap: async () => {
        if (hasSession) return bootstrap;
        throw new ORPCError("UNAUTHENTICATED");
      },
    });
    await controller.start();
    await first.saveDraft(scope, "selected", { text: "old draft", skillIds: [] });
    const active = controller.getSnapshot();
    if (active.kind !== "ready") throw new Error("The page is not ready");
    hasSession = false;
    active.session.client.reconnect();
    await purging.promise;
    // The page shows at once that its session ended, also while the browser is slow.
    expect(controller.getSnapshot().kind).toBe("login");

    const second = open();
    cleanup.push(() => second.close());
    await second.readLatestBootstrap();
    expect((await second.readDraft(scope, "selected")).text).toBe("");
    await second.saveDraft(scope, "selected", { text: "new draft", skillIds: [] });
    release.resolve();
    await controller.dispose();

    const third = open();
    cleanup.push(() => third.close());
    expect((await third.readDraft(scope, "selected")).text).toBe("new draft");
  });

  test("a sign-out removes what another page stores during its purge before it is gone", async () => {
    const factory = new IDBFactory();
    const { cache, purging, release } = slowToPurge(factory);
    const { controller } = setup({ cache });
    await controller.start();
    // Nothing that the page still stores delays its purges.
    await cache.readLatestBootstrap();
    const other = new WebNativeCache({ indexedDB: factory, draftWriteDelayMs: 0 });
    cleanup.push(() => other.close());
    const signedOut = controller.logout();
    await purging.promise;
    await other.readDraft(scope, "selected");
    await other.saveDraft(scope, "selected", { text: "last text", skillIds: [] });
    release.resolve();
    await signedOut;

    const next = new WebNativeCache({ indexedDB: factory });
    cleanup.push(() => next.close());
    expect((await next.readDraft(scope, "selected")).text).toBe("");
  });

  test("a sign-out whose page is gone can be repeated here", async () => {
    const name = `lilac-test-${crypto.randomUUID()}`;
    const other = new BroadcastChannel(name);
    cleanup.push(() => other.close());
    const { controller } = setup({ channel: new BroadcastChannel(name) });
    await controller.start();
    const states = () => {
      const changed = Promise.withResolvers<void>();
      cleanup.push(controller.subscribe(() => changed.resolve()));
      return changed.promise;
    };
    jest.useFakeTimers();
    cleanup.push(() => void jest.useRealTimers());
    const begun = states();
    other.postMessage({ kind: "ending", id: signOutId("gone") });
    await begun;
    jest.advanceTimersByTime(29_000);
    expect(controller.getSnapshot()).toMatchObject({ signingOut: true, logoutFailed: false });
    jest.advanceTimersByTime(1_000);
    expect(controller.getSnapshot()).toMatchObject({
      kind: "login",
      signingOut: false,
      logoutFailed: true,
      message: expect.stringContaining("Could not finish signing out"),
    });
    await controller.logout();
    expect(controller.getSnapshot()).toMatchObject({ signingOut: false, logoutFailed: false });
  });

  test("a sign-out that ends after it was given up spares the next session", async () => {
    const id = signOutId("slow");
    const name = `lilac-test-${crypto.randomUUID()}`;
    const other = new BroadcastChannel(name);
    cleanup.push(() => other.close());
    const { controller, cache } = setup({ channel: new BroadcastChannel(name) });
    await controller.start();
    const begun = Promise.withResolvers<void>();
    const stop = controller.subscribe(() => begun.resolve());
    jest.useFakeTimers();
    cleanup.push(() => void jest.useRealTimers());
    other.postMessage({ kind: "ending", id });
    await begun.promise;
    stop();
    jest.advanceTimersByTime(30_000);
    jest.useRealTimers();
    await controller.logout();
    await controller.start();
    await cache.saveDraft(scope, "selected", { text: "new draft", skillIds: [] });

    // This one listens after the page does, so the page has read the notice, too.
    const heard = Promise.withResolvers<void>();
    const listener = new BroadcastChannel(name);
    cleanup.push(() => listener.close());
    listener.addEventListener("message", () => heard.resolve());
    other.postMessage({ kind: "ended", id, failed: false });
    await heard.promise;

    expect(controller.getSnapshot().kind).toBe("ready");
    expect((await cache.readDraft(scope, "selected")).text).toBe("new draft");
  });

  test("a sign-out that ends after it was given up lets its user sign in", async () => {
    const id = signOutId("slow");
    const name = `lilac-test-${crypto.randomUUID()}`;
    const other = new BroadcastChannel(name);
    cleanup.push(() => other.close());
    const { controller } = setup({ channel: new BroadcastChannel(name) });
    await controller.start();
    const next = () => {
      const changed = Promise.withResolvers<void>();
      const stop = controller.subscribe(() => {
        stop();
        changed.resolve();
      });
      return changed.promise;
    };
    jest.useFakeTimers();
    cleanup.push(() => void jest.useRealTimers());
    const begun = next();
    other.postMessage({ kind: "ending", id });
    await begun;
    jest.advanceTimersByTime(30_000);
    expect(controller.getSnapshot()).toMatchObject({ logoutFailed: true });

    const ended = next();
    other.postMessage({ kind: "ended", id, failed: false });
    await ended;

    expect(controller.getSnapshot()).toMatchObject({ kind: "login", logoutFailed: false });
  });

  test("a sign-out that ends in time is not given up later", async () => {
    const id = signOutId("slow");
    const name = `lilac-test-${crypto.randomUUID()}`;
    const other = new BroadcastChannel(name);
    cleanup.push(() => other.close());
    const { controller } = setup({ channel: new BroadcastChannel(name) });
    await controller.start();
    jest.useFakeTimers();
    cleanup.push(() => void jest.useRealTimers());
    const ended = Promise.withResolvers<void>();
    let changes = 0;
    controller.subscribe(() => {
      if (++changes === 2) ended.resolve();
    });
    other.postMessage({ kind: "ending", id });
    other.postMessage({ kind: "ended", id });
    await ended.promise;
    jest.advanceTimersByTime(60_000);
    expect(controller.getSnapshot()).toMatchObject({ signingOut: false, logoutFailed: false });
  });

  test.each([
    ["removes", "nobody is signed in", new ORPCError("UNAUTHENTICATED"), ""],
    ["keeps", "Core cannot be reached", new Error("Offline"), "private draft"],
    ["keeps", "a proxy refuses it", new ORPCError("FORBIDDEN"), "private draft"],
  ])("a start without a stored user %s the drafts when %s", async (_, _reason, error, text) => {
    const cache = new WebNativeCache({ indexedDB: null, draftWriteDelayMs: 0 });
    await cache.saveDraft(scope, "selected", { text: "private draft", skillIds: [] });
    const { controller } = setup({
      cache,
      bootstrap: async () => {
        throw error;
      },
    });
    await controller.start();
    await controller.dispose();
    expect((await cache.readDraft(scope, "selected")).text).toBe(text);
  });

  test("synchronous socket failure starts the HTTP fallback", async () => {
    const test = setup({
      openSocket: () => {
        throw new Error("Socket blocked");
      },
    });
    await test.controller.start();
    const state = test.controller.getSnapshot();
    expect(state.kind).toBe("ready");
    if (state.kind === "ready") expect(state.session.client.currentTransport).toBe("http-sse");
  });

  test("cold authentication failure shows login without opening a socket", async () => {
    const test = setup({
      bootstrap: async () => {
        throw new ORPCError("FORBIDDEN");
      },
    });
    await test.controller.start();
    expect(test.controller.getSnapshot().kind).toBe("login");
    expect(test.opened).toHaveLength(0);
  });

  test("a failed remote logout still clears local private state", async () => {
    const test = setup({
      logout: async () => {
        throw new Error("Offline");
      },
    });
    await test.controller.start();
    await test.controller.logout();
    expect(test.controller.getSnapshot().kind).toBe("login");
    expect(await test.cache.readLatestBootstrap()).toBeUndefined();
  });
});

test("sign-in remains disabled until the remote logout response has settled", async () => {
  const remote = Promise.withResolvers<Result<void, Error>>();
  let bootstrapCalls = 0;
  let logoutCalls = 0;
  const test = setup({
    bootstrap: async () => {
      bootstrapCalls++;
      return bootstrap;
    },
    logout: async () => {
      logoutCalls++;
      return remote.promise;
    },
  });
  await test.controller.start();
  const logout = test.controller.logout();
  expect(test.controller.getSnapshot()).toMatchObject({ kind: "login", signingOut: true });
  await test.controller.start();
  const duplicate = test.controller.logout();
  expect(logoutCalls).toBe(1);
  expect(bootstrapCalls).toBe(1);
  remote.resolve(Result.ok());
  await Promise.all([logout, duplicate]);
  expect(test.controller.getSnapshot()).toMatchObject({ kind: "login", signingOut: false });
  await test.controller.start();
  expect(bootstrapCalls).toBe(2);
});

test("provider logout starts before unmount and keeps credentials gated after native logout", async () => {
  const provider = Promise.withResolvers<Result<void, Error>>();
  let providerCalls = 0;
  const test = setup();
  await test.controller.start();
  const logout = test.controller.logout(() => {
    providerCalls++;
    expect(test.controller.getSnapshot().kind).toBe("ready");
    return provider.promise;
  });
  expect(providerCalls).toBe(1);
  expect(test.controller.getSnapshot()).toMatchObject({ kind: "login", signingOut: true });
  await test.controller.start();
  expect(test.controller.getSnapshot()).toMatchObject({ kind: "login", signingOut: true });
  provider.resolve(Result.ok());
  await logout;
  expect(test.controller.getSnapshot()).toMatchObject({ kind: "login", signingOut: false });
});

test("provider logout failure remains visible after private state is purged", async () => {
  const test = setup();
  await test.controller.start();
  await test.controller.logout(async () =>
    Result.err(new Error("Could not sign out of Clerk. Try again.")),
  );
  expect(test.controller.getSnapshot()).toMatchObject({
    kind: "login",
    signingOut: false,
    message: "Could not sign out of Clerk. Try again.",
  });
  expect(await test.cache.readLatestBootstrap()).toBeUndefined();
});

test("a rejected provider loader still clears the session and private cache", async () => {
  const test = setup();
  await test.controller.start();
  await test.controller.logout(() => Promise.reject(new Error("Failed to fetch account module")));
  expect(test.controller.getSnapshot()).toMatchObject({
    kind: "login",
    signingOut: false,
    message: "Could not sign out of the authentication provider. Try again.",
  });
  expect(await test.cache.readLatestBootstrap()).toBeUndefined();
});

test("a sign-out says when the browser keeps cached conversations", async () => {
  const test = setup();
  await test.controller.start();
  const purge = spyOn(test.cache, "purge").mockRejectedValue(new Error("Storage failed"));
  await test.controller.logout();
  expect(test.controller.getSnapshot()).toMatchObject({
    kind: "login",
    logoutFailed: false,
    message: expect.stringContaining("Clear this site's data"),
  });
  purge.mockRestore();
  await test.controller.logout();
  expect(test.controller.getSnapshot()).toMatchObject({ kind: "login", message: undefined });
});

test.each(["rejection", "result"] as const)(
  "failed native logout (%s) blocks startup until a successful retry",
  async (failure) => {
    let calls = 0;
    let bootstraps = 0;
    const test = setup({
      bootstrap: async () => {
        bootstraps++;
        return bootstrap;
      },
      logout: async () => {
        if (calls++ > 0) return Result.ok();
        if (failure === "rejection") throw new Error("Offline");
        return Result.err(new Error("Server unavailable"));
      },
    });
    await test.controller.start();
    await test.controller.logout();
    expect(test.controller.getSnapshot()).toMatchObject({
      kind: "login",
      signingOut: false,
      logoutFailed: true,
      message: "Could not sign out of Lilac. Retry before leaving this device.",
    });
    expect(await test.cache.readLatestBootstrap()).toBeUndefined();
    await test.controller.start();
    expect(bootstraps).toBe(1);
    await test.controller.logout();
    expect(test.controller.getSnapshot()).toMatchObject({
      kind: "login",
      logoutFailed: false,
      message: undefined,
    });
    await test.controller.start();
    expect(bootstraps).toBe(2);
  },
);
