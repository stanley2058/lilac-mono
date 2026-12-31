import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { Result } from "better-result";
import {
  authFailure,
  nativeBearer,
  nativeCookie,
  type NativeAuthError,
  type NativePrincipal,
} from "../src/auth";
import { createNativeSessionAuthenticator } from "../src/auth-session";
import { createNativeGateway } from "../src/gateway";
import { NativePush } from "../src/push";
import type { NativeRpcServices } from "../src/rpc";
import { nativeUserDisplay } from "@stanley2058/lilac-native-store/identity";
import { NativeStore } from "@stanley2058/lilac-native-store/store";

const origin = "http://localhost";
const DAY = 24 * 60 * 60;
const START = Math.floor(Date.now() / 1000);
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function pushTo(name: string) {
  return {
    endpoint: `https://fcm.googleapis.com/${name}`,
    keys: { p256dh: "key", auth: "auth" },
    completion: true,
    failure: true,
  };
}

function code<T>(result: Result<T, NativeAuthError>): string {
  return result.match({ ok: () => "ok", err: (error) => error.code });
}

/** Provider tokens read `<provider user>/<session>`. */
function setup() {
  let clock = START;
  const database = new Database(":memory:");
  const store = new NativeStore(database);
  store.initialize().unwrap();
  cleanup.push(() => store.close());
  for (const id of ["alice", "bob"])
    store
      .upsertUser({
        id,
        providerId: `user_${id}`,
        displayName: id,
        role: id === "alice" ? "owner" : "participant",
        toolMode: "full",
      })
      .unwrap();
  const state = {
    reachable: true,
    banned: new Set<string>(),
    opened: new Map<string, Set<string>>(),
    ended: new Set<string>(),
    userChecks: 0,
    onEndSession: async (_id: string) => {},
    onListSessions: async () => {},
    onSessionCheck: async () => {},
    onUserCheck: async () => {},
  };
  const resolveUser = async (providerUserId: string) =>
    store
      .findUserByProviderId(providerUserId)
      .mapError(() => authFailure("unavailable", "Unavailable"))
      .andThen((user) =>
        user
          ? Result.ok({ userId: user.id })
          : Result.err(authFailure("forbidden", "Unknown user")),
      );
  const offline = () => Result.err(authFailure("unavailable", "Provider is down"));
  const providerAuthenticate = async (request: Request) => {
    const token = nativeBearer(request) ?? nativeCookie(request, "__session");
    const [providerUserId, sessionId] = token?.split("/") ?? [];
    if (!providerUserId || !sessionId)
      return Result.err(authFailure("unauthorized", "Provider session required"));
    state.opened.set(
      providerUserId,
      (state.opened.get(providerUserId) ?? new Set()).add(sessionId),
    );
    return (await resolveUser(providerUserId)).map((user): NativePrincipal => ({
      ...user,
      providerUserId,
      provider: "clerk",
      expiresAt: clock + 60,
      sessionId,
    }));
  };
  const auth = createNativeSessionAuthenticator(
    {
      database,
      allowedOrigins: [origin],
      resolveUser,
      provider: {
        authenticate: providerAuthenticate,
        checkSession: (principal) =>
          state.ended.has(principal.sessionId)
            ? Result.err(authFailure("unauthorized", "Ended"))
            : Result.ok(),
        reauthenticate: async () => offline(),
        logout: async () => Result.ok({ setCookie: "__session=; Max-Age=0" }),
        isSessionActive: async (id) => {
          await state.onSessionCheck();
          return state.reachable ? Result.ok(!state.ended.has(id)) : offline();
        },
        isUserActive: async (id) => {
          state.userChecks++;
          await state.onUserCheck();
          return state.reachable ? Result.ok(!state.banned.has(id)) : offline();
        },
        endSession: async (id) => {
          state.ended.add(id);
          await state.onEndSession(id);
          return state.reachable ? Result.ok() : offline();
        },
        endUserSessions: async (id, keep = () => Result.ok([])) => {
          if (!state.reachable) return offline();
          await state.onListSessions();
          const kept = keep().unwrap();
          for (const session of state.opened.get(id) ?? []) {
            if (kept.includes(session) || state.ended.has(session)) continue;
            state.ended.add(session);
            await state.onEndSession(session);
          }
          return Result.ok();
        },
      },
    },
    () => clock,
  );
  const request = (headers: Record<string, string>) =>
    new Request(`${origin}/api/auth/session`, { method: "POST", headers: { origin, ...headers } });
  const signIn = async (user = "user_alice", session = `sess_${user}_1`) => {
    const established = (
      await auth.establish(request({ authorization: `Bearer ${user}/${session}` }))
    ).unwrap();
    return { ...established, cookie: established.setCookie.split(";")[0]! };
  };
  return {
    auth,
    database,
    store,
    state,
    request,
    signIn,
    advance: (seconds: number) => {
      clock += seconds;
    },
  };
}

