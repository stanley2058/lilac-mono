import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import {
  prepareWebConnection,
  registerConnectionCredentials,
  requireConnectionCredentials,
} from "../src/connection-credentials";

let stop: (() => void) | undefined;
let requests: (string | null)[] = [];

// Answers each session request from the queue, recording the provider token it carried.
function respond(...statuses: number[]): void {
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        requests.push(new Headers(init?.headers).get("authorization"));
        return new Response("{}", { status: statuses.shift() ?? 200 });
      },
      { preconnect: fetch.preconnect },
    ),
  );
}

beforeEach(() => {
  requests = [];
  requireConnectionCredentials(async () => true);
});
afterEach(() => {
  stop?.();
  stop = undefined;
  mock.restore();
  requireConnectionCredentials(async () => false);
});

test("a first connection relies on the session cookie alone", async () => {
  respond();
  await prepareWebConnection();
  expect(requests).toEqual([]);
});

test("a retry with a valid session never asks the provider for a token", async () => {
  respond(200);
  let tokens = 0;
  stop = registerConnectionCredentials(async () => {
    tokens++;
    return "provider-token";
  });
  await prepareWebConnection({ fresh: true });
  expect(requests).toEqual([null]);
  expect(tokens).toBe(0);
});

test("a rejected session waits for the provider and exchanges its token", async () => {
  respond(401, 200);
  const retry = prepareWebConnection({ fresh: true });
  stop = registerConnectionCredentials(async () => "provider-token");
  await retry;
  expect(requests).toEqual([null, "Bearer provider-token"]);
});

test("an ended provider session leaves the rejected session to the sign-in screen", async () => {
  respond(401);
  stop = registerConnectionCredentials(async () => null);
  await prepareWebConnection({ fresh: true });
  expect(requests).toEqual([null]);
});

test("an unreachable server or provider fails the attempt so the connection retries", async () => {
  respond(503, 401);
  stop = registerConnectionCredentials(async () => {
    throw new Error("Offline");
  });
  await expect(prepareWebConnection({ fresh: true })).rejects.toMatchObject({
    code: "SERVICE_UNAVAILABLE",
  });
  await expect(prepareWebConnection({ fresh: true })).rejects.toThrow("Offline");
});

test("password sessions retry with their cookie", async () => {
  respond();
  requireConnectionCredentials(async () => false);
  await prepareWebConnection({ fresh: true });
  expect(requests).toEqual([]);
});

test("a superseded retry settles without fetching a token when the provider loads", async () => {
  respond(401, 401, 200);
  let tokens = 0;
  const stale = prepareWebConnection({ fresh: true });
  const latest = prepareWebConnection({ fresh: true });
  await stale;
  expect(tokens).toBe(0);
  stop = registerConnectionCredentials(async () => {
    tokens++;
    return "provider-token";
  });
  await latest;
  expect(tokens).toBe(1);
});
