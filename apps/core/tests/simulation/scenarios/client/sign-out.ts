import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Domain } from "../../engine/decisions";
import { CHANNEL_MS } from "../../models/browser-channel";
import { CookieJar } from "../../models/browser-http";
import type { BrowserProfile } from "../../models/browser-storage";
import { IdentityProvider } from "../../models/identity-provider";
import type { Generation } from "../../engine/simulation";
import type { ClientSession } from "../../models/native-client";
import { SESSION_COOKIE } from "../../models/native-sign-in";
import type { ObservedRequest } from "../../models/web-server";
import { OWNER } from "../../native-production";
import type { SignedInDevice } from "../../sign-in-production";
import { KNOWN_FAULTS } from "./known-faults";
import { kindOf, type Scene } from "./scene";

const HOUR_S = 60 * 60;
const DAY_S = 24 * HOUR_S;
const DATABASE = "lilac-native-v1";
const STORES = ["threads", "slots", "snapshots", "drafts"];
/** A page has to show after this time that its session has ended. */
const PATIENCE_MS = 60_000;
/** The browser finishes what a page began, for so long after the page is gone. */
const AFTERMATH_MS = 10_000;
/** Core works on a sign-out for so long at most. A session that begins in the meantime can end with the others. */
const SIGN_OUT_MS = 15 * 60_000;
/** What these paths answer needs no session, or ends one. */
const OPEN_PATHS = /^\/api\/auth\/(?:info|session|logout)/u;
/**
 * The session with which a browser starts: one of today, one that ends within a minute because nobody used the
 * browser for months, or one whose user Core has to check with the provider.
 */
const BEGINNINGS: Domain = ["used", "unused", "unchecked"];

type SessionRow = { readonly id: string; readonly token_hash: string; readonly expires_at: number };
type Browser = {
  readonly cookies: CookieJar;
  /** The sessions that this browser had. */
  readonly ids: Set<string>;
  /** Sign-outs of its user that still run. */
  running: number;
  /** When its user began the last sign-out. Core can carry that out after the client is gone. */
  askedAt: number;
  /** The last time when it had no session, or when a sign-out ended. */
  endedAt: number;
};

