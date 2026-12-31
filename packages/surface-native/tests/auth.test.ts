import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { Result } from "better-result";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import {
  createNativeLocalAuthenticator,
  nativeLoginClient,
  type NativeLoginClient,
} from "../src/auth-local";
import { createNativeClerkAuthenticator, providerProfile } from "../src/auth-clerk";
import {
  authFailure,
  checkNativeRequestOrigin,
  sameNativePrincipal,
  type NativePrincipal,
} from "../src/auth";

const origin = "https://lilac.example";
const issuer = "https://fixture.clerk.accounts.dev";

function request(token: string, extra: Record<string, string> = {}): Request {
  return new Request(`${origin}/native`, {
    headers: { authorization: `Bearer ${token}`, ...extra },
  });
}

describe("native local authentication", () => {
  async function setup(passwordValue = "fixture-password", usernameValue = "operator") {
    let clock = 1000;
    const auth = createNativeLocalAuthenticator(
      {
        ownerUserId: "owner",
        username: usernameValue,
        passwordHash: await Bun.password.hash(passwordValue, {
          algorithm: "argon2id",
          memoryCost: 8,
          timeCost: 1,
        }),
        signingKey: crypto.getRandomValues(new Uint8Array(32)),
        installationId: "fixture",
        allowedOrigins: [origin],
        sessionLifetimeSeconds: 60,
      },
      () => clock,
    );
    const login = (
      password = passwordValue,
      client: NativeLoginClient = { address: "203.0.113.1" },
    ) =>
      auth.login(
        new Request(`${origin}/login`, {
          method: "POST",
          headers: {
            authorization: `Basic ${Buffer.from(`${usernameValue}:${password}`, "utf8").toString("base64")}`,
            origin,
          },
        }),
        client,
      );
    return {
      auth,
      login,
      advance: () => {
        clock += 61;
      },
    };
  }

  test("fixed owner login supports HTTP, socket and resources, then revokes on logout", async () => {
    const { auth, login } = await setup();
    const result = (await login()).unwrap();
    expect(result.setCookie).toContain("HttpOnly; SameSite=Strict");
    expect(result.setCookie).toContain("Secure");
    expect((await auth.authenticate(request(result.token))).unwrap().userId).toBe("owner");
    const cookie = new Request(`${origin}/resource`, {
      headers: { cookie: result.setCookie.split(";")[0]! },
    });
    expect((await auth.authenticate(cookie)).isOk()).toBe(true);
    expect(
      (await auth.authenticate(cookie, { socket: true })).match({
        ok: () => "unexpected success",
        err: (error) => error.code,
      }),
    ).toBe("forbidden");
    expect((await auth.authenticate(request(result.token), { socket: true })).isOk()).toBe(true);
    expect((await auth.reauthenticate(result.principal, request(result.token))).isOk()).toBe(true);
    expect((await auth.logout(request(result.token))).isOk()).toBe(true);
    expect(auth.checkSession(result.principal).isErr()).toBe(true);
    expect(
      (await auth.authenticate(request(result.token))).match({
        ok: () => "unexpected success",
        err: (error) => error.code,
      }),
    ).toBe("unauthorized");
  });

  test("Basic login decodes UTF-8 credentials and rejects invalid UTF-8", async () => {
    const { auth, login } = await setup("密碼-☕", "使用者");
    expect((await login()).unwrap().principal.providerUserId).toBe("使用者");
    const invalid = new Request(`${origin}/login`, {
      method: "POST",
      headers: { authorization: `Basic ${btoa("\xff:password")}`, origin },
    });
    expect((await auth.login(invalid, { address: "203.0.113.2" })).isErr()).toBe(true);
  });

  test("rejects expiry, wrong credential, foreign origin, cross-provider tokens and identity swaps", async () => {
    const { auth, login, advance } = await setup();
    expect(
      (await login("wrong")).match({ ok: () => "unexpected success", err: (error) => error.code }),
    ).toBe("unauthorized");
    const result = (await login()).unwrap();
    expect(
      (await auth.authenticate(request(result.token, { origin: "https://evil.example" }))).match({
        ok: () => "unexpected success",
        err: (error) => error.code,
      }),
    ).toBe("forbidden");
    expect(
      (await auth.authenticate(request("not-a-session"))).match({
        ok: () => "unexpected success",
        err: (error) => error.code,
      }),
    ).toBe("unauthorized");
    expect(
      (
        await auth.reauthenticate({ ...result.principal, userId: "other" }, request(result.token))
      ).match({ ok: () => "unexpected success", err: (error) => error.code }),
    ).toBe("forbidden");
    expect(
      sameNativePrincipal(result.principal, { ...result.principal, provider: "clerk" }).match({
        ok: () => "unexpected success",
        err: (error) => error.code,
      }),
    ).toBe("forbidden");
    advance();
    expect(
      (await auth.authenticate(request(result.token))).match({
        ok: () => "unexpected success",
        err: (error) => error.code,
      }),
    ).toBe("unauthorized");
  });

  test("bounds failed login attempts before expensive password verification", async () => {
    const { login } = await setup();
    for (let i = 0; i < 5; i++)
      expect(
        (await login("wrong")).match({
          ok: () => "unexpected success",
          err: (error) => error.code,
        }),
      ).toBe("unauthorized");
    expect(
      (await login()).match({ ok: () => "unexpected success", err: (error) => error.code }),
    ).toBe("rate_limited");
  });

  const outcome = (result: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>["login"]>>) =>
    result.match({ ok: () => "ok", err: (error) => error.code });

  test("one client's failures behind a proxy do not lock out another client", async () => {
    const { login } = await setup();
    const proxy = "172.18.0.1";
    const attacker = { address: "203.0.113.1", proxy };
    for (let i = 0; i < 5; i++)
      expect(outcome(await login("wrong", attacker))).toBe("unauthorized");
    expect(outcome(await login(undefined, attacker))).toBe("rate_limited");
    expect(outcome(await login(undefined, { address: "203.0.113.2", proxy }))).toBe("ok");
  });

  test("successful logins do not use up attempts", async () => {
    const { login } = await setup();
    for (let i = 0; i < 8; i++) expect(outcome(await login())).toBe("ok");
  });

  test("a login that finishes late does not forgive a newer window", async () => {
    const { login, advance } = await setup();
    const verify = Bun.password.verify;
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const spy = spyOn(Bun.password, "verify").mockImplementationOnce(async (password, hash) => {
      started.resolve();
      await gate.promise;
      return verify(password, hash);
    });
    const late = login();
    await started.promise;
    advance();
    for (let i = 0; i < 5; i++) expect(outcome(await login("wrong"))).toBe("unauthorized");
    gate.resolve();
    expect(outcome(await late)).toBe("ok");
    expect(outcome(await login("wrong"))).toBe("rate_limited");
    spy.mockRestore();
  });

  test("a proxy that passes on forged addresses still has a guess limit", async () => {
    const { login } = await setup();
    const proxy = "172.18.0.1";
    for (let i = 0; i < 100; i++)
      expect(outcome(await login("wrong", { address: `198.51.100.${i}`, proxy }))).toBe(
        "unauthorized",
      );
    expect(outcome(await login("wrong", { address: "203.0.113.9", proxy }))).toBe("rate_limited");
  });

  test("many clients cannot exhaust login tracking", async () => {
    const { login } = await setup();
    for (let i = 0; i < 1030; i++) await login("wrong", { address: `client-${i}` });
    expect(outcome(await login(undefined, { address: "203.0.113.9" }))).toBe("ok");
  });

  test("only a private peer's last forwarded address identifies a login client", () => {
    const client = (peer: string | undefined, forwarded?: string) =>
      nativeLoginClient(
        new Request(origin, forwarded ? { headers: { "x-forwarded-for": forwarded } } : {}),
        peer,
      );
    expect(client("8.8.8.8", "1.1.1.1")).toEqual({ address: "8.8.8.8" });
    expect(client("::ffff:8.8.8.8", "1.1.1.1")).toEqual({ address: "8.8.8.8" });
    expect(client("172.18.0.1", "9.9.9.9, 1.1.1.1")).toEqual({
      address: "1.1.1.1",
      proxy: "172.18.0.1",
    });
    expect(client("172.18.0.1", "not-an-address")).toEqual({ address: "172.18.0.1" });
    expect(client("127.0.0.1")).toEqual({ address: "127.0.0.1" });
    expect(client(undefined, "1.1.1.1")).toEqual({ address: "unknown" });
    expect(client("172.18.0.1", "::ffff:1.1.1.1").address).toBe("1.1.1.1");
    expect(client("172.18.0.1", "::ffff:101:101")).not.toEqual(
      client("172.18.0.1", "::ffff:102:102"),
    );
    expect(client("2606:4700:1:2:3::1")).toEqual(client("2606:4700:0001:2::9"));
    expect(client("2606:4700:1:2::1")).not.toEqual(client("2606:4700:1:3::1"));
  });

  test("cookie mutations require an allowed origin even when GET reads work", () => {
    const cookie = new Request(`${origin}/native`, {
      headers: { cookie: "lilac_native_session=x" },
    });
    expect(checkNativeRequestOrigin(cookie, [origin]).isOk()).toBe(true);
    expect(
      checkNativeRequestOrigin(cookie, [origin], { mutation: true }).match({
        ok: () => "unexpected success",
        err: (error) => error.code,
      }),
    ).toBe("forbidden");
    expect(
      checkNativeRequestOrigin(
        new Request(`${origin}/native`, { headers: { cookie: "x=y", origin } }),
        [origin],
        { socket: true },
      ).isOk(),
    ).toBe(true);
  });
});