describe("Lilac web sessions", () => {
  test("a provider token becomes a 90-day cookie that authenticates without the provider", async () => {
    const { auth, database, request, signIn, state } = setup();
    const session = await signIn();
    expect(session.setCookie).toContain(`HttpOnly; SameSite=Strict; Max-Age=${90 * DAY}`);
    state.ended.add("sess_user_alice_1");
    const principal = (await auth.authenticate(request({ cookie: session.cookie }))).unwrap();
    expect(principal).toMatchObject({ userId: "alice", providerUserId: "user_alice" });
    expect(auth.checkSession(principal).isOk()).toBe(true);
    const stored = JSON.stringify(database.query("SELECT * FROM native_web_sessions").all());
    expect(stored).not.toContain(session.cookie.split("=")[1]!);
  });

  test("use extends the session past 90 days, and an unused session expires", async () => {
    const { auth, request, signIn, advance } = setup();
    const { cookie } = await signIn();
    for (let month = 0; month < 6; month++) {
      advance(30 * DAY);
      const renewed = (await auth.establish(request({ cookie }))).unwrap();
      expect(renewed.setCookie.split(";")[0]).toBe(cookie);
      expect(renewed.setCookie).toContain(`Max-Age=${90 * DAY}`);
    }
    advance(89 * DAY);
    expect(code(await auth.authenticate(request({ cookie })))).toBe("ok");
    advance(DAY);
    expect(code(await auth.authenticate(request({ cookie })))).toBe("unauthorized");
    expect(code(await auth.establish(request({ cookie })))).toBe("unauthorized");
  });

  test("a banned account loses every session at the daily provider check", async () => {
    const { auth, database, store, request, signIn, state, advance } = setup();
    const { cookie } = await signIn();
    new NativePush(database, store).subscribe("alice", pushTo("desktop")).unwrap();
    const other = await signIn("user_alice", "sess_user_alice_2");
    const principal = (await auth.authenticate(request({ cookie }))).unwrap();
    expect(principal.expiresAt).toBeLessThanOrEqual(START + DAY + 3600);
    state.banned.add("user_alice");
    expect(state.userChecks).toBe(0);
    advance(DAY);
    expect(code(await auth.authenticate(request({ cookie })))).toBe("unauthorized");
    expect(auth.checkSession(principal).isErr()).toBe(true);
    expect(code(await auth.authenticate(request({ cookie: other.cookie })))).toBe("unauthorized");
    expect(state.userChecks).toBe(1);
    expect(database.query("SELECT endpoint FROM native_push_subscriptions").all()).toEqual([]);
  });

  test("concurrent requests share one check, and a provider outage keeps the session", async () => {
    const { auth, request, signIn, state, advance } = setup();
    const { cookie } = await signIn();
    advance(DAY);
    state.reachable = false;
    const results = await Promise.all(
      Array.from({ length: 5 }, () => auth.authenticate(request({ cookie }))),
    );
    expect(results.map(code)).toEqual(["ok", "ok", "ok", "ok", "ok"]);
    expect(code(await auth.authenticate(request({ cookie })))).toBe("ok");
    expect(state.userChecks).toBe(1);
    advance(5 * 60);
    state.reachable = true;
    expect(code(await auth.authenticate(request({ cookie })))).toBe("ok");
    expect(code(await auth.authenticate(request({ cookie })))).toBe("ok");
    expect(state.userChecks).toBe(2);
  });

  test("a machine that sleeps during the daily check keeps its session", async () => {
    const { auth, request, signIn, state, advance } = setup();
    const { cookie } = await signIn();
    for (const reachable of [true, false]) {
      state.reachable = reachable;
      advance(DAY);
      state.onUserCheck = async () => advance(2 * DAY);
      const principal = (await auth.authenticate(request({ cookie }))).unwrap();
      expect(auth.checkSession(principal).isOk()).toBe(true);
      state.onUserCheck = async () => {};
    }
  });

  test("removing or re-mapping the participant ends an open session", async () => {
    const { auth, database, request, signIn } = setup();
    const { cookie } = await signIn("user_bob");
    const principal = (await auth.authenticate(request({ cookie }))).unwrap();
    database.run("UPDATE native_user_identity SET provider_id='user_other' WHERE id='bob'");
    expect(code(auth.checkSession(principal))).toBe("unauthorized");
    expect(code(await auth.authenticate(request({ cookie })))).toBe("forbidden");
  });

  test("establishing requires an allowed origin, a browser session and one the provider has not ended", async () => {
    const { auth, request, state } = setup();
    const attempt = (headers: Record<string, string>) => auth.establish(request(headers));
    expect(
      code(await attempt({ authorization: "Bearer user_alice/sess_1", origin: "https://evil" })),
    ).toBe("forbidden");
    expect(code(await attempt({ authorization: "Bearer user_alice/oat_1" }))).toBe("forbidden");
    expect(code(await attempt({ authorization: "Bearer user_nobody/sess_1" }))).toBe("forbidden");
    expect(code(await attempt({}))).toBe("unauthorized");
    state.ended.add("sess_1");
    expect(code(await attempt({ authorization: "Bearer user_alice/sess_1" }))).toBe("unauthorized");
    state.reachable = false;
    expect(code(await attempt({ authorization: "Bearer user_alice/sess_2" }))).toBe("unavailable");
    const foreign = new Request(`${origin}/api/auth/session`, {
      method: "POST",
      headers: { cookie: "lilac_native_session=x" },
    });
    expect(code(await auth.establish(foreign))).toBe("forbidden");
  });

  test("a fresh provider sign-in on the same device keeps its Lilac session", async () => {
    const { auth, request, signIn, state } = setup();
    const { cookie } = await signIn();
    const linked = (
      await auth.establish(
        request({ cookie, authorization: "Bearer user_alice/sess_user_alice_2" }),
      )
    ).unwrap();
    expect(linked.setCookie.split(";")[0]).toBe(cookie);
    (await auth.logout(request({ cookie }))).unwrap();
    expect([...state.ended]).toEqual(["sess_user_alice_2"]);
  });

  test("signing out one device ends its session, provider session and push only", async () => {
    const { auth, database, store, request, signIn, state } = setup();
    const desktop = await signIn();
    const phone = await signIn("user_alice", "sess_user_alice_2");
    const bob = await signIn("user_bob");
    const push = new NativePush(database, store);
    const idOf = async (cookie: string) =>
      (await auth.authenticate(request({ cookie }))).unwrap().sessionId;
    const phoneId = await idOf(phone.cookie);
    const subscribe = (name: string, session: string) =>
      push.subscribe("alice", pushTo(name), session).unwrap();
    subscribe("desktop", await idOf(desktop.cookie));
    subscribe("phone", phoneId);
    const signOut = (cookie: string, id: string) => auth.logoutDevice(request({ cookie }), id);
    expect((await signOut(bob.cookie, phoneId)).unwrap()).toBe(false);
    state.reachable = false;
    expect(code(await signOut(desktop.cookie, phoneId))).toBe("unavailable");
    expect(code(await auth.authenticate(request({ cookie: phone.cookie })))).toBe("ok");
    state.reachable = true;
    expect((await signOut(desktop.cookie, phoneId)).unwrap()).toBe(true);
    expect((await signOut(desktop.cookie, phoneId)).unwrap()).toBe(false);
    expect(state.ended.has("sess_user_alice_2")).toBe(true);
    expect(code(await auth.authenticate(request({ cookie: phone.cookie })))).toBe("unauthorized");
    expect(code(await auth.authenticate(request({ cookie: desktop.cookie })))).toBe("ok");
    expect(database.query("SELECT endpoint FROM native_push_subscriptions").all()).toEqual([
      { endpoint: "https://fcm.googleapis.com/desktop" },
    ]);
  });

  test("tabs exchanging one provider session share one device", async () => {
    const { auth, request, signIn } = setup();
    const tabs = await Promise.all([signIn(), signIn()]);
    const codes = await Promise.all(
      tabs.map(async ({ cookie }) => code(await auth.authenticate(request({ cookie })))),
    );
    expect(codes.toSorted()).toEqual(["ok", "unauthorized"]);
    const live = tabs[codes.indexOf("ok")]!.cookie;
    const devices = (await auth.listDevices(request({ cookie: live }))).unwrap();
    expect(devices).toHaveLength(1);
    (await auth.logoutDevice(request({ cookie: live }), devices[0]!.id)).unwrap();
    expect(code(await auth.authenticate(request({ cookie: live })))).toBe("unauthorized");
  });

  test("a provider session linked while its device is signed out ends too", async () => {
    const { auth, request, signIn, state } = setup();
    const desktop = await signIn();
    const phone = await signIn("user_alice", "sess_phone_old");
    const phoneId = (await auth.authenticate(request({ cookie: phone.cookie }))).unwrap().sessionId;
    const link = (session: string) =>
      auth.establish(
        request({ cookie: phone.cookie, authorization: `Bearer user_alice/${session}` }),
      );
    state.onEndSession = async (id) => {
      if (id === "sess_phone_old") (await link("sess_phone_new")).unwrap();
    };
    expect((await auth.logoutDevice(request({ cookie: desktop.cookie }), phoneId)).unwrap()).toBe(
      true,
    );
    expect([...state.ended]).toEqual(["sess_phone_old", "sess_phone_new"]);
    expect(code(await link("sess_phone_new"))).toBe("unauthorized");
  });

  test("signing out a device ends a newer provider session that failed to link", async () => {
    const { auth, database, store, request, signIn, state } = setup();
    const desktop = await signIn();
    const phone = await signIn("user_alice", "sess_phone_old");
    const phoneId = (await auth.authenticate(request({ cookie: phone.cookie }))).unwrap().sessionId;
    const unlinked = { cookie: "__session=user_alice/sess_phone_new" };
    const principal = (await auth.authenticate(request(unlinked))).unwrap();
    new NativePush(database, store)
      .subscribe("alice", pushTo("phone"), principal.sessionId)
      .unwrap();
    (await auth.logoutDevice(request({ cookie: desktop.cookie }), phoneId)).unwrap();
    expect([...state.ended].toSorted()).toEqual(["sess_phone_new", "sess_phone_old"]);
    expect(code(await auth.establish(request(unlinked)))).toBe("unauthorized");
    expect(code(await auth.authenticate(request({ cookie: desktop.cookie })))).toBe("ok");
    expect(database.query("SELECT endpoint FROM native_push_subscriptions").all()).toEqual([]);
  });

  test("signing out a device spares a provider session another device links meanwhile", async () => {
    const { auth, request, signIn, state } = setup();
    const desktop = await signIn();
    const tablet = await signIn("user_alice", "sess_tablet_old");
    const phone = await signIn("user_alice", "sess_phone");
    const phoneId = (await auth.authenticate(request({ cookie: phone.cookie }))).unwrap().sessionId;
    state.onListSessions = async () => {
      const link = { cookie: tablet.cookie, authorization: "Bearer user_alice/sess_tablet_new" };
      (await auth.establish(request(link))).unwrap();
    };
    (await auth.logoutDevice(request({ cookie: desktop.cookie }), phoneId)).unwrap();
    expect(state.ended.has("sess_phone")).toBe(true);
    expect(state.ended.has("sess_tablet_new")).toBe(false);
  });

  test("a browser without its Lilac cookie yet can sign out another device and stay signed in", async () => {
    const { auth, request, signIn, state } = setup();
    const phone = await signIn("user_alice", "sess_phone");
    const phoneId = (await auth.authenticate(request({ cookie: phone.cookie }))).unwrap().sessionId;
    const desktop = { cookie: "__session=user_alice/sess_desktop" };
    expect((await auth.logoutDevice(request(desktop), phoneId)).unwrap()).toBe(true);
    expect([...state.ended]).toEqual(["sess_phone"]);
    expect(code(await auth.establish(request(desktop)))).toBe("ok");
  });

  test("a tab still on its provider session keeps the device's push link until the session expires", async () => {
    const { auth, database, store, request, signIn, advance } = setup();
    const { cookie } = await signIn();
    const { sessionId } = (await auth.authenticate(request({ cookie }))).unwrap();
    const push = new NativePush(database, store);
    for (const session of [sessionId, "sess_user_alice_1", "sess_unknown"])
      push.subscribe("alice", pushTo("desktop"), session).unwrap();
    expect(database.query("SELECT push_endpoint FROM native_web_sessions").all()).toEqual([
      { push_endpoint: pushTo("desktop").endpoint },
    ]);
    advance(90 * DAY);
    await signIn("user_alice", "sess_user_alice_2");
    expect(database.query("SELECT endpoint FROM native_push_subscriptions").all()).toEqual([]);
  });

  test("an exchange or renewal that finishes after sign-out does not restore the device", async () => {
    const { auth, database, request, signIn, state, advance } = setup();
    const { cookie } = await signIn();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    state.onSessionCheck = async () => {
      started.resolve();
      await release.promise;
    };
    const linking = auth.establish(
      request({ cookie, authorization: "Bearer user_alice/sess_user_alice_2" }),
    );
    await started.promise;
    database.run("DELETE FROM native_web_sessions");
    release.resolve();
    expect(code(await linking)).toBe("unauthorized");
    expect(state.ended.has("sess_user_alice_2")).toBe(true);
    const other = await signIn("user_alice", "sess_3");
    advance(DAY);
    const checking = Promise.withResolvers<void>();
    const confirm = Promise.withResolvers<void>();
    state.onUserCheck = async () => {
      checking.resolve();
      await confirm.promise;
    };
    const renewing = auth.establish(request({ cookie: other.cookie }));
    await checking.promise;
    database.run("DELETE FROM native_web_sessions");
    confirm.resolve();
    expect(code(await renewing)).toBe("unauthorized");
  });

  test("an exchange after sign-out reports a provider session that did not end", async () => {
    const { auth, database, request, signIn, state } = setup();
    const { cookie } = await signIn();
    state.onSessionCheck = async () => {
      database.run("DELETE FROM native_web_sessions");
    };
    state.onEndSession = async () => {
      state.reachable = false;
    };
    const linking = { cookie, authorization: "Bearer user_alice/sess_user_alice_2" };
    expect(code(await auth.establish(request(linking)))).toBe("unavailable");
  });

  test("a renewal keeps a newer provider link and never returns a replaced cookie", async () => {
    const { auth, request, signIn, state, advance } = setup();
    const { cookie } = await signIn();
    const renewDuring = async (concurrent: () => Promise<unknown>) => {
      advance(DAY);
      const checking = Promise.withResolvers<void>();
      const confirm = Promise.withResolvers<void>();
      state.onUserCheck = async () => {
        checking.resolve();
        await confirm.promise;
      };
      const renewing = auth.establish(request({ cookie }));
      await checking.promise;
      await concurrent();
      confirm.resolve();
      return code(await renewing);
    };
    const linked = { cookie, authorization: "Bearer user_alice/sess_new" };
    expect(await renewDuring(() => auth.establish(request(linked)))).toBe("ok");
    expect(await renewDuring(() => signIn("user_alice", "sess_new"))).toBe("unauthorized");
    const live = await signIn("user_alice", "sess_new");
    (await auth.logout(request({ cookie: live.cookie }))).unwrap();
    expect([...state.ended]).toEqual(["sess_new"]);
  });

  test("the current device is known before its Lilac cookie arrives", async () => {
    const { auth, request, signIn } = setup();
    await signIn();
    const devices = await auth.listDevices(
      request({ cookie: "__session=user_alice/sess_user_alice_1" }),
    );
    expect(devices.unwrap().map((device) => device.current)).toEqual([true]);
  });

  test("signing out a device removes a push subscription that no session claimed", async () => {
    const { auth, database, store, request, signIn } = setup();
    const desktop = await signIn();
    const phone = await signIn("user_alice", "sess_user_alice_2");
    const push = new NativePush(database, store);
    const idOf = async (cookie: string) =>
      (await auth.authenticate(request({ cookie }))).unwrap().sessionId;
    push.subscribe("alice", pushTo("desktop"), await idOf(desktop.cookie)).unwrap();
    push.subscribe("alice", pushTo("phone-before-upgrade")).unwrap();
    push.subscribe("bob", pushTo("bob")).unwrap();
    const phoneId = await idOf(phone.cookie);
    (await auth.logoutDevice(request({ cookie: desktop.cookie }), phoneId)).unwrap();
    expect(
      database.query("SELECT endpoint FROM native_push_subscriptions ORDER BY endpoint").all(),
    ).toEqual([
      { endpoint: "https://fcm.googleapis.com/bob" },
      { endpoint: "https://fcm.googleapis.com/desktop" },
    ]);
  });

  test("signing in as another account replaces the session in that browser", async () => {
    const { auth, request, signIn } = setup();
    const alice = await signIn();
    const bob = (
      await auth.establish(
        request({ cookie: alice.cookie, authorization: "Bearer user_bob/sess_bob" }),
      )
    ).unwrap();
    expect(code(await auth.authenticate(request({ cookie: alice.cookie })))).toBe("unauthorized");
    const cookie = bob.setCookie.split(";")[0]!;
    expect((await auth.authenticate(request({ cookie }))).unwrap().userId).toBe("bob");
  });

  test("logout ends one device and its provider session, even during an outage", async () => {
    const { auth, request, signIn, state } = setup();
    const first = await signIn();
    const second = await signIn("user_alice", "sess_user_alice_2");
    state.reachable = false;
    const ended = (await auth.logout(request({ cookie: first.cookie }))).unwrap();
    expect(ended.setCookie).toContain("lilac_native_session=;");
    expect(ended.setCookie).toContain("Max-Age=0");
    expect(state.ended.has("sess_user_alice_1")).toBe(true);
    expect(code(await auth.authenticate(request({ cookie: first.cookie })))).toBe("unauthorized");
    expect(code(await auth.authenticate(request({ cookie: second.cookie })))).toBe("ok");
  });

  test("devices list this user's live sessions by last use, marking the current one", async () => {
    const { auth, request, signIn, advance } = setup();
    const agents = {
      desktop: "Mozilla/5.0 (X11; Linux x86_64) Chrome/142.0.0.0 Safari/537.36",
      phone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7) AppleWebKit/605 Mobile/15E148",
    };
    await signIn("user_bob");
    const unused = await signIn();
    const desktop = await signIn("user_alice", "sess_user_alice_2");
    advance(60 * DAY);
    const renew = (cookie: string, agent: string) =>
      auth.establish(request({ cookie, "user-agent": agent }));
    (await renew(desktop.cookie, agents.desktop)).unwrap();
    advance(DAY);
    (await renew(unused.cookie, agents.phone)).unwrap();
    const list = async () =>
      (await auth.listDevices(request({ cookie: desktop.cookie })))
        .unwrap()
        .map(({ id: _id, ...device }) => device);
    const desktopEntry = {
      name: "Chrome on Linux",
      mobile: false,
      current: true,
      lastUsedAt: (START + 60 * DAY) * 1000,
    };
    expect(await list()).toEqual([
      {
        name: "Safari on iPhone",
        mobile: true,
        current: false,
        lastUsedAt: (START + 61 * DAY) * 1000,
      },
      desktopEntry,
    ]);
    (await auth.logout(request({ cookie: unused.cookie }))).unwrap();
    expect(await list()).toEqual([desktopEntry]);
    expect(code(await auth.listDevices(request({})))).toBe("unauthorized");
  });

  test("signing out all devices ends this user's sessions and push, or nothing on failure", async () => {
    const { auth, database, request, signIn, state } = setup();
    const first = await signIn();
    const second = await signIn("user_alice", "sess_user_alice_2");
    const bob = await signIn("user_bob");
    const push = database.query(
      "INSERT INTO native_push_subscriptions(endpoint,user_id,p256dh,auth,completion,failure) VALUES(?,?,'','',1,1)",
    );
    push.run("https://push/alice", "alice");
    push.run("https://push/bob", "bob");
    state.reachable = false;
    expect(code(await auth.logoutAll(request({ cookie: first.cookie })))).toBe("unavailable");
    expect(code(await auth.authenticate(request({ cookie: first.cookie })))).toBe("ok");
    state.reachable = true;
    expect((await auth.logoutAll(request({ cookie: first.cookie }))).unwrap().userId).toBe("alice");
    for (const { cookie } of [first, second])
      expect(code(await auth.authenticate(request({ cookie })))).toBe("unauthorized");
    // The other device still holds a signed provider token for a moment.
    expect(
      code(await auth.establish(request({ authorization: "Bearer user_alice/sess_user_alice_2" }))),
    ).toBe("unauthorized");
    expect(code(await auth.authenticate(request({ cookie: bob.cookie })))).toBe("ok");
    expect(database.query("SELECT user_id FROM native_push_subscriptions").all()).toEqual([
      { user_id: "bob" },
    ]);
  });
});

