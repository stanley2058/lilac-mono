import type { Logger } from "@stanley2058/simple-module-logger";
import { Result } from "better-result";

import { captureError } from "@stanley2058/lilac-utils/error-capture";
import {
  captureRuntimeError,
  formatRuntimeErrorForLog,
  projectCapturedRuntimeError,
  safeRuntimeErrorText,
} from "@stanley2058/lilac-utils/runtime-error-format";

import { isClosedPartError } from "./closed-part-error";

export type ProcessSignal = "SIGINT" | "SIGTERM";

type ProcessExitFn = (code: number) => never;

export type ProcessHandlerParams = {
  logger: Logger;
  stop: (fatalError?: Error, hardDeadlineAtMs?: number) => Promise<void>;
  recordUnhandledRejection?: (reason: Error, promise: Promise<unknown>) => void;
  getExitCode?: () => number | undefined;
  setExitCode?: (code: number) => void;
  exit?: ProcessExitFn;
  exitTimeoutMs?: number;
};

export type ProcessHandlers = {
  handleSignal(signal: ProcessSignal): Promise<void>;
  reportFatalError(error: Error): void;
  /** Takes the checks for which the watchdog gives up on this process. */
  reportUnhealthy(failedChecks: readonly unknown[]): void;
  handleUncaughtException(error: Error): void;
  handleUnhandledRejection(reason: Error, promise: Promise<unknown>): void;
};

export const DEFAULT_EXIT_TIMEOUT_MS = 5_000;

export function createProcessHandlers(params: ProcessHandlerParams): ProcessHandlers {
  const exit = params.exit ?? ((code: number) => process.exit(code));
  const getExitCode = params.getExitCode ?? (() => process.exitCode);
  const setExitCode =
    params.setExitCode ??
    ((code: number) => {
      process.exitCode = code;
    });
  const exitTimeoutMs = params.exitTimeoutMs ?? DEFAULT_EXIT_TIMEOUT_MS;

  let shuttingDown = false;
  let fatalShutdownStarted = false;
  let forceExitTimer: ReturnType<typeof setTimeout> | null = null;
  let shutdownDeadlineAtMs: number | null = null;

  function logFailure(message: string, error: Error, context: { trigger?: string } = {}): void {
    params.logger.error(message, { ...context, ...formatRuntimeErrorForLog(error, message) });
  }

  function logWorkEndedByStop(error: Error): void {
    params.logger.warn("Work ended during shutdown, because what it uses is closed", {
      ...formatRuntimeErrorForLog(error, "Opaque closed part error"),
    });
  }

  function clearForceExitTimer() {
    if (!forceExitTimer) return;
    clearTimeout(forceExitTimer);
    forceExitTimer = null;
  }

  function scheduleForceExit(trigger: string): number {
    shutdownDeadlineAtMs ??= Date.now() + exitTimeoutMs;
    if (forceExitTimer) return shutdownDeadlineAtMs;
    forceExitTimer = setTimeout(
      () => {
        params.logger.error("Process force exit after shutdown deadline", {
          trigger,
          timeoutMs: exitTimeoutMs,
        });
        exit(1);
      },
      Math.max(0, shutdownDeadlineAtMs - Date.now()),
    );
    forceExitTimer.unref?.();
    return shutdownDeadlineAtMs;
  }

  async function handleSignal(signal: ProcessSignal, fatalError?: Error): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;

    params.logger.info(`Received ${signal}, shutting down...`);
    const hardDeadlineAtMs = scheduleForceExit(fatalError ? "fatalError" : signal);
    const stopped = (
      await Result.tryPromise({
        try: () => params.stop(fatalError, hardDeadlineAtMs),
        catch: captureRuntimeError,
      })
    ).mapError((captured) => projectCapturedRuntimeError(captured, "Opaque shutdown failure"));
    stopped.match({
      ok: () => undefined,
      err: (error) => {
        logFailure("Shutdown failed", error);
        setExitCode(1);
      },
    });
    clearForceExitTimer();
    const currentExitCode = getExitCode();
    const exitCode = typeof currentExitCode === "number" ? currentExitCode : 0;
    exit(exitCode);
  }

  async function handleFatal(trigger: string, error: Error): Promise<void> {
    const failure = formatRuntimeErrorForLog(error, "Opaque fatal process error");
    setExitCode(1);
    if (fatalShutdownStarted || shuttingDown) {
      params.logger.error("Fatal process error during shutdown; exiting immediately", {
        trigger,
        ...failure,
      });
      clearForceExitTimer();
      exit(1);
    }

    fatalShutdownStarted = true;
    params.logger.error("Fatal process error", {
      trigger,
      ...failure,
    });
    scheduleForceExit(trigger);

    const stopped = (
      await Result.tryPromise({
        try: () => handleSignal("SIGTERM", error),
        catch: captureRuntimeError,
      })
    ).mapError((captured) =>
      projectCapturedRuntimeError(captured, "Opaque fatal shutdown failure"),
    );
    if (stopped.isErr()) {
      logFailure("Fatal shutdown handler failed", stopped.error, { trigger });
      clearForceExitTimer();
      exit(1);
    }
  }

  async function superviseFatal(trigger: string, error: Error): Promise<void> {
    const handled = (
      await Result.tryPromise({
        try: () => handleFatal(trigger, error),
        catch: (cause) => captureError(cause, "Opaque fatal shutdown rejection"),
      })
    ).mapError(
      ({ cause }) => new Error(safeRuntimeErrorText(cause, "Opaque fatal shutdown rejection")),
    );
    handled.match({
      ok: () => undefined,
      err: (error) => {
        params.logger.error("Fatal shutdown promise rejected", {
          trigger,
          error: error.message,
        });
        clearForceExitTimer();
        exit(1);
      },
    });
  }

  return {
    async handleSignal(signal: ProcessSignal) {
      await handleSignal(signal);
    },
    reportFatalError(error: Error) {
      // A stop closes one part after another, and the next start repeats the work that still needed one of them.
      if (shuttingDown && !fatalShutdownStarted && isClosedPartError(error)) {
        logWorkEndedByStop(error);
        return;
      }
      void handleFatal("fatalReporter", error);
    },
    reportUnhealthy(failedChecks) {
      // A stop has a deadline of its own. To exit before it would only leave out the steps that are left.
      if (shuttingDown) {
        params.logger.warn("Runtime unhealthy during shutdown; the shutdown goes on", {
          checks: failedChecks,
        });
        return;
      }
      params.logger.error("Runtime unhealthy; exiting", { checks: failedChecks });
      void superviseFatal("watchdog", new Error("runtime watchdog detected unhealthy state"));
    },
    handleUncaughtException(error: Error) {
      void superviseFatal("uncaughtException", error);
    },
    handleUnhandledRejection(reason: Error, promise: Promise<unknown>) {
      params.logger.error("Unhandled promise rejection", {
        error: safeRuntimeErrorText(reason, "Opaque unhandled rejection"),
      });
      params.recordUnhandledRejection?.(reason, promise);
    },
  };
}
