import { describe, expect, it, jest, spyOn } from "bun:test";

import { createLogger } from "@stanley2058/lilac-utils/logging";
import { isRecord } from "@stanley2058/lilac-utils/runtime-utils";

import {
  computeRetryBackoffDelayMs,
  createAgentRunIdleWatchdog,
  createIdleTimer,
  createRetryBackoffBudget,
  createTransientModelRetryController,
  isRetryableTransientModelError,
} from "../index";

describe("agent run idle watchdog", () => {
  it("pauses monitoring between separately raced operations", () => {
    let timeoutCount = 0;
    const watchdog = createAgentRunIdleWatchdog({
      idleTimeoutMs: 10,
      onTimeout: () => {
        timeoutCount += 1;
      },
    });

    jest.useFakeTimers({ now: 0 });
    try {
      watchdog.start();
      watchdog.pause();
      jest.advanceTimersByTime(20);

      expect(timeoutCount).toBe(0);
    } finally {
      watchdog.stop();
      jest.useRealTimers();
    }
  });

  it("can restart with a fresh timeout race after recovery", async () => {
    let timeoutCount = 0;
    const watchdog = createAgentRunIdleWatchdog({
      idleTimeoutMs: 15,
      onTimeout: () => {
        timeoutCount += 1;
      },
    });

    jest.useFakeTimers({ now: 0 });
    try {
      watchdog.start();
      const timedOut = watchdog.waitFor(new Promise<void>(() => {}));
      jest.advanceTimersByTime(15);
      await expect(timedOut).rejects.toThrow("agent idle timed out after 15ms");

      watchdog.restart();
      await expect(watchdog.waitFor(Promise.resolve("recovered"))).resolves.toBe("recovered");
      expect(timeoutCount).toBe(1);
    } finally {
      watchdog.stop();
      jest.useRealTimers();
    }
  });

  it("does not clamp large idle deadlines to an immediate timer", () => {
    let timeoutCount = 0;
    const timer = createIdleTimer(30 * 24 * 60 * 60 * 1000, () => {
      timeoutCount += 1;
    });

    jest.useFakeTimers({ now: 0 });
    try {
      timer.reset();
      jest.advanceTimersByTime(10);

      expect(timeoutCount).toBe(0);
    } finally {
      timer.stop();
      jest.useRealTimers();
    }
  });
});