test("the gateway sets the cookie, opens sockets with it, and closes them all on logout-all", async () => {
  const { auth, store } = setup();
  const gateway = createNativeGateway({
    hostname: "127.0.0.1",
    port: 0,
    auth,
    webSessions: auth,
    publicAuth: { provider: "clerk" },
    services: {} as NativeRpcServices,
    getViewer: (id) => store.getUser(id).map(nativeUserDisplay),
    reportFatalError: (error) => {
      throw error;
    },
  });
  const { url } = gateway.start().unwrap();
  cleanup.push(gateway.stop);
  const post = (route: string, headers: Record<string, string>) =>
    fetch(new URL(route, url), { method: "POST", headers: { origin, ...headers } });
  const device = async (session: string) => {
    const response = await post("api/auth/session", {
      authorization: `Bearer user_alice/${session}`,
    });
    expect(response.status).toBe(201);
    const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    const socket = new (WebSocket as unknown as {
      new (url: URL, options: { headers: Record<string, string> }): WebSocket;
    })(new URL("api/socket", url.replace("http", "ws")), { headers: { cookie, origin } });
    const closed = new Promise<CloseEvent>((resolve) =>
      socket.addEventListener("close", resolve, { once: true }),
    );
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", reject, { once: true });
    });
    return { cookie, closed };
  };
  const shared = await device("sess_shared");
  const switched = await post("api/auth/session", {
    cookie: shared.cookie,
    authorization: "Bearer user_bob/sess_bob",
  });
  expect(switched.status).toBe(201);
  expect((await shared.closed).code).toBe(4401);
  const desktop = await device("sess_user_alice_1");
  const phone = await device("sess_user_alice_2");
  const listed = await fetch(new URL("api/auth/devices", url), {
    headers: { cookie: desktop.cookie },
  });
  expect(((await listed.json()) as { devices: unknown[] }).devices).toHaveLength(2);
  const tablet = await device("sess_tablet");
  const tabletId = (
    await auth.authenticate(new Request(url, { headers: { cookie: tablet.cookie } }))
  ).unwrap().sessionId;
  const removed = await fetch(new URL(`api/auth/devices/${tabletId}`, url), {
    method: "DELETE",
    headers: { origin, cookie: desktop.cookie },
  });
  expect(removed.status).toBe(200);
  expect((await tablet.closed).code).toBe(4401);
  expect((await post("api/auth/session", { cookie: desktop.cookie })).status).toBe(204);
  const ended = await post("api/auth/logout-all", { cookie: desktop.cookie });
  expect(ended.status).toBe(200);
  expect(ended.headers.get("set-cookie")).toContain("Max-Age=0");
  expect((await Promise.all([desktop.closed, phone.closed])).map((event) => event.code)).toEqual([
    4401, 4401,
  ]);
  expect((await post("api/auth/session", { cookie: phone.cookie })).status).toBe(401);
  expect((await post("api/auth/session", {})).status).toBe(401);
});
