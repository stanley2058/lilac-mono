import { writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser as Chromium, type LaunchOptions, type Page } from "playwright";
import type { Lane } from "./audit";
import { REPO_ROOT, caseDirectory, inScope } from "./core";

/** What the page went through since the last measurement. */
export type Measured = {
  /** The longest time for which the page could not react. */
  readonly frozenMs: number;
  readonly receivedBytes: number;
  /** How often the page called each method of the server, over WebSocket and HTTP. */
  readonly calls: Readonly<Record<string, number>>;
  /** Codes of connections that ended. */
  readonly closes: readonly number[];
};

type Observed = {
  frozenMs: number;
  receivedBytes: number;
  calls: Record<string, number>;
  closes: number[];
  offline: boolean;
  sockets: Set<WebSocket>;
  /** When the page began to follow a thread. */
  followedAt?: number;
};

declare global {
  interface Window {
    stress: Observed;
  }
}

/** Runs in the page before the app. */
function observePage(): void {
  const fresh = () => ({ frozenMs: 0, receivedBytes: 0, calls: {}, closes: [] });
  const observed: Observed = { ...fresh(), offline: false, sockets: new Set() };
  window.stress = observed;
  new PerformanceObserver((list) => {
    for (const { duration } of list.getEntries())
      observed.frozenMs = Math.max(observed.frozenMs, Math.round(duration));
  }).observe({ type: "longtask", buffered: true });
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries() as PerformanceResourceTiming[]) {
      const { pathname } = new URL(entry.name);
      if (!pathname.startsWith("/api/")) continue;
      const method =
        pathname === "/api/bootstrap" ? "/bootstrap/get" : pathname.replace(/^\/api(\/rpc)?/u, "");
      observed.calls[method] = (observed.calls[method] ?? 0) + 1;
      observed.receivedBytes += entry.decodedBodySize;
    }
  }).observe({ type: "resource", buffered: true });
  window.WebSocket = class extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      // Nothing listens on port 9, so this connection fails as it does without a network.
      super(observed.offline ? "ws://127.0.0.1:9" : url, protocols);
      observed.sockets.add(this);
      this.addEventListener("message", ({ data }) => {
        observed.receivedBytes += typeof data === "string" ? data.length : 0;
      });
      this.addEventListener("close", ({ code }) => {
        if (!observed.offline) observed.closes.push(code);
        observed.sockets.delete(this);
      });
    }
    override send(data: Parameters<WebSocket["send"]>[0]): void {
      const method = typeof data === "string" ? /"u":"([^"]+)"/u.exec(data)?.[1] : undefined;
      if (method) observed.calls[method] = (observed.calls[method] ?? 0) + 1;
      if (method === "/streams/watch") observed.followedAt ??= Date.now();
      super.send(data);
    }
  };
}

export class Tab {
  /** From when until when the page loaded what it needs to follow its thread. */
  loading = { from: 0, to: 0 };

  constructor(readonly page: Page) {}

  async open(url: string): Promise<void> {
    await this.page.goto(url, { waitUntil: "commit" });
  }

  close(): Promise<void> {
    return this.page.context().close();
  }

  /** Waits until the page shows `text`, and returns how long that took, or nothing if it never did. */
  async shows(text: string, timeoutMs: number): Promise<number | undefined> {
    const began = performance.now();
    const shown = await this.page
      .waitForFunction((wanted) => document.body.textContent?.includes(wanted), text, {
        timeout: timeoutMs,
        polling: 100,
      })
      .catch(() => undefined);
    return shown ? performance.now() - began : undefined;
  }

  text(): Promise<string> {
    return this.page.evaluate(() => document.body.textContent ?? "");
  }

  measure(): Promise<Measured> {
    return this.page.evaluate(() => {
      const { frozenMs, receivedBytes, calls, closes } = window.stress;
      Object.assign(window.stress, { frozenMs: 0, receivedBytes: 0, calls: {}, closes: [] });
      return { frozenMs, receivedBytes, calls, closes };
    });
  }

  /** Cuts all connections and lets none through until `online`. */
  async offline(): Promise<void> {
    await this.page.context().setOffline(true);
    // The browser keeps WebSockets out of its offline mode.
    await this.page.evaluate(() => {
      window.stress.offline = true;
      for (const socket of window.stress.sockets) socket.close();
    });
  }

  async online(): Promise<void> {
    await this.page.evaluate(() => void (window.stress.offline = false));
    await this.page.context().setOffline(false);
  }

  /** Types into the message box once it takes text. */
  async compose(text: string): Promise<void> {
    await this.page.locator('[aria-label="Message"][contenteditable="true"]').click();
    await this.page.keyboard.type(text);
  }

