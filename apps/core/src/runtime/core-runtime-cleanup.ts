import { isPanic } from "@stanley2058/lilac-utils";
import { Panic, Result, type Result as ResultType } from "better-result";
import {
  projectRuntimeError,
  safeRuntimeErrorText,
} from "@stanley2058/lilac-utils/runtime-error-format";

export type CoreRuntimeCleanupFailure = {
  readonly label: string;
  readonly error: string;
  readonly panic: boolean;
};

export type CoreRuntimeCleanupSupervisor = {
  readonly failures: readonly CoreRuntimeCleanupFailure[];
  readonly panics: readonly Panic[];
  record(label: string, cause: Error): void;
  /** Until this is set again, a step that has not ended by then is recorded, and the next one begins. */
  allowUntil(deadlineAtMs: number): void;
  run(label: string, cleanup: (() => Promise<void>) | undefined): Promise<void>;
  runOutcome<E extends Error>(
    label: string,
    cleanup:
      | (() => Promise<
          | { readonly kind: "result"; readonly result: ResultType<void, E> }
          | { readonly kind: "panic"; readonly panic: Panic }
        >)
      | undefined,
  ): Promise<void>;
  finish(): void;
};

export function createCoreRuntimeCleanupSupervisor(
  priorPanic: Panic | null,
): CoreRuntimeCleanupSupervisor {
  const failures: CoreRuntimeCleanupFailure[] = [];
  const panics: Panic[] = [];
  let deadlineAtMs = Number.POSITIVE_INFINITY;

  function record(label: string, cause: Error, fallback = "Opaque cleanup failure"): void {
    const panic = isPanic(cause);
    if (panic) panics.push(cause);
    failures.push({
      label,
      error: safeRuntimeErrorText(cause, fallback),
      panic,
    });
  }

  /** Gives nothing for a step that took too long. */
  async function endInTime<T>(
    label: string,
    step: Promise<T>,
  ): Promise<PromiseSettledResult<T> | undefined> {
    const ended = Promise.allSettled([step]).then(([settled]) => settled);
    if (deadlineAtMs === Number.POSITIVE_INFINITY) return ended;
    const late = Promise.withResolvers<undefined>();
    const timer = setTimeout(late.resolve, Math.max(0, deadlineAtMs - Date.now()), undefined);
    const settled = await Promise.race([ended, late.promise]).finally(() => clearTimeout(timer));
    if (settled) return settled;
    record(label, new Error("Cleanup did not end in time"));
    void ended.then((outcome) => {
      if (outcome.status === "rejected") recordRejection(label, outcome);
    });
    return undefined;
  }

  async function run(label: string, cleanup: (() => Promise<void>) | undefined): Promise<void> {
    if (!cleanup) return;
    const settled = await endInTime(label, Promise.resolve().then(cleanup));
    if (settled?.status === "rejected") recordRejection(label, settled);
  }

  function recordRejection(label: string, { reason }: PromiseRejectedResult): void {
    const projected = Result.try({
      try: () => projectRuntimeError(reason, "Opaque cleanup failure"),
      catch: () => new Error("Opaque cleanup failure"),
    });
    record(label, projected.match({ ok: (cause) => cause, err: (cause) => cause }));
  }

  async function runOutcome<E extends Error>(
    label: string,
    cleanup:
      | (() => Promise<
          | { readonly kind: "result"; readonly result: ResultType<void, E> }
          | { readonly kind: "panic"; readonly panic: Panic }
        >)
      | undefined,
  ): Promise<void> {
    if (!cleanup) return;
    const settled = await endInTime(label, cleanup());
    if (!settled) return;
    if (settled.status === "rejected") return recordRejection(label, settled);
    const outcome = settled.value;
    if (outcome.kind === "panic") {
      record(label, outcome.panic, "Opaque cleanup panic");
      return;
    }
    const result = outcome.result;
    if (result.isErr()) {
      record(label, result.error);
    }
  }

  function finish(): void {
    const cleanupPanic = panics[0];
    if (!priorPanic && cleanupPanic) throw cleanupPanic;
  }

  function allowUntil(nextDeadlineAtMs: number): void {
    deadlineAtMs = nextDeadlineAtMs;
  }

  return { failures, panics, record, allowUntil, run, runOutcome, finish };
}
