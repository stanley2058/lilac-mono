import { describe, expect, it, spyOn } from "bun:test";

import { Result } from "better-result";

import {
  createIssueComment,
  decodeGithubApiErrorResponse,
  GithubApiError,
  listIssueComments,
  retryGithubRequest,
} from "../src/github-api";
import * as githubAuth from "../src/github-auth";
import { RetryBudget } from "@stanley2058/lilac-utils/retry-temporary";
import {
  SurfacePermissionDenied,
  SurfaceRateLimited,
} from "@stanley2058/lilac-surface-contracts/adapter";
import { classifyGithubSurfaceError } from "../src/github-adapter";
import { instantClock } from "../../utils/tests/instant-clock";

function decodedError(
  result: Awaited<ReturnType<typeof decodeGithubApiErrorResponse>>,
): GithubApiError {
  if (result.status === "error") return result.error;
  throw new Error("expected decoded GitHub API error");
}

async function classifyResponse(response: Response) {
  const decoded = await decodeGithubApiErrorResponse(response, "/repos/octo/repo/issues/1");
  return classifyGithubSurfaceError("read-message", decodedError(decoded));
}

describe("GitHub HTTP error classification", () => {
  it("maps an ordinary 403 without Retry-After to permission denied", async () => {
    const response = new Response("Resource not accessible", { status: 403 });
    const decoded = await decodeGithubApiErrorResponse(response, "/repos/octo/repo/issues/1");
    const error = decodedError(decoded);

    expect(error).toBeInstanceOf(GithubApiError);
    expect(error.rateLimit).toBeUndefined();
    expect(classifyGithubSurfaceError("read-message", error)).toBeInstanceOf(
      SurfacePermissionDenied,
    );
  });

  it.each([
    new Response("secondary rate limit exceeded", { status: 403 }),
    new Response("rate limit exceeded", {
      status: 403,
      headers: { "x-ratelimit-remaining": "0" },
    }),
  ])("maps a genuine 403 rate-limit response to rate limited", async (response) => {
    expect(await classifyResponse(response)).toBeInstanceOf(SurfaceRateLimited);
  });

  it("preserves a numeric Retry-After and does not synthesize zero when absent", async () => {
    const withRetryAfter = await decodeGithubApiErrorResponse(
      new Response("rate limited", { status: 429, headers: { "retry-after": "2.5" } }),
      "/repos/octo/repo/issues/1",
    );
    const withoutRetryAfter = await decodeGithubApiErrorResponse(
      new Response("rate limited", { status: 429 }),
      "/repos/octo/repo/issues/1",
    );

    expect(decodedError(withRetryAfter).rateLimit).toEqual({ retryAfterMs: 2500 });
    expect(decodedError(withoutRetryAfter).rateLimit).toEqual({});
  });
});

describe("GitHub request retries", () => {
  async function attemptTwice(refusal: Response, kind: "read" | "write" = "write") {
    const clock = instantClock();
    let attempts = 0;
    const result = await retryGithubRequest(
      kind,
      async () => {
        attempts += 1;
        return attempts === 1
          ? await decodeGithubApiErrorResponse(refusal, "/repos/octo/repo/issues/1/comments")
          : Result.ok("done");
      },
      new RetryBudget(clock),
    );
    return { result, waits: clock.waits };
  }

  it.each([
    ["the time that GitHub names", { "retry-after": "20" }, 20_000],
    ["a minute when GitHub names no time", {}, 60_000],
  ])("waits %s after a rate limit", async (_name, headers, waitMs) => {
    const { result, waits } = await attemptTwice(
      new Response("You have exceeded a secondary rate limit", { status: 403, headers }),
    );

    expect(result.isOk()).toBe(true);
    expect(waits).toEqual([waitMs]);
  });

  it("does not wait for a limit that ends in an hour", async () => {
    const { result, waits } = await attemptTwice(
      new Response("API rate limit exceeded", {
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 3_600),
        },
      }),
    );

    expect(result.isErr()).toBe(true);
    expect(waits).toEqual([]);
  });

  it("does not repeat a request that GitHub refuses", async () => {
    const { result, waits } = await attemptTwice(new Response("Locked", { status: 403 }), "read");

    expect(result.isErr()).toBe(true);
    expect(waits).toEqual([]);
  });

  it.each([
    [
      "a comment",
      (retries: RetryBudget) =>
        createIssueComment({ owner: "octo", repo: "repo", issueNumber: 1, body: "Done", retries }),
    ],
    [
      "a list of comments",
      (retries: RetryBudget) =>
        listIssueComments({ owner: "octo", repo: "repo", number: 1, limit: 100, retries }),
    ],
  ])("ends the wait for %s when the caller cancels it", async (_name, request) => {
    using auth = spyOn(githubAuth, "getPreferredGithubAuthResult").mockResolvedValue(
      Result.ok({ source: "user", apiBaseUrl: "https://github.invalid", token: "test" }),
    );
    using http = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(async () => new Response("limited", { status: 429 }), {
        preconnect: () => undefined,
      }),
    );
    const budget: RetryBudget = new RetryBudget({
      now: () => 0,
      sleep: async () => budget.cancel(),
    });

    await expect(request(budget)).rejects.toThrow("429");
    expect(auth).toHaveBeenCalledTimes(1);
    expect(http).toHaveBeenCalledTimes(1);
  });

  it("checks the repair deadline again before retrying a rate-limited comment", async () => {
    using auth = spyOn(githubAuth, "getPreferredGithubAuthResult").mockResolvedValue(
      Result.ok({ source: "user", apiBaseUrl: "https://github.invalid", token: "test" }),
    );
    let open = true;
    using http = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () =>
          open
            ? new Response("limited", { status: 429, headers: { "retry-after": "1" } })
            : Response.json({ id: 42 }),
        { preconnect: () => undefined },
      ),
    );
    const retries = new RetryBudget({
      now: () => 0,
      sleep: async () => {
        open = false;
      },
    });
    await expect(
      createIssueComment({
        owner: "octo",
        repo: "repo",
        issueNumber: 1,
        body: "Done",
        retries,
        mayStillWrite: () => open,
      }),
    ).rejects.toThrow("repair");
    expect(auth).toHaveBeenCalledTimes(1);
    expect(http).toHaveBeenCalledTimes(1);
  });

  it("repeats a read after an outage, but not a write", async () => {
    const outage = () => new Response("Bad gateway", { status: 502 });

    const read = await attemptTwice(outage(), "read");
    expect(read.result.isOk()).toBe(true);
    expect(read.waits).toEqual([1_000]);

    const write = await attemptTwice(outage(), "write");
    expect(write.result.isErr()).toBe(true);
    expect(write.waits).toEqual([]);
  });
});