  /** Makes each write of a thread in the browser take `durationMs`, until the page loads again. */
  async slowStorage(durationMs: number): Promise<void> {
    await this.page.evaluate((durationMs) => {
      const begin = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (...options) {
        const transaction = begin.apply(this, options);
        const stores = transaction.objectStoreNames;
        if (transaction.mode !== "readwrite" || !stores.contains("slots")) return transaction;
        const slots = transaction.objectStore("slots");
        const end = performance.now() + durationMs;
        const stayOpen = () => {
          slots.count("").onsuccess = () => {
            if (performance.now() < end) stayOpen();
          };
        };
        stayOpen();
        return transaction;
      };
    }, durationMs);
  }

  /** Fails what the page stores from now on, until it loads again. */
  async fillStorage(): Promise<void> {
    await this.page.evaluate(() => {
      IDBObjectStore.prototype.put = () => {
        throw new DOMException("No space is left", "QuotaExceededError");
      };
    });
  }
}

/** Playwright puts the profile in `directory`. Chrome keeps the usual TMPDIR: its socket needs a short path. */
async function launchIn(directory: string, options: LaunchOptions): Promise<Chromium> {
  const env = { ...process.env };
  process.env.TMPDIR = directory;
  try {
    return await chromium.launch({ ...options, env });
  } finally {
    if (env.TMPDIR === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = env.TMPDIR;
  }
}

/** A headless browser that uses the web app of this checkout, as Core serves it. */
export class Browser {
  private constructor(
    private readonly chromium: Chromium,
    private readonly cleanup: AsyncDisposableStack,
    /** For `StressOptions.webRoot`. */
    readonly webRoot: string,
  ) {}

  static async start(): Promise<Browser> {
    const cleanup = new AsyncDisposableStack();
    try {
      // The build in the checkout can be old, or in use.
      const directory = await caseDirectory(cleanup);
      const webRoot = path.join(directory, "web");
      const root = process.env.LILAC_STRESS_ROOT ?? REPO_ROOT;
      const build =
        await Bun.$`${inScope(directory, "build")} bunx vite build --outDir ${webRoot} --emptyOutDir`
          .cwd(path.join(root, "apps/web"))
          .quiet()
          .nothrow();
      if (build.exitCode) throw new Error(`The web app did not build: ${build.stderr}`);
      const executablePath =
        process.env.CHROMIUM_PATH ??
        Bun.which("chromium") ??
        Bun.which("google-chrome-stable") ??
        chromium.executablePath();
      const launcher = path.join(directory, "chromium");
      // Chrome asks the session bus to move it to a scope of its own.
      const withoutBus = ["env", "-u", "DBUS_SESSION_BUS_ADDRESS", "-u", "XDG_RUNTIME_DIR"];
      const command = [...inScope(directory, "browser"), ...withoutBus, executablePath]
        .map(Bun.$.escape)
        .join(" ");
      await writeFile(launcher, `#!/bin/sh\nexec ${command} "$@"\n`, { mode: 0o700 });
      const browser = await launchIn(directory, {
        headless: true,
        executablePath: launcher,
        // Otherwise headless Chromium gives scrollers layers of their own, which hides work that a
        // desktop browser has to do.
        args: ["--disable-prefer-compositing-to-lcd-text", "--enable-lcd-text"],
      });
      cleanup.defer(() => browser.close());
      return new Browser(browser, cleanup, webRoot);
    } catch (error) {
      await cleanup.disposeAsync();
      throw error;
    }
  }

  newGuestPage() {
    return this.chromium.newPage({
      serviceWorkers: "block",
      viewport: { width: 1280, height: 900 },
    });
  }

  /** Opens a thread, signed in as the owner, and waits until the page follows it. */
  async open(lane: Lane, thread: string): Promise<Tab> {
    const { nativeUrl } = lane.core.layout;
    const context = await this.chromium.newContext({
      viewport: { width: 1280, height: 900 },
      serviceWorkers: "block",
    });
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => context.close());
    const [name, value] = lane.session.credentials.cookie.split(";")[0]!.split(/=(.*)/su);
    await context.addCookies([{ name: name!, value: value!, url: nativeUrl }]);
    await context.addInitScript(observePage);
    const tab = new Tab(await context.newPage());
    await tab.open(`${nativeUrl}/threads/${thread}`);
    const loaded = await tab.page.waitForFunction(
      () => {
        const to = window.stress.followedAt;
        return to !== undefined && { from: performance.timeOrigin, to };
      },
      undefined,
      { timeout: 30_000 },
    );
    tab.loading = (await loaded.jsonValue()) || tab.loading;
    cleanup.move();
    return tab;
  }

  close(): Promise<void> {
    return this.cleanup.disposeAsync();
  }
}