describe("transient model retry", () => {
  it("classifies transient failures but excludes context overflow and exhausted retries", () => {
    expect(isRetryableTransientModelError({ statusCode: 503 })).toBe(true);
    expect(isRetryableTransientModelError({ code: "ECONNRESET" })).toBe(true);
    expect(isRetryableTransientModelError("maximum context length is 128000 tokens")).toBe(false);
    expect(
      isRetryableTransientModelError({
        name: "AI_RetryError",
        reason: "maxRetriesExceeded",
        lastError: { statusCode: 503 },
      }),
    ).toBe(false);
  });

  it("applies the model retry policy only to network and server refresh failures", async () => {
    const controller = createTransientModelRetryController({
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 },
      logger: createLogger({ module: "agent-runtime-controls-test" }),
      requestId: "request-1",
      sessionId: "session-1",
      modelSpec: "codex/test",
      advanceModel: async () => ({ ok: true, modelSpec: "backup" }),
    });
    const context = { phase: "model-call" as const, retrySafety: { canRetry: true } as const };
    const failure = { _tag: "CodexOAuthRequestFailed", operation: "refresh" };
    const network = Object.assign(new Error("socket"), { code: "ECONNREFUSED" });
    for (const status of [400, 401, 403, 429]) {
      expect(await controller.handler({ ...failure, status, cause: network }, context)).toBe(
        "fail",
      );
    }
    expect(await controller.handler({ ...failure, cause: new Error("local") }, context)).toBe(
      "fail",
    );
    expect(await controller.handler({ ...failure, status: 503 }, context)).toBe("retry");
    expect(await controller.handler({ ...failure, cause: network }, context)).toBe("retry");
    expect(isRetryableTransientModelError({ ...failure, status: 599 })).toBe(true);
  });

  it("computes capped exponential backoff", () => {
    expect(computeRetryBackoffDelayMs({ attempt: 1, baseDelayMs: 2_000, maxDelayMs: 30_000 })).toBe(
      2_000,
    );
    expect(computeRetryBackoffDelayMs({ attempt: 5, baseDelayMs: 2_000, maxDelayMs: 30_000 })).toBe(
      30_000,
    );
  });

  it("enforces the retry limit and can reset it", async () => {
    const controller = createTransientModelRetryController({
      retry: { enabled: true, maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0 },
      logger: createLogger({ module: "agent-runtime-controls-test" }),
      requestId: "request-1",
      sessionId: "session-1",
      modelSpec: "codex/test",
    });
    const error = { statusCode: 503, message: "Service unavailable" };
    const context = { retrySafety: { canRetry: true } as const };

    await expect(controller.handler(error, context)).resolves.toBe("retry");
    await expect(controller.handler(error, context)).resolves.toBe("retry");
    await expect(controller.handler(error, context)).resolves.toBe("fail");
    controller.reset();
    await expect(controller.handler(error, context)).resolves.toBe("retry");
  });

  describe("when the provider says when to ask again", () => {
    const refusal = (responseHeaders: Record<string, string>) => ({
      statusCode: 429,
      message: "Rate limit reached",
      responseHeaders,
    });

    function retryController(advanceModel?: () => Promise<{ ok: true; modelSpec: string }>) {
      const logger = createLogger({ module: "agent-runtime-controls-test" });
      const waiting = new AbortController();
      const delays: unknown[] = [];
      spyOn(logger, "warn").mockImplementation((_message, details) => {
        if (!isRecord(details) || details.delayMs === undefined) return;
        delays.push(details.delayMs);
        waiting.abort();
      });
      const controller = createTransientModelRetryController({
        retry: { enabled: true, maxRetries: 3, baseDelayMs: 2_000, maxDelayMs: 30_000 },
        logger,
        requestId: "request-1",
        sessionId: "session-1",
        modelSpec: "codex/test",
        ...(advanceModel ? { advanceModel } : {}),
      });
      const handle = (error: unknown) =>
        controller.handler(error, {
          phase: "model-call",
          retrySafety: { canRetry: true },
          abortSignal: waiting.signal,
        });
      return { handle, delays };
    }

    it.each([
      [{ "retry-after-ms": "11500", "retry-after": "20" }, 11_500],
      [{ "Retry-After": "11" }, 11_000],
      [{ "retry-after": "1" }, 2_000],
      [{ "retry-after": "soon" }, 2_000],
    ])("waits as %j says, and not less than its own delay", async (headers, delay) => {
      const { handle, delays } = retryController();
      await handle({ cause: refusal(headers) });
      expect(delays).toEqual([delay]);
    });

    it("reads a date", async () => {
      const { handle, delays } = retryController();
      await handle(refusal({ "retry-after": new Date(Date.now() + 20_000).toUTCString() }));
      expect(delays).toHaveLength(1);
      expect(Number(delays[0])).toBeGreaterThan(15_000);
    });

    it("turns to the other model, or fails, when that is longer than the longest delay", async () => {
      const error = refusal({ "retry-after": "31" });
      const alone = retryController();
      expect(await alone.handle(error)).toBe("fail");
      const withSpare = retryController(async () => ({ ok: true, modelSpec: "backup" }));
      expect(await withSpare.handle(error)).toBe("retry");
      expect([...alone.delays, ...withSpare.delays]).toEqual([]);
    });
  });
});

describe("retry backoff budget", () => {
  it("persists its attempt count until exhausted", async () => {
    const budget = createRetryBackoffBudget({
      enabled: true,
      maxRetries: 2,
      baseDelayMs: 0,
      maxDelayMs: 0,
    });

    await expect(budget.next()).resolves.toMatchObject({
      status: "ok",
      value: { attempt: 1, delayMs: 0 },
    });
    expect(budget.attempts).toBe(1);
    await expect(budget.next()).resolves.toMatchObject({
      status: "ok",
      value: { attempt: 2, delayMs: 0 },
    });
    await expect(budget.next()).resolves.toMatchObject({ status: "ok", value: null });
    expect(budget.attempts).toBe(2);
  });

  it("refuses attempts when retry is disabled", async () => {
    const budget = createRetryBackoffBudget({
      enabled: false,
      maxRetries: 3,
      baseDelayMs: 0,
      maxDelayMs: 0,
    });

    await expect(budget.next()).resolves.toMatchObject({ status: "ok", value: null });
    expect(budget.attempts).toBe(0);
  });

  it("does not consume an attempt when backoff is aborted", async () => {
    const budget = createRetryBackoffBudget({
      enabled: true,
      maxRetries: 1,
      baseDelayMs: 0,
      maxDelayMs: 0,
    });
    const controller = new AbortController();
    controller.abort();

    await expect(budget.next(controller.signal)).resolves.toMatchObject({
      status: "error",
      error: { _tag: "RetryBackoffAborted" },
    });
    expect(budget.attempts).toBe(0);
    await expect(budget.next()).resolves.toMatchObject({
      status: "ok",
      value: { attempt: 1, delayMs: 0 },
    });
  });
});
