import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import * as timers from "node:timers/promises";
import { Panic } from "better-result";
import {
  clearCodexTokensResult,
  readCodexTokens,
  saveRotatedCodexTokens,
  writeCodexTokens,
  type CodexOAuthTokens,
} from "../codex-oauth";
import { createCodexOAuthAuthorization, refreshCodexOAuthTokens } from "../codex-provider-auth";

const originalFetch = globalThis.fetch;
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  globalThis.fetch = originalFetch;
});
const expired: CodexOAuthTokens = {
  type: "oauth",
  access: "expired",
  refresh: "refresh",
  expires: 0,
  accountId: "account",
};

describe("shared Codex OAuth authorization", () => {
  test("one caller can cancel a shared refresh while another receives rotated credentials", async () => {
    const refreshStarted = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<Response>();
    const secondRead = Promise.withResolvers<void>();
    let refreshCalls = 0;
    let reads = 0;
    let current = expired;
    globalThis.fetch = (async (_input, init) => {
      refreshCalls += 1;
      expect(init?.signal?.aborted).not.toBe(true);
      refreshStarted.resolve();
      return await releaseRefresh.promise;
    }) as typeof fetch;
    const authorize = createCodexOAuthAuthorization({
      readTokens: async () => {
        reads += 1;
        if (reads === 3) secondRead.resolve();
        return current;
      },
      writeTokens: async (tokens) => {
        current = tokens;
      },
    });
    const controller = new AbortController();
    const first = authorize(controller.signal).then(
      () => undefined,
      (error) => error,
    );
    await refreshStarted.promise;
    const second = authorize();
    await secondRead.promise;
    const reason = new DOMException("cancelled", "AbortError");
    controller.abort(reason);
    expect(await first).toBe(reason);
    releaseRefresh.resolve(Response.json({ access_token: "fresh", refresh_token: "rotated" }));
    expect(await second).toEqual({
      authorization: "Bearer fresh",
      "chatgpt-account-id": "account",
      originator: "lilac",
    });
    expect(refreshCalls).toBe(1);
    expect(current.refresh).toBe("rotated");
  });

  test("retains the original Panic after a refresh failure and permits a later attempt", async () => {
    const panic = new Panic({ message: "refresh defect" });
    let calls = 0;
    let current = expired;
    globalThis.fetch = (async (_input, _init) => {
      calls += 1;
      if (calls === 1) throw panic;
      return Response.json({ access_token: "fresh" });
    }) as typeof fetch;
    const authorize = createCodexOAuthAuthorization({
      readTokens: async () => current,
      writeTokens: async (tokens) => {
        current = tokens;
      },
    });
    await expect(authorize()).rejects.toBe(panic);
    expect(await authorize()).toMatchObject({ authorization: "Bearer fresh" });
    expect(calls).toBe(2);
  });
});

test("default native and fallback factories share one refresh while callers cancel independently", async () => {
  await writeCodexTokens(expired);
  const refreshStarted = Promise.withResolvers<void>();
  const releaseRefresh = Promise.withResolvers<Response>();
  let refreshCalls = 0;
  globalThis.fetch = (async (_input, init) => {
    refreshCalls += 1;
    expect(init?.signal?.aborted).not.toBe(true);
    refreshStarted.resolve();
    return await releaseRefresh.promise;
  }) as typeof fetch;
  try {
    const nativeAuthorization = createCodexOAuthAuthorization();
    const fallbackAuthorization = createCodexOAuthAuthorization();
    expect(nativeAuthorization).toBe(fallbackAuthorization);
    const controller = new AbortController();
    const native = nativeAuthorization(controller.signal).then(
      () => undefined,
      (error) => error,
    );
    await refreshStarted.promise;
    const fallback = fallbackAuthorization();
    const reason = new DOMException("native caller cancelled", "AbortError");
    controller.abort(reason);
    expect(await native).toBe(reason);
    releaseRefresh.resolve(
      Response.json({ access_token: "shared-fresh", refresh_token: "shared-rotated" }),
    );
    expect(await fallback).toMatchObject({ authorization: "Bearer shared-fresh" });
    expect(refreshCalls).toBe(1);
    expect((await readCodexTokens())?.refresh).toBe("shared-rotated");
  } finally {
    releaseRefresh.resolve(Response.json({ access_token: "cleanup" }));
    expect((await clearCodexTokensResult()).isOk()).toBe(true);
  }
});

test("injected authorization stores retain isolated refresh coordinators", () => {
  const options = { readTokens: async () => expired, writeTokens: async () => {} };
  expect(createCodexOAuthAuthorization(options)).not.toBe(createCodexOAuthAuthorization(options));
});

