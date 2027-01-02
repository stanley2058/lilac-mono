import {
  DurableWorkflowSqliteDriverFailure,
  type DurableWorkflowStore,
} from "@stanley2058/lilac-workflow/durable-workflow-store";
import { Result, type Result as ResultType } from "better-result";
import type { JobService } from "@stanley2058/lilac-execution/jobs/job-service";
import type { DisruptionStore } from "./downtime";

/** The envelope may be unreadable. Its request ID still identifies the child operation. */
export function recordFailedChildInput(
  store: DurableWorkflowStore,
  answers: DisruptionStore,
  requestId: string,
  deliveryId: string,
  reason: "intake" | "expired",
): ResultType<void, Error> {
  if (!answers.recordDisruption) return Result.ok(undefined);
  const child = store
    .getOperationByRequestId(requestId)
    .andThen((operation) => (operation ? store.getRun(operation.runId) : Result.ok(null)));
  if (child.isErr())
    return DurableWorkflowSqliteDriverFailure.is(child.error)
      ? Result.err(child.error)
      : Result.ok(undefined);
  const run = child.value;
  if (!run || run.completionTarget.kind !== "live_parent") return Result.ok(undefined);
  const target = run.completionTarget;
  const cause =
    reason === "expired"
      ? "The target expired before Core could deliver"
      : "Core could not deliver";
  return answers.recordDisruption(
    target.parentSessionId,
    `child:${deliveryId}`,
    `${cause} input ${deliveryId} to subagent ${target.sessionName} (${run.runId}) at ${new Date().toISOString()}. Its last recorded state was ${run.state}. This input has no confirmed result. Check the child's history before repeating the instruction.`,
  );
}

type InterruptedWork = {
  readonly requestId: string;
  readonly sessionId: string;
  readonly answers?: DisruptionStore;
  readonly store?: DurableWorkflowStore;
  readonly jobs?: Pick<JobService, "activeAwaitJobs">;
  readonly read: readonly string[];
};

/** Save pending results before cancellation suppresses their normal delivery. */
export function recordInterruptedWork(input: InterruptedWork): ResultType<void, Error> {
  const { requestId, sessionId, answers, jobs } = input;
  if (!answers?.recordDisruption) return Result.ok(undefined);
  const at = new Date().toISOString();
  const children = recordInterruptedChildren(input, at);
  if (children.isErr()) return children;
  if (!jobs) return Result.ok(undefined);
  const active = jobs.activeAwaitJobs(requestId);
  if (active.isErr()) return Result.err(active.error);
  for (const job of active.value) {
    const saved = answers.recordDisruption(
      sessionId,
      `job:${job.jobId}`,
      `When your request expired at ${at}, job ${job.jobId} was ${job.status}. Its outcome is unknown. Check captured output and verify effects before running it again.`,
    );
    if (saved.isErr()) return saved;
  }
  return Result.ok(undefined);
}

function recordInterruptedChildren(
  { store, answers, requestId, sessionId, read }: InterruptedWork,
  at: string,
): ResultType<void, Error> {
  if (!store || !answers?.recordDisruption) return Result.ok(undefined);
  const active = store.listActiveLiveParentRuns(requestId);
  if (active.isErr()) return Result.err(active.error);
  const pending = store.listPendingLiveParentCompletions(requestId, 1_000, true);
  if (pending.isErr()) return Result.err(pending.error);
  for (const run of [...active.value, ...pending.value]) {
    const target = run.completionTarget;
    if (target.kind !== "live_parent" || read.includes(run.runId)) continue;
    const result =
      run.state === "succeeded"
        ? "A result was recorded. Read it before continuing."
        : "No successful result was recorded. Check its history before repeating any work.";
    const saved = answers.recordDisruption(
      sessionId,
      `child:${run.runId}`,
      `When your request expired at ${at}, subagent ${target.sessionName} (${run.runId}) was ${run.state}. ${result}`,
    );
    if (saved.isErr()) return saved;
  }
  return Result.ok(undefined);
}
