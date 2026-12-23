import { describe, expect, it, spyOn } from "bun:test";

import { createLogger } from "@stanley2058/lilac-utils/logging";
import { APICallError, RetryError } from "ai";

import {
  createTransientModelRetryController,
  isRetryableTransientModelError,
} from "../transient-model-retry";

const SAFE_MODEL_CALL_CONTEXT = {
  retrySafety: { canRetry: true } as const,
  phase: "model-call" as const,
};

function createTestLogger() {
  return createLogger({ module: "transient-model-retry-test", logLevel: "fatal" });
}

function apiCallError(statusCode: number, message: string) {
  return new APICallError({
    message,
    url: "https://provider.test",
    requestBodyValues: {},
    statusCode,
    responseBody: JSON.stringify({ error: { message } }),
  });
}

describe("transient model fallback", () => {
  it("classifies validated transient status, network, exhaustion, and retry phrases", () => {
    for (const error of [
      { statusCode: 524 },
      "failed to fetch",
      "getaddrinfo ENOTFOUND api.example.test",
      "EAI_AGAIN",
      "connect ECONNREFUSED",
      "request ETIMEDOUT",
      '{"code":"resource_exhausted"}',
      "Please retry your request",
      "Try your request again",
      new Error("Response stream ended before a terminal response event"),
    ]) {
      expect(isRetryableTransientModelError(error)).toBe(true);
    }
  });

  it.each([
    [400, "image exceeds 5 MB maximum: 6291456 bytes > 5242880 bytes"],
    [400, "Provider returned error"],
    [400, "max_tokens: 65000 > 64000, which is the maximum allowed"],
    [400, "tools.3.input_schema: property 'timeout' is not valid"],
    [402, "You requested up to 15000 tokens"],
    [404, "No such model (request 6f502c1e)"],
  ])("does not retry a %d because of its text: %s", (statusCode, message) => {
    const error = apiCallError(statusCode, message);
    expect(isRetryableTransientModelError(error)).toBe(false);
    expect(isRetryableTransientModelError({ error: { code: statusCode, message } })).toBe(false);
    expect(isRetryableTransientModelError(new Error(message, { cause: error }))).toBe(false);
    expect(
      isRetryableTransientModelError(
        new RetryError({ message, reason: "errorNotRetryable", errors: [error] }),
      ),
    ).toBe(false);
  });

  it.each([408, 409, 429, 500, 503, 524, 529])("retries a %d without a telling text", (status) => {
    expect(isRetryableTransientModelError({ statusCode: status, message: "Sorry" })).toBe(true);
    expect(isRetryableTransientModelError({ error: { code: String(status) } })).toBe(true);
  });

  it("retries a rate limit that counts tokens", () => {
    expect(isRetryableTransientModelError(apiCallError(429, "Too many tokens, please wait."))).toBe(
      true,
    );
  });

  it("reads the text of an error that names no error status", () => {
    for (const error of [
      new Error("WebSocket connection to 'wss://x/' failed: Expected 101 status code: 503"),
      new Error("Unexpected server response: 502"),
      new Error("API Error: 529 Service busy"),
      // The SDK sets this for each stream error whose status it does not know.
      Object.assign(new Error("Our servers are overloaded."), { isRetryable: false }),
      apiCallError(200, "terminated"),
    ]) {
      expect(isRetryableTransientModelError(error)).toBe(true);
    }
    for (const text of [
      "6291456 bytes > 5242880 bytes",
      "Expected 101 status code: 401",
      "at most 500 tools",
    ]) {
      expect(isRetryableTransientModelError(text)).toBe(false);
    }
  });

  it("gives every advanced candidate a fresh same-model retry budget", async () => {
    const logger = createTestLogger();
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    const advanceCalls: string[] = [];
    let candidate = "primary/one";
    const controller = createTransientModelRetryController({
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 },
      logger,
      requestId: "request-1",
      sessionId: "session-1",
      modelSpec: candidate,
      advanceModel: async () => {
        advanceCalls.push(candidate);
        if (candidate === "primary/one") {
          candidate = "fallback/two";
          return { ok: true, modelSpec: candidate };
        }
        return { ok: false, reason: "fallback-chain-exhausted" };
      },
    });
    const error = { statusCode: 503, message: "Service unavailable" };

    try {
      await expect(controller.handler(error, SAFE_MODEL_CALL_CONTEXT)).resolves.toBe("retry");
      await expect(controller.handler(error, SAFE_MODEL_CALL_CONTEXT)).resolves.toBe("retry");
      await expect(controller.handler(error, SAFE_MODEL_CALL_CONTEXT)).resolves.toBe("retry");
      await expect(controller.handler(error, SAFE_MODEL_CALL_CONTEXT)).resolves.toBe("fail");

      expect(advanceCalls).toEqual(["primary/one", "fallback/two"]);
      const logs = JSON.stringify(warn.mock.calls);
      expect(logs).toContain('"modelSpec":"fallback/two"');
      expect(logs).toContain("fallback-chain-exhausted");
      expect(logs).toContain("transient model retry exhausted");
    } finally {
      warn.mockRestore();
    }
  });

  it("advances immediately when same-model retry is disabled", async () => {
    let advances = 0;
    const controller = createTransientModelRetryController({
      retry: { enabled: false, maxRetries: 0, baseDelayMs: 10, maxDelayMs: 10 },
      logger: createTestLogger(),
      requestId: "request-1",
      sessionId: "session-1",
      modelSpec: "primary/one",
      advanceModel: async () => {
        advances += 1;
        return { ok: true, modelSpec: "fallback/two" };
      },
    });

    await expect(controller.handler({ statusCode: 503 }, SAFE_MODEL_CALL_CONTEXT)).resolves.toBe(
      "retry",
    );
    expect(advances).toBe(1);
  });

  it("advances exhausted AI SDK retries without another same-model retry", async () => {
    let advances = 0;
    const controller = createTransientModelRetryController({
      retry: { enabled: true, maxRetries: 3, baseDelayMs: 0, maxDelayMs: 0 },
      logger: createTestLogger(),
      requestId: "request-1",
      sessionId: "session-1",
      modelSpec: "primary/one",
      advanceModel: async () => {
        advances += 1;
        return { ok: true, modelSpec: "fallback/two" };
      },
    });

    await expect(
      controller.handler(
        {
          name: "AI_RetryError",
          reason: "maxRetriesExceeded",
          lastError: { statusCode: 503, message: "Service unavailable" },
        },
        SAFE_MODEL_CALL_CONTEXT,
      ),
    ).resolves.toBe("retry");
    expect(advances).toBe(1);
  });

  it("retries a failure outside the model call without advancing the model", async () => {
    let advances = 0;
    const controller = createTransientModelRetryController({
      retry: { enabled: true, maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0 },
      logger: createTestLogger(),
      requestId: "request-1",
      sessionId: "session-1",
      modelSpec: "primary/one",
      advanceModel: async () => {
        advances += 1;
        return { ok: true, modelSpec: "fallback/two" };
      },
    });
    const context = { ...SAFE_MODEL_CALL_CONTEXT, phase: "transform-messages" as const };

    await expect(controller.handler({ statusCode: 503 }, context)).resolves.toBe("retry");
    await expect(controller.handler({ statusCode: 503 }, context)).resolves.toBe("retry");
    await expect(controller.handler({ statusCode: 503 }, context)).resolves.toBe("fail");
    expect(advances).toBe(0);
  });

  it("never advances non-model-call, unsafe, aborted, overflow, or fatal failures", async () => {
    let advances = 0;
    const controller = createTransientModelRetryController({
      retry: { enabled: false, maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 },
      logger: createTestLogger(),
      requestId: "request-1",
      sessionId: "session-1",
      modelSpec: "primary/one",
      advanceModel: async () => {
        advances += 1;
        return { ok: true, modelSpec: "fallback/two" };
      },
    });
    const abortController = new AbortController();
    abortController.abort();

    await expect(
      controller.handler({ statusCode: 503 }, { ...SAFE_MODEL_CALL_CONTEXT, phase: "before-step" }),
    ).resolves.toBe("fail");
    await expect(
      controller.handler(
        { statusCode: 503 },
        { retrySafety: { canRetry: false, reason: "provider-executed-tool" }, phase: "model-call" },
      ),
    ).resolves.toBe("fail");
    await expect(
      controller.handler(
        { statusCode: 503 },
        { ...SAFE_MODEL_CALL_CONTEXT, abortSignal: abortController.signal },
      ),
    ).resolves.toBe("fail");
    await expect(
      controller.handler("maximum context length is 128000 tokens", SAFE_MODEL_CALL_CONTEXT),
    ).resolves.toBe("fail");
    await expect(
      controller.handler({ statusCode: 400, message: "Invalid request" }, SAFE_MODEL_CALL_CONTEXT),
    ).resolves.toBe("fail");

    expect(advances).toBe(0);
  });
});
