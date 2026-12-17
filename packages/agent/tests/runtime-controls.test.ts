import { describe, expect, it, jest } from "bun:test";

import { createLogger } from "@stanley2058/lilac-utils/logging";

import {
  computeTransientRetryDelayMs,
  createAgentRunIdleWatchdog,
  createIdleTimer,
  createRetryBackoffBudget,
  createTransientModelRetryController,
  isRetryableTransientModelError,
} from "../index";

describe("agent run idle watchdog", () => {
  it("rejects an active wait after the idle interval", async () => {
    const timedOut: Error[] = [];
    const watchdog = createAgentRunIdleWatchdog({
      idleTimeoutMs: 20,
      onTimeout: (error) => timedOut.push(error),
    });

    jest.useFakeTimers({ now: 0 });
    try {
      watchdog.start();
      const waited = watchdog.waitFor(new Promise<void>(() => {}));
      jest.advanceTimersByTime(20);

      await expect(waited).rejects.toThrow("agent idle timed out after 20ms");
      expect(timedOut).toHaveLength(1);
    } finally {
      watchdog.stop();
      jest.useRealTimers();
    }
  });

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
    expect(
      computeTransientRetryDelayMs({ attempt: 1, baseDelayMs: 2_000, maxDelayMs: 30_000 }),
    ).toBe(2_000);
    expect(
      computeTransientRetryDelayMs({ attempt: 5, baseDelayMs: 2_000, maxDelayMs: 30_000 }),
    ).toBe(30_000);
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

  it("does not retry an unsafe transcript boundary", async () => {
    const controller = createTransientModelRetryController({
      retry: { enabled: true, maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0 },
      logger: createLogger({ module: "agent-runtime-controls-test" }),
      requestId: "request-1",
      sessionId: "session-1",
      modelSpec: "codex/test",
    });

    await expect(
      controller.handler(new Error("WebSocket closed before a terminal response event"), {
        retrySafety: { canRetry: false, reason: "provider-executed-tool" },
      }),
    ).resolves.toBe("fail");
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
