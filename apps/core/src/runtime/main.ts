import { createLogger, modelCatalogCache } from "@stanley2058/lilac-utils";
import { Panic, Result } from "better-result";

import { createCoreRuntime, type CoreRuntime } from "./create-core-runtime";
import {
  captureRuntimeError,
  formatRuntimeErrorForLog,
  projectCapturedRuntimeError,
  projectRuntimeError,
} from "@stanley2058/lilac-utils/runtime-error-format";
import { createProcessHandlers } from "./process-handlers";

const logger = createLogger({
  module: "core-main",
});

/** Tells a start that is under way that Core has to stop. The handlers then end the process. */
const stopping = new AbortController();
let runtime: CoreRuntime | null = null;
const handlers = createProcessHandlers({
  logger,
  stop: async (fatalError, hardDeadlineAtMs) => {
    stopping.abort();
    await Promise.allSettled([creation]);
    await runtime?.stop(fatalError && Panic.is(fatalError) ? fatalError : null, hardDeadlineAtMs);
  },
  recordUnhandledRejection: (reason) => {
    runtime?.recordUnhandledRejection(reason);
  },
});

modelCatalogCache.supervise((error) => handlers.reportFatalError(error));

function projectProcessFailure(reason: unknown, fallback: string): Error {
  return projectRuntimeError(reason, fallback);
}

function handleUnhandledRejection(reason: unknown, promise: Promise<unknown>): void {
  handlers.handleUnhandledRejection(
    projectProcessFailure(reason, "Opaque unhandled rejection"),
    promise,
  );
}

function logStartFailure(error: Error): void {
  const failure = formatRuntimeErrorForLog(error, "Opaque core startup failure");
  if (stopping.signal.aborted) {
    logger.info("Core stops before it has started", { ...failure });
    return;
  }
  logger.error("Failed to start core runtime", { ...failure });
}

process.on("unhandledRejection", handleUnhandledRejection);

process.on("uncaughtException", (error) => {
  handlers.handleUncaughtException(projectProcessFailure(error, "Opaque uncaught exception"));
});

async function handleProcessSignal(signal: "SIGINT" | "SIGTERM"): Promise<void> {
  const handled = await Result.tryPromise({
    try: () => handlers.handleSignal(signal),
    catch: () => "Opaque shutdown handler failure",
  });
  handled.match({
    ok: () => undefined,
    err: () => logger.error(`Shutdown handler failed for ${signal}`),
  });
}

process.on("SIGINT", () => {
  void handleProcessSignal("SIGINT");
});

process.on("SIGTERM", () => {
  void handleProcessSignal("SIGTERM");
});

async function createRuntime(): Promise<Error | null> {
  const created = await createCoreRuntime({
    stopSignal: stopping.signal,
    reportFatalError: (error) => handlers.reportFatalError(error),
    onUnhealthy: async (snapshot) => {
      logger.error("Core runtime unhealthy; exiting", {
        checks: snapshot.checks.filter((check) => !check.ok),
      });
      handlers.handleUncaughtException(new Error("runtime watchdog detected unhealthy state"));
    },
  });
  if (created.kind === "panic") return created.panic;
  const createdRuntime = created.result;
  if (createdRuntime.isErr()) return createdRuntime.error;
  runtime = createdRuntime.value;
  return null;
}

async function startRuntime(): Promise<Error | null> {
  const creationFailure = await creation;
  if (creationFailure || !runtime || stopping.signal.aborted) return creationFailure;
  const startup = await runtime.start();
  if (startup.kind !== "result") return startup.panic;
  return startup.result.match<Error | null>({ ok: () => null, err: (error) => error });
}

const creation = createRuntime();
const started = await Result.tryPromise({ try: startRuntime, catch: captureRuntimeError });
const startFailure = started.match<Error | null>({
  ok: (failure) => failure,
  err: (captured) => projectCapturedRuntimeError(captured, "Opaque core startup failure"),
});
if (startFailure) logStartFailure(startFailure);
if (startFailure && !stopping.signal.aborted) process.exit(1);
