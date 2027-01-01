import { Panic, Result, TaggedError } from "better-result";
import { describe, expect, it, spyOn } from "bun:test";
import { createLogger } from "@stanley2058/lilac-utils";

import { BlobStoreClosed } from "@stanley2058/lilac-blob-storage";
import { EventPublishTransportFailed } from "@stanley2058/lilac-event-bus";
import {
  SurfaceInvalidInput,
  SurfaceUnavailable,
} from "@stanley2058/lilac-surface-contracts/adapter";

import { createProcessHandlers } from "../../src/runtime/process-handlers";
import { adaptSurfaceOperationToRelay } from "../../src/surface/bridge/subscribe-from-bus";
import { safeRuntimeErrorText } from "@stanley2058/lilac-utils/runtime-error-format";

function createLoggerStub() {
  return createLogger({
    module: "process-handlers-test",
  });
}

function createExitCodeHooks() {
  let exitCode: number | undefined;
  return {
    getExitCode: () => exitCode,
    setExitCode: (code: number) => {
      exitCode = code;
    },
  };
}

class DiskFull extends TaggedError("DiskFull")<{ readonly message: string }> {}

describe("createProcessHandlers", () => {
  it("passes one absolute hard deadline to runtime shutdown", async () => {
    const exitCodeHooks = createExitCodeHooks();
    const deadlines: number[] = [];
    const before = Date.now();
    const handlers = createProcessHandlers({
      logger: createLoggerStub(),
      stop: async (_fatalError, hardDeadlineAtMs) => {
        if (hardDeadlineAtMs !== undefined) deadlines.push(hardDeadlineAtMs);
      },
      getExitCode: exitCodeHooks.getExitCode,
      setExitCode: exitCodeHooks.setExitCode,
      exitTimeoutMs: 2_000,
      exit: (() => undefined as never) as (code: number) => never,
    });

    await handlers.handleSignal("SIGTERM");

    expect(deadlines).toHaveLength(1);
    expect(deadlines[0]).toBeGreaterThanOrEqual(before + 2_000);
    expect(deadlines[0]).toBeLessThanOrEqual(Date.now() + 2_000);
  });

  it("redacts standalone provider and AWS credential formats", () => {
    const credentials = [
      "ghp_abcdefghijklmnopqrstuvwxyz123456",
      "github_pat_abcdefghijklmnopqrstuvwxyz123456",
      "sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "xoxb-1234567890-abcdefghijklmnopqrstuvwxyz",
      "AKIAIOSFODNN7EXAMPLE",
      "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      `FwoG${"A".repeat(96)}`,
    ] as const;

    for (const credential of credentials) {
      const redacted = safeRuntimeErrorText(new Error(credential), "fallback");
      expect(redacted).toBe("<redacted>");
      expect(redacted).not.toContain(credential);
    }
  });

  it("logs unhandled rejections without exiting", () => {
    const seen: unknown[] = [];
    const exitCalls: number[] = [];
    const exitCodeHooks = createExitCodeHooks();
    const handlers = createProcessHandlers({
      logger: createLoggerStub(),
      stop: async () => {},
      recordUnhandledRejection: (reason) => {
        seen.push(reason);
      },
      getExitCode: exitCodeHooks.getExitCode,
      setExitCode: exitCodeHooks.setExitCode,
      exit: ((code: number) => {
        exitCalls.push(code);
        return undefined as never;
      }) as (code: number) => never,
    });

    handlers.handleUnhandledRejection(new Error("boom"), Promise.resolve(undefined));

    expect(seen).toHaveLength(1);
    expect(exitCalls).toEqual([]);
  });

  it("treats uncaught exceptions as fatal and exits after stop", async () => {
    const exitCalls: number[] = [];
    const exited = Promise.withResolvers<void>();
    let stopCalls = 0;
    const exitCodeHooks = createExitCodeHooks();
    const handlers = createProcessHandlers({
      logger: createLoggerStub(),
      stop: async () => {
        stopCalls += 1;
      },
      getExitCode: exitCodeHooks.getExitCode,
      setExitCode: exitCodeHooks.setExitCode,
      exit: ((code: number) => {
        exitCalls.push(code);
        exited.resolve();
        return undefined as never;
      }) as (code: number) => never,
    });

    handlers.handleUncaughtException(new Error("fatal"));
    await exited.promise;

    expect(stopCalls).toBe(1);
    expect(exitCalls).toEqual([1]);
  });

  it.each([
    [
      new Panic({
        message: "generator body threw",
        cause: new Error("write failed with token=abc123", {
          cause: new DiskFull({ message: "database or disk is full" }),
        }),
      }),
      "generator body threw",
      [
        { tag: "Error", message: "write failed with token=<redacted>" },
        { tag: "DiskFull", message: "database or disk is full" },
      ],
    ],
    [
      [6, 5, 4, 3, 2, 1].reduce<Error | undefined>(
        (cause, depth) => new Error(`depth ${depth}`, { cause }),
        undefined,
      )!,
      "depth 1",
      [2, 3, 4, 5, 6].map((depth) => ({ tag: "Error", message: `depth ${depth}` })),
    ],
    [
      [7, 6, 5, 4, 3, 2, 1].reduce<Error | undefined>(
        (cause, depth) => new Error(`depth ${depth}`, { cause }),
        undefined,
      )!,
      "depth 1",
      [2, 3, 4, 5, 6].map((depth) => ({ tag: "Error", message: `depth ${depth}` })),
    ],
  ])("logs at most five causes of a fatal error, %#", async (error, message, causes) => {
    const exited = Promise.withResolvers<void>();
    const logger = createLoggerStub();
    const logged = spyOn(logger, "error").mockImplementation(() => {});
    const handlers = createProcessHandlers({
      logger,
      stop: async () => {},
      ...createExitCodeHooks(),
      exit: (() => {
        exited.resolve();
        return undefined as never;
      }) as (code: number) => never,
    });

    handlers.reportFatalError(error);
    await exited.promise;

    expect(logged).toHaveBeenCalledWith("Fatal process error", {
      trigger: "fatalReporter",
      error: message,
      causes,
    });
  });

  it("exits immediately on a second fatal error during shutdown", async () => {
    const exitCalls: number[] = [];
    let resolveStop!: () => void;
    const exitCodeHooks = createExitCodeHooks();
    const stopPromise = new Promise<void>((resolve) => {
      resolveStop = () => resolve();
    });
    const stopEntered = Promise.withResolvers<void>();
    const handlers = createProcessHandlers({
      logger: createLoggerStub(),
      stop: async () => {
        stopEntered.resolve();
        await stopPromise;
      },
      getExitCode: exitCodeHooks.getExitCode,
      setExitCode: exitCodeHooks.setExitCode,
      exit: ((code: number) => {
        exitCalls.push(code);
        return undefined as never;
      }) as (code: number) => never,
    });

    const shutdown = handlers.handleSignal("SIGTERM");
    await stopEntered.promise;
    handlers.handleUncaughtException(new Error("fatal during shutdown"));

    expect(exitCalls).toEqual([1]);

    resolveStop();
    await shutdown;
  });

  it.each([
    ["ends an unhealthy process", false, 1],
    ["lets a shutdown go on when the process is unhealthy", true, 0],
  ])("%s", async (_, isStopping, code) => {
    const logger = createLoggerStub();
    using warned = spyOn(logger, "warn").mockImplementation(() => undefined);
    const exited = Promise.withResolvers<number>();
    const stopped = Promise.withResolvers<void>();
    const handlers = createProcessHandlers({
      logger,
      stop: () => stopped.promise,
      ...createExitCodeHooks(),
      exit: ((exitCode: number) => exited.resolve(exitCode)) as (code: number) => never,
    });

    if (isStopping) void handlers.handleSignal("SIGTERM");
    handlers.reportUnhealthy([{ name: "redis.ping", ok: false }]);
    stopped.resolve();

    expect(await exited.promise).toBe(code);
    expect(warned).toHaveBeenCalledTimes(isStopping ? 1 : 0);
  });

  /** What the relay throws when the surface refuses to start an output. */
  function relayFailure(error: SurfaceUnavailable | SurfaceInvalidInput): Error {
    const thrown = Result.try({
      try: () => adaptSurfaceOperationToRelay("start-output", Result.err(error)),
      catch: (cause) => cause as Error,
    });
    return thrown.match({ ok: () => new Error("The relay threw nothing"), err: (cause) => cause });
  }

  const surface = { platform: "discord", operation: "start-output" } as const;
  const closedParts: [string, Error][] = [
    [
      "a surface",
      relayFailure(new SurfaceUnavailable({ ...surface, message: "Discord is not connected" })),
    ],
    [
      "a surface, and so the cleanup",
      new Panic({
        message: "Relay startup cleanup left atomicity unknown",
        cause: relayFailure(new SurfaceUnavailable({ ...surface, message: "not connected" })),
      }),
    ],
    [
      "Redis",
      new EventPublishTransportFailed({
        eventType: "evt.request.reply",
        message: "Failed to publish",
        cause: new Error("Connection is closed."),
      }),
    ],
    [
      "a database",
      new Panic({
        message: "generator body threw",
        cause: new RangeError("Cannot use a closed database"),
      }),
    ],
    ["the blob store", new BlobStoreClosed({ message: "Blob store is closed" })],
  ];
  const defects: [string, Error][] = [
    ["a defect", new Panic({ message: "generator body threw", cause: new TypeError("no id") })],
    [
      "an input that the surface does not take",
      relayFailure(
        new SurfaceInvalidInput({ ...surface, field: "sessionRef", message: "no channel" }),
      ),
    ],
  ];

  function startHandlers() {
    const exitCalls: number[] = [];
    const entered = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const handlers = createProcessHandlers({
      logger: createLoggerStub(),
      stop: async () => {
        entered.resolve();
        await stopped.promise;
      },
      ...createExitCodeHooks(),
      exit: ((code: number) => void exitCalls.push(code)) as (code: number) => never,
    });
    return { handlers, exitCalls, entered: entered.promise, finishStop: () => stopped.resolve() };
  }

  it.each(closedParts)(
    "goes on with a stop when work ends because of closing %s",
    async (_, error) => {
      const { handlers, exitCalls, entered, finishStop } = startHandlers();
      const shutdown = handlers.handleSignal("SIGTERM");
      await entered;
      handlers.reportFatalError(error);
      expect(exitCalls).toEqual([]);
      finishStop();
      await shutdown;
      expect(exitCalls).toEqual([0]);
    },
  );

  it.each(defects)("exits at once when %s shows during a stop", async (_, error) => {
    const { handlers, exitCalls, entered, finishStop } = startHandlers();
    const shutdown = handlers.handleSignal("SIGTERM");
    await entered;
    handlers.reportFatalError(error);
    expect(exitCalls).toEqual([1]);
    finishStop();
    await shutdown;
  });

  it.each(closedParts)(
    "stops when nobody asked for it and work fails because of %s",
    async (_, error) => {
      const { handlers, entered, finishStop } = startHandlers();
      handlers.reportFatalError(error);
      await entered;
      finishStop();
    },
  );

  it("logs why the shutdown failed", async () => {
    const logger = createLoggerStub();
    const logged = spyOn(logger, "error").mockImplementation(() => {});
    const handlers = createProcessHandlers({
      logger,
      stop: async () => {
        throw new Error("blobStore.close: EIO", { cause: new Error("disk detached") });
      },
      ...createExitCodeHooks(),
      exit: (() => undefined) as unknown as (code: number) => never,
    });

    await handlers.handleSignal("SIGTERM");

    expect(logged).toHaveBeenCalledWith("Shutdown failed", {
      error: "blobStore.close: EIO",
      causes: [{ tag: "Error", message: "disk detached" }],
    });
  });
});