describe("native Clerk authentication with real SDK and signed fixtures", () => {
  let signingKeys: ReturnType<typeof generateKeyPair> | undefined;
  async function setup(oauthClientId: string | null = "client_fixture") {
    const keys = await (signingKeys ??= generateKeyPair("RS256", { extractable: true }));
    const auth = (
      await createNativeClerkAuthenticator({
        secretKey: "sk_test_fixture",
        publishableKey: `pk_test_${btoa("fixture.clerk.accounts.dev$")}`,
        jwtKey: await exportSPKI(keys.publicKey),
        issuer,
        oauthClientId: oauthClientId ?? undefined,
        allowedOrigins: [origin],
        resolveUser: async (id) =>
          id === "user_fixture"
            ? Result.ok({ userId: "owner" })
            : Result.err(authFailure("forbidden", "User is not registered")),
      })
    ).unwrap();
    const sign = (claims: Record<string, string | number | undefined> = {}, oauth = false) =>
      new SignJWT({ ...(oauth ? {} : { sid: "sess_fixture", azp: origin }), ...claims })
        .setProtectedHeader({ alg: "RS256", kid: "fixture", typ: oauth ? "at+jwt" : "JWT" })
        .setIssuer(typeof claims.iss === "string" ? claims.iss : issuer)
        .setSubject(typeof claims.sub === "string" ? claims.sub : "user_fixture")
        .setIssuedAt()
        .setNotBefore(Math.floor(Date.now() / 1000) - 1)
        .setExpirationTime(typeof claims.exp === "number" ? claims.exp : "1m")
        .sign(keys.privateKey);
    return { auth, sign };
  }

  test("accepts verified browser session and configured public OAuth user token", async () => {
    const { auth, sign } = await setup();
    expect((await auth.authenticate(request(await sign()))).unwrap().userId).toBe("owner");
    const oauth = await sign({ client_id: "client_fixture", jti: "oat_fixture" }, true);
    const identity = (await auth.authenticate(request(oauth))).unwrap();
    expect(identity.sessionId).toBe("oat_fixture");
    expect(identity.providerUserId).toBe("user_fixture");
    expect((await auth.logout(request(oauth))).isOk()).toBe(true);
    expect(
      (await auth.authenticate(request(oauth))).match({
        ok: () => "unexpected success",
        err: (error) => error.code,
      }),
    ).toBe("unauthorized");
  });

  test("a session that Clerk could not end stays refused, and ends once Clerk answers", async () => {
    const { auth, sign } = await setup();
    let reachable = false;
    const tries: string[] = [];
    const fetcher = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: string | URL | Request) => {
          tries.push(new URL(input instanceof Request ? input.url : input).pathname);
          const headers = { "content-type": "application/json" };
          if (!reachable) return Response.json({ errors: [] }, { status: 400, headers });
          return Response.json({ object: "session", id: "sess_fixture" }, { headers });
        },
        { preconnect: fetch.preconnect },
      ),
    );
    const start = Date.now();
    const useAfter = async (seconds: number) => {
      setSystemTime(start + seconds * 1000);
      return (await auth.authenticate(request(await sign()))).isOk();
    };
    try {
      expect((await auth.endSession("sess_fixture")).isErr()).toBe(true);
      expect(await useAfter(1)).toBe(false);
      expect(tries).toHaveLength(1);
      expect(await useAfter(3600)).toBe(false);
      expect(await useAfter(3601)).toBe(false);
      expect(tries).toHaveLength(2);
      reachable = true;
      expect(await useAfter(7200)).toBe(false);
      expect(await useAfter(7260)).toBe(false);
      expect(tries).toHaveLength(3);
    } finally {
      setSystemTime();
      fetcher.mockRestore();
    }
  });

  test("ending a user's sessions reads every page and keeps the excluded ones", async () => {
    const { auth } = await setup();
    const active = Array.from({ length: 501 }, (_, index) => `sess_${index}`);
    const ended: string[] = [];
    // The SDK parses only this exact content type.
    const headers = { "content-type": "application/json" };
    const fetcher = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: string | URL | Request) => {
          const url = new URL(input instanceof Request ? input.url : input);
          const revoked = /sessions\/(\w+)\/revoke$/.exec(url.pathname)?.[1];
          if (revoked) {
            ended.push(revoked);
            return Response.json({ object: "session", id: revoked }, { headers });
          }
          const offset = Number(url.searchParams.get("offset"));
          const page = active.slice(offset, offset + Number(url.searchParams.get("limit")));
          return Response.json(
            {
              data: page.map((id) => ({ object: "session", id })),
              total_count: active.length,
            },
            { headers },
          );
        },
        { preconnect: fetch.preconnect },
      ),
    );
    const principal: NativePrincipal = {
      userId: "owner",
      providerUserId: "user_fixture",
      provider: "clerk",
      expiresAt: Number.MAX_SAFE_INTEGER,
      sessionId: "sess_0",
    };
    expect(auth.checkSession(principal).isOk()).toBe(true);
    let endedInSameTurn = false;
    const result = await auth.endUserSessions("user_fixture", () => {
      queueMicrotask(() => {
        endedInSameTurn = auth.checkSession(principal).isErr();
      });
      return Result.ok(["sess_500"]);
    });
    fetcher.mockRestore();
    expect(result.isOk()).toBe(true);
    expect(endedInSameTurn).toBe(true);
    expect(ended.toSorted()).toEqual(active.slice(0, 500).toSorted());
  });

  test("without an OAuth client, browser sessions work and OAuth user tokens are rejected", async () => {
    const { auth, sign } = await setup(null);
    expect((await auth.authenticate(request(await sign()))).unwrap().userId).toBe("owner");
    const oauth = await sign({ client_id: "client_fixture", jti: "oat_fixture" }, true);
    expect((await auth.authenticate(request(oauth))).isErr()).toBe(true);
  });

  test("rejects bad issuer/client/user/origin and expired or forged signatures", async () => {
    const { auth, sign } = await setup();
    for (const token of [
      await sign({ iss: "https://wrong.example" }),
      await sign({ exp: 1 }),
      await sign({ sub: "user_unknown" }),
      await sign({ client_id: "wrong", jti: "oat_fixture" }, true),
      "malformed",
    ]) {
      expect((await auth.authenticate(request(token))).isErr()).toBe(true);
    }
    const token = await sign();
    expect(
      (await auth.authenticate(request(token, { origin: "https://wrong.example" }))).match({
        ok: () => "unexpected success",
        err: (error) => error.code,
      }),
    ).toBe("forbidden");
    expect((await auth.authenticate(request(`${token.slice(0, -10)}aaaaaaaaaa`))).isErr()).toBe(
      true,
    );
  });

  test("session authorized party is required independently of OAuth client authority", async () => {
    const { auth, sign } = await setup();
    for (const azp of [undefined, "https://foreign.example"]) {
      const token = await sign({ azp });
      expect(
        (await auth.authenticate(request(token))).match({
          ok: () => "accepted",
          err: (error) => error.code,
        }),
      ).toBe("forbidden");
    }
    const current = (
      await auth.authenticate(
        request(await sign({ client_id: "client_fixture", jti: "oat_first" }, true)),
      )
    ).unwrap();
    const rotated = await auth.reauthenticate(
      current,
      request(await sign({ client_id: "client_fixture", jti: "oat_rotated" }, true)),
    );
    expect(rotated.unwrap().sessionId).toBe("oat_rotated");
    expect(rotated.unwrap().userId).toBe(current.userId);
    expect(
      (
        await auth.reauthenticate(
          current,
          request(await sign({ client_id: "wrong", jti: "oat_wrong" }, true)),
        )
      ).isErr(),
    ).toBe(true);
    expect(
      (
        await auth.reauthenticate(
          current,
          request(
            await sign(
              { client_id: "client_fixture", sub: "user_unknown", jti: "oat_other" },
              true,
            ),
          ),
        )
      ).isErr(),
    ).toBe(true);
  });

  test("preserves Clerk handshake instead of declaring logout", async () => {
    const { auth, sign } = await setup();
    const token = await sign({ exp: 1 });
    const response = await auth.authenticate(
      new Request(`${origin}/`, {
        headers: {
          cookie: `__session=${token}; __client_uat=1`,
          accept: "text/html",
          "sec-fetch-dest": "document",
        },
      }),
    );
    expect(response.match({ ok: () => "unexpected success", err: (error) => error.code })).toBe(
      "handshake",
    );
  });
});

test("provider profiles expose only verified Discord account IDs", () => {
  const profile = providerProfile({
    id: "clerk-user",
    firstName: "Stanley",
    lastName: null,
    username: null,
    hasImage: false,
    imageUrl: "",
    externalAccounts: [
      { provider: "oauth_discord", providerUserId: "123", verification: { status: "verified" } },
      { provider: "discord", providerUserId: "456", verification: { status: "unverified" } },
      { provider: "discord", providerUserId: "789", verification: null },
      { provider: "google", providerUserId: "999", verification: { status: "verified" } },
      { provider: "discord", providerUserId: "bad-id", verification: { status: "verified" } },
    ],
  });
  expect(profile.discordUserIds).toEqual(["123"]);
});