test.each([400, 401, 403])(
  "rejects a failed generation once (%d) and accepts a new login",
  async (status) => {
    let current = expired;
    let count = 0;
    globalThis.fetch = (async (_input, _init) => {
      count++;
      if (count === 1)
        return Response.json({ error: { code: "refresh_token_reused" } }, { status });
      return Response.json({ access_token: "fresh" });
    }) as typeof fetch;
    const store = {
      readTokens: async () => current,
      writeTokens: async (value: CodexOAuthTokens) => {
        current = value;
      },
    };
    const native = createCodexOAuthAuthorization(store);
    const fallback = createCodexOAuthAuthorization(store);
    await expect(native()).rejects.toThrow(`Token refresh failed: ${status}`);
    await expect(fallback()).rejects.toThrow(`Token refresh failed: ${status}`);
    expect(count).toBe(1);
    current = { ...expired, refresh: "replacement" };
    expect(await fallback()).toMatchObject({ authorization: "Bearer fresh" });
    expect(count).toBe(2);
  },
);

test("shares one retry and one write across providers through credential persistence", async () => {
  let current = expired;
  const saving = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let requests = 0;
  let writes = 0;
  globalThis.fetch = (async (_input, _init) => {
    requests++;
    if (requests === 1) return new Response(null, { status: 503 });
    return Response.json({ access_token: "fresh", refresh_token: "rotated" });
  }) as typeof fetch;
  const store = {
    readTokens: async () => current,
    writeTokens: async (value: CodexOAuthTokens) => {
      writes++;
      saving.resolve();
      await release.promise;
      current = value;
    },
  };
  const sleep = spyOn(timers, "setTimeout").mockResolvedValue(undefined);
  cleanups.push(() => sleep.mockRestore());
  const first = createCodexOAuthAuthorization(store)();
  await saving.promise;
  const second = createCodexOAuthAuthorization(store)();
  release.resolve();
  expect(await Promise.all([first, second])).toEqual([
    expect.objectContaining({ authorization: "Bearer fresh" }),
    expect.objectContaining({ authorization: "Bearer fresh" }),
  ]);
  expect(sleep.mock.calls.map(([delay]) => delay)).toEqual([250]);
  expect(requests).toBe(2);
  expect(writes).toBe(1);
});

test("a delayed Codex refresh cannot replace a new sign-in", async () => {
  let current = expired;
  globalThis.fetch = (async (_input, _init) => {
    current = {
      ...expired,
      access: "new-login",
      refresh: "replacement",
      expires: Number.MAX_SAFE_INTEGER,
    };
    return Response.json({ access_token: "obsolete", refresh_token: "old-rotation" });
  }) as typeof fetch;
  const authorize = createCodexOAuthAuthorization({
    readTokens: async () => current,
    writeTokens: async (value) => {
      current = value;
    },
  });
  expect(await authorize()).toMatchObject({ authorization: "Bearer new-login" });
  expect(current.refresh).toBe("replacement");
});

test.each([401, 403, 200])("a stalled %d body cannot cause a replay", async (status) => {
  const started = Promise.withResolvers<void>();
  let calls = 0;
  const options = {
    readTokens: async () => expired,
    writeTokens: async () => {},
    fetch: async () => {
      calls++;
      return Object.assign(new Response(null, { status }), {
        json: () => {
          started.resolve();
          return new Promise<never>(() => {});
        },
      });
    },
  };
  jest.useFakeTimers({ now: 0 });
  try {
    const first = refreshCodexOAuthTokens(expired, options).catch((error: unknown) => error);
    await started.promise;
    jest.advanceTimersByTime(45_000);
    const error = await first;
    if (status !== 200) expect(error).toMatchObject({ status });
    await expect(refreshCodexOAuthTokens(expired, options)).rejects.toBe(error);
    expect(calls).toBe(1);
  } finally {
    jest.useRealTimers();
  }
});

test("a late Codex failure cannot forget a newer rejection", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();
  let current = expired;
  let calls = 0;
  const options = {
    readTokens: async () => current,
    writeTokens: async () => {},
    fetch: async () => {
      if (++calls > 1) return new Response(null, { status: 403 });
      started.resolve();
      return release.promise;
    },
  };
  const first = refreshCodexOAuthTokens(current, options);
  await started.promise;
  current = { ...expired, refresh: "replacement" };
  await expect(refreshCodexOAuthTokens(current, options)).rejects.toThrow("403");
  release.resolve(new Response(null, { status: 401 }));
  await expect(first).rejects.toThrow("401");
  await expect(refreshCodexOAuthTokens(current, options)).rejects.toThrow("403");
  expect(calls).toBe(2);
});

test("a stale caller saves the rotation of the latest expired access token", async () => {
  let current = { ...expired, access: "newer" };
  await refreshCodexOAuthTokens(expired, {
    readTokens: async () => current,
    writeTokens: async (tokens) => {
      current = tokens;
    },
    fetch: async () => Response.json({ access_token: "fresh", refresh_token: "rotated" }),
  });
  expect(current.refresh).toBe("rotated");
});

test("a rotation and logout commit in order under the same credential lock", async () => {
  await writeCodexTokens(expired);
  const rotated = { ...expired, access: "fresh", refresh: "rotated" };
  const saving = saveRotatedCodexTokens(expired, rotated);
  const logout = clearCodexTokensResult();
  expect((await saving).unwrap()).toEqual(rotated);
  expect((await logout).isOk()).toBe(true);
  expect(await readCodexTokens()).toBeNull();
  expect((await saveRotatedCodexTokens(expired, rotated)).unwrap()).toBeNull();
  expect(await readCodexTokens()).toBeNull();
});
