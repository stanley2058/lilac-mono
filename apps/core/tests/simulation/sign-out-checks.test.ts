import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Generation } from "./engine/simulation";
import type { BrowserProfile } from "./models/browser-storage";
import type { ClientSession } from "./models/native-client";
import type { ObservedRequest } from "./models/web-server";
import type { Scene } from "./scenarios/client/scene";
import { SignOuts } from "./scenarios/client/sign-out";

function fixture(beginning = "used") {
  const directory = mkdtempSync(path.join(tmpdir(), "lilac-sign-out-check-"));
  const file = path.join(directory, "sessions.db");
  using database = new Database(file);
  database.run(`CREATE TABLE native_web_sessions (
    id TEXT, token_hash TEXT, user_id TEXT, provider_user_id TEXT, provider_session_id TEXT,
    user_agent TEXT, last_used_at INTEGER, expires_at INTEGER, provider_checked_at INTEGER
  )`);
  const simulation = {
    now: 0,
    wallNow: 1_800_000_000_000,
    choose: () => beginning,
    violation: ({ invariant }: { invariant: string }) => {
      throw new Error(invariant);
    },
  };
  const web = {
    wallNow: simulation.wallNow,
    isUnplugged: () => false,
    observe: undefined as unknown as (request: Request) => ObservedRequest,
  };
  const scene = {
    simulation,
    web,
    live: [],
    history: { inputs: [] },
    record: { signsOut() {} },
  } as unknown as Scene;
  const signs = new SignOuts(scene, {} as BrowserProfile, file);
  signs.add("browser", true);
  signs.observe();
  const tab = {
    name: "tab1",
    usedSince: 0,
    generation: { id: "tab1#1" },
  } as ClientSession;
  return {
    signs,
    simulation,
    web,
    tab,
    [Symbol.dispose]() {
      signs.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("session expiry uses Core's local clock at the boundary", () => {
  using f = fixture("unused");
  f.simulation.wallNow += 39_995;
  f.web.wallNow += 39_999;
  expect(() => f.signs.signedOut(f.tab)).toThrow("a-page-is-not-signed-out-without-a-reason");
  f.web.wallNow += 1;
  expect(() => f.signs.signedOut(f.tab)).not.toThrow();
});

test("a paused page can receive a fresh sign-out notice after the network delay bound", () => {
  using f = fixture();
  f.simulation.now = 1_000;
  f.signs.begins({ onEnd() {} } as unknown as Generation, ["browser"])();
  for (const delay of [760, 1_000]) {
    f.tab.usedSince = 1_000 + delay;
    expect(() => f.signs.signedOut(f.tab)).not.toThrow();
  }
  f.tab.usedSince = 2_001;
  expect(() => f.signs.signedOut(f.tab)).toThrow("a-page-is-not-signed-out-without-a-reason");
});

test("socket checks use the selected principal rather than the cookie before authentication", () => {
  using f = fixture("unused");
  const observed = f.web.observe(
    new Request("http://lilac.simulated/api/socket", {
      headers: { cookie: "lilac_native_session=seeded-browser" },
    }),
  );
  f.web.wallNow += 40_001;
  f.simulation.wallNow += 40_001;
  f.signs.check();
  const data = {
    context: { principal: { sessionId: "sess_2", expiresAt: f.web.wallNow / 1_000 + 60 } },
  };
  expect(() => observed.sends(data)).not.toThrow();
  data.context.principal.sessionId = "web_browser";
  expect(() => observed.sends(data)).toThrow("an-ended-session-gets-nothing");
  data.context.principal.sessionId = "sess_2";
  data.context.principal.expiresAt = Math.floor(f.web.wallNow / 1_000);
  expect(() => observed.sends(data)).toThrow("an-ended-session-gets-nothing");
});