function hashOf(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function browserOf(name: string): string {
  return name.startsWith("tab") ? "browser" : name;
}

/** The sessions of the users, and what must be true after one of them ended. */
export class SignOuts {
  readonly #reader: Database;
  readonly #browsers = new Map<string, Browser>();
  /** The sessions that the database has, by the hash of their token. */
  #rows = new Map<string, SessionRow>();
  #expiresFirst = Number.POSITIVE_INFINITY;
  readonly #begunAt = new Map<string, number>();
  readonly #endedAt = new Map<string, number>();
  /** The clients that should have signed out, and since when. */
  readonly #late = new Map<ClientSession, number>();
  /** When a page stood still for the last time. What it does next has reasons from before. */
  readonly #stoodStillAt = new Map<Generation, number>();
  readonly #stillStands = new Set<Generation>();
  readonly #started = new Set<Generation>();
  /** The pages that could learn from the browser who its user is. */
  readonly #startedWithSnapshot = new Set<Generation>();
  /** The sessions with a request that Core refused more than an hour after it had begun with it. */
  readonly #refusedLate = new Set<string>();
  #aftermath = -1;
  /** The last time when a page was signed in */
  #usedAt = 0;
  #seen = "";

  readonly provider: IdentityProvider;

  constructor(
    private readonly scene: Scene,
    private readonly profile: BrowserProfile,
    /** The database of Core */
    private readonly file: string,
  ) {
    const { simulation, web } = scene;
    this.provider = new IdentityProvider(simulation, (process) => web.isUnplugged(process));
    this.#reader = new Database(file, { readonly: true });
    scene.web.observe = (request) => this.#follow(request);
  }

  close(): void {
    this.#reader.close();
  }

  /** Returns the cookies of a browser. */
  add(name: string, hasSession: boolean): CookieJar {
    const { simulation } = this.scene;
    const cookies = new CookieJar(
      () => simulation.wallNow,
      () => this.provider.cookieOf(name),
    );
    const endedAt = Number.NEGATIVE_INFINITY;
    this.#browsers.set(name, { cookies, ids: new Set(), running: 0, askedAt: endedAt, endedAt });
    if (hasSession) this.#seed(name, cookies);
    return cookies;
  }

  /** Gives a browser a session from before the case. */
  #seed(name: string, cookies: CookieJar): void {
    const { simulation } = this.scene;
    const beginning = simulation.choose(`session:${name}`, BEGINNINGS);
    const now = Math.floor(simulation.wallNow / 1_000);
    const expiresAt = now + (beginning === "unused" ? 40 : 80 * DAY_S);
    const checkedAt = beginning === "used" ? now : now - 2 * DAY_S;
    const session = this.provider.begin(name, OWNER);
    if (beginning === "unused") this.provider.end(session);
    const token = `seeded-${name}`;
    using database = new Database(this.file);
    database
      .query(
        "INSERT INTO native_web_sessions(token_hash,id,user_id,provider_user_id,provider_session_id,user_agent,last_used_at,expires_at,provider_checked_at) VALUES(?,?,?,?,?,?,?,?,?)",
      )
      .run(
        hashOf(token),
        `web_${name}`,
        OWNER,
        OWNER,
        session,
        name,
        checkedAt,
        expiresAt,
        checkedAt,
      );
    cookies.put(SESSION_COOKIE, token, expiresAt * 1_000);
  }

  /** The user of this client signs out, there or on every device. Returns what to call at the end. */
  begins(client: Generation, names: readonly string[]): () => void {
    const browsers = names.map((name) => this.#browsers.get(name)!);
    for (const browser of browsers) {
      browser.running += 1;
      browser.askedAt = this.scene.simulation.now;
    }
    let isRunning = true;
    const end = (): void => {
      if (!isRunning) return;
      isRunning = false;
      for (const browser of browsers) {
        browser.running -= 1;
        browser.endedAt = this.scene.simulation.now;
      }
    };
    client.onEnd(end);
    return end;
  }

  get names(): readonly string[] {
    return [...this.#browsers.keys()];
  }

  hasSession(name: string): boolean {
    const { cookies } = this.#browsers.get(browserOf(name)) ?? {};
    return !cookies || this.#sessionOf(cookies.value(SESSION_COOKIE)) !== undefined;
  }

  /** The browser that has this session. */
  browserWith({ id }: SignedInDevice): string | undefined {
    return this.names.find((name) => this.#browsers.get(name)!.ids.has(id));
  }

  /** After each change of the database. */
  observe(): void {
    const rows = this.#reader
      .query<SessionRow, []>("SELECT id,token_hash,expires_at FROM native_web_sessions ORDER BY id")
      .all();
    const kept = new Set(rows.map(({ id }) => id));
    for (const { id } of this.#rows.values()) if (!kept.has(id)) this.#checkEnd(id);
    this.#rows = new Map(rows.map((row) => [row.token_hash, row]));
    for (const { id } of rows)
      if (!this.#begunAt.has(id)) this.#begunAt.set(id, this.scene.simulation.now);
    this.#expiresFirst = Math.min(...rows.map((row) => row.expires_at * 1_000));
  }

  /** Core removes a session when it is too old, or when its user asks for it. */
  #checkEnd(id: string): void {
    if (this.#endedAt.has(id)) return;
    this.#end(id);
    const from = this.#begunAt.get(id)! - SIGN_OUT_MS;
    const browsers = [...this.#browsers.values()];
    // The answer with a new session can be lost, so that no browser ever has it.
    const isKnown = browsers.some(({ ids }) => ids.has(id));
    const asked = browsers.some(({ ids, askedAt }) => askedAt >= from && (ids.has(id) || !isKnown));
    if (asked) return;
    this.scene.simulation.violation({
      invariant: "a-session-ends-for-a-reason",
      operation: "session",
      detail: `Core removed ${id}, but nobody signed out`,
    });
  }

  #end(id: string): void {
    const { now } = this.scene.simulation;
    if (this.#endedAt.has(id)) return;
    this.#endedAt.set(id, now);
    for (const browser of this.#browsers.values()) if (browser.ids.has(id)) browser.endedAt = now;
  }

  #expire(): void {
    const { wallNow } = this.scene.simulation;
    if (wallNow < this.#expiresFirst) return;
    const live = [...this.#rows.values()].filter((row) => row.expires_at * 1_000 > wallNow);
    for (const { id, expires_at: expiresAt } of this.#rows.values())
      if (expiresAt * 1_000 <= wallNow) this.#end(id);
    this.#expiresFirst = Math.min(...live.map((row) => row.expires_at * 1_000));
  }

  #sessionOf(token: string | undefined): string | undefined {
    const row = token ? this.#rows.get(hashOf(token)) : undefined;
    return row && !this.#endedAt.has(row.id) ? row.id : undefined;
  }

  #follow(request: Request): ObservedRequest {
    const { pathname } = new URL(request.url);
    const [, token] =
      /lilac_native_session=([^;]*)/u.exec(request.headers.get("cookie") ?? "") ?? [];
    const id = this.#sessionOf(token);
    const mayPass =
      id !== undefined || OPEN_PATHS.test(pathname) || this.provider.accepts(request.headers);
    const askedAt = this.scene.simulation.wallNow;
    return {
      answered: (status) => {
        const isLate = this.scene.simulation.wallNow - askedAt > HOUR_S * 1_000;
        if (id !== undefined && status === 401 && isLate && !this.#endedAt.has(id))
          this.#refusedLate.add(id);
        if (mayPass || status === 401 || status >= 500) return;
        this.scene.simulation.violation({
          invariant: "an-ended-session-gets-nothing",
          operation: `request ${pathname.split("/").slice(0, 3).join("/")}`,
          detail: `Core answers ${status} to a request whose session had ended before`,
        });
      },
      sends: () => {
        if (id === undefined || !this.#endedAt.has(id)) return;
        this.scene.simulation.violation({
          invariant: "an-ended-session-gets-nothing",
          operation: "update",
          detail: `Core sends an update to ${id}, which has ended`,
        });
      },
    };
  }

  /** A page begins to ask its user to sign in. */
  signedOut(session: ClientSession): void {
    const { simulation, record, history } = this.scene;
    const { running, endedAt, cookies } = this.#browsers.get(browserOf(session.name))!;
    record.signsOut((commandId) => history.inputs.some((input) => input.commandId === commandId));
    this.#aftermath = simulation.now + AFTERMATH_MS;
    const id = this.#sessionOf(cookies.value(SESSION_COOKIE));
    const since = Math.min(
      session.usedSince,
      this.#stoodStillAt.get(session.generation) ?? Number.POSITIVE_INFINITY,
    );
    if (id === undefined || running > 0 || endedAt + CHANNEL_MS >= since) return;
    if (this.#refusedLate.delete(id) && KNOWN_FAULTS.has("sleep-during-a-check-signs-out")) return;
    simulation.violation({
      invariant: "a-page-is-not-signed-out-without-a-reason",
      operation: kindOf(session),
      detail: `${session.generation.id} asks to sign in, but its session ${id} goes on`,
    });
  }

  /** Whether the pages of the browser may be removing everything of the user now. */
  get isForgetting(): boolean {
    return this.scene.simulation.now < this.#aftermath;
  }

  check(): void {
    this.#expire();
    const { now } = this.scene.simulation;
    for (const browser of this.#browsers.values()) {
      const id = this.#sessionOf(browser.cookies.value(SESSION_COOKIE));
      if (id) browser.ids.add(id);
      else browser.endedAt = now;
    }
    const tabs = this.scene.live.filter(({ signIn }) => signIn);
    if (tabs.some(({ signIn }) => !signIn!.isOut)) this.#usedAt = now;
    if (tabs.some(({ signIn }) => signIn!.isOut && !signIn!.isClean))
      this.#aftermath = now + AFTERMATH_MS;
    for (const tab of tabs) {
      this.#noteStart(tab);
      if (!this.scene.isFrozen(tab)) this.#stillStands.delete(tab.generation);
      else if (!this.#stillStands.has(tab.generation)) {
        this.#stillStands.add(tab.generation);
        this.#stoodStillAt.set(tab.generation, now);
      }
      this.#checkTab(tab);
    }
    // A page that crashes while it is signed in leaves its rows, and nobody asked for their removal.
    const isAfterAll = tabs.some(({ signIn }) => signIn!.outSince >= this.#usedAt);
    const warnings = tabs.filter(({ signIn }) => signIn!.warnsOfCopies);
    if (isAfterAll && warnings.length === 0 && tabs.every(({ signIn }) => signIn!.isClean))
      this.#checkRows(tabs);
  }

  #noteStart({ generation }: ClientSession): void {
    if (this.#started.has(generation)) return;
    this.#started.add(generation);
    if (this.profile.rows(DATABASE, "snapshots")?.length !== 0)
      this.#startedWithSnapshot.add(generation);
  }

  #checkTab(tab: ClientSession): void {
    const { simulation } = this.scene;
    const { running, endedAt, cookies, ids } = this.#browsers.get(browserOf(tab.name))!;
    // Two pages can exchange one session of the provider, and the browser can miss the cookie of the later one.
    // Its session goes on then, although the browser cannot use it.
    const goesOn = [...ids].some((id) => !this.#endedAt.has(id));
    const isLate =
      tab.client?.connectionState === "online" &&
      running === 0 &&
      !goesOn &&
      this.#sessionOf(cookies.value(SESSION_COOKIE)) === undefined &&
      // Core accepts a request of a user who is signed in at the provider, also without a session of its own.
      !this.provider.isSignedIn(browserOf(tab.name)) &&
      endedAt > tab.usedSince &&
      !this.scene.isFrozen(tab);
    if (!isLate) return void this.#late.delete(tab);
    const since = this.#late.get(tab) ?? simulation.now;
    this.#late.set(tab, since);
    if (simulation.now - since < PATIENCE_MS) return;
    simulation.violation({
      invariant: "no-page-stays-signed-in",
      operation: "sign-out",
      detail: `${tab.generation.id} still shows the conversations a minute after its session ended`,
    });
  }

  #checkRows(tabs: readonly ClientSession[]): void {
    const seen = `${this.profile.version} ${tabs.map(({ generation }) => generation.id).join()}`;
    if (seen === this.#seen) return;
    const left = new Map<string, number>();
    for (const store of STORES) {
      const rows = this.profile.rows(DATABASE, store);
      if (!rows) return;
      if (rows.length > 0) left.set(store, rows.length);
    }
    this.#seen = seen;
    if (left.size === 0) return;
    const knowsNobody = (tab: ClientSession): boolean =>
      tab.usedSince === 0 && !this.#startedWithSnapshot.has(tab.generation);
    // A page that knew its user can have deleted everything before another stored what was written there.
    const isKeptByStart =
      tabs.every(knowsNobody) || (tabs.some(knowsNobody) && [...left.keys()].join() === "drafts");
    if (isKeptByStart && KNOWN_FAULTS.has("start-without-a-snapshot-keeps-the-drafts")) return;
    const rows = [...left].map(([store, count]) => `${count} rows in ${store}`);
    this.scene.simulation.violation({
      invariant: "nothing-stays-after-a-sign-out",
      operation: "browser database",
      detail: `every page asks to sign in, but the browser has ${rows.join(" and ")}`,
    });
  }

  /** The page has shown for a minute that its user signs out. */
  stuck(session: ClientSession): void {
    const { simulation } = this.scene;
    const { running } = this.#browsers.get(browserOf(session.name))!;
    if (running > 0 || KNOWN_FAULTS.has("closed-page-leaves-a-sign-out-open"))
      return session.generation.note("loads the page again");
    simulation.violation({
      invariant: "a-sign-out-ends",
      operation: "sign-out",
      detail: `${session.generation.id} waits for the sign-out of a page that is gone`,
    });
  }
}
