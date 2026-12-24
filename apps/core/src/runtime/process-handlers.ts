import type { Logger } from "@stanley2058/simple-module-logger";
import { Result, TaggedError } from "better-result";
import { formatTaggedErrorForLog } from "@stanley2058/lilac-utils";

import { captureError } from "@stanley2058/lilac-utils/error-capture";
import {
  captureRuntimeError,
  formatRuntimeErrorForLog,
  projectCapturedRuntimeError,
  safeRuntimeErrorText,
} from "@stanley2058/lilac-utils/runtime-error-format";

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
  handleUncaughtException(error: Error): void;
  handleUnhandledRejection(reason: Error, promise: Promise<unknown>): void;
};

const DEFAULT_EXIT_TIMEOUT_MS = 5_000;

class ProcessShutdownFailed extends TaggedError("ProcessShutdownFailed")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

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
        const failure = new ProcessShutdownFailed({
          cause: error,
          message: "Process shutdown failed",
        });
        params.logger.error("Shutdown failed", {
          ...formatTaggedErrorForLog(failure),
        });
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
    const stopFailure = stopped.match({
      ok: () => null,
      err: (failure) => failure,
    });
    if (stopFailure) {
      const failure = new ProcessShutdownFailed({
        cause: stopFailure,
        message: "Fatal shutdown handler failed",
      });
      params.logger.error("Fatal shutdown handler failed", {
        trigger,
        ...formatTaggedErrorForLog(failure),
      });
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
      void handleFatal("fatalReporter", error);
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
