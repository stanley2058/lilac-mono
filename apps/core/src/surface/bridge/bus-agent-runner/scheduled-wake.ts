import { isHeartbeatSessionId } from "@stanley2058/lilac-surface-contracts/heartbeat-session";
import { SCHEDULE_LIMITS } from "@stanley2058/lilac-workflow/schedules/schedule-domain";
import { Result, type Result as ResultType } from "better-result";
import type { DisruptionStore } from "./downtime";
import { BusAgentRunnerOperationFailed } from "./errors";
import { isJobWakeRequestRaw, scheduledWakeFrom } from "./raw";
import type { Enqueued } from "./session-queue";

/** Once the agent has started, its checkpoint owns recovery. This bounds only the initial handoff. */
export function skipScheduledWake(
  entry: Enqueued,
  startedAt: number,
  now: number,
  store: DisruptionStore | undefined,
): ResultType<boolean, BusAgentRunnerOperationFailed> {
  if (entry.recovery) return Result.ok(false);
  const heartbeat = isHeartbeatSessionId(entry.sessionId);
  if (heartbeat && entry.runPolicy === "idle_only_global") {
    const at = entry.promptComposedTs;
    return Result.ok(at !== undefined && (at < startedAt || now - at > SCHEDULE_LIMITS.pollMs));
  }
  if (!heartbeat && !isJobWakeRequestRaw(entry.raw)) return Result.ok(false);
  const wake = scheduledWakeFrom(entry.raw);
  if (!wake) return Result.ok(false);
  const expired = wake.deadline !== undefined && now >= wake.deadline;
  if (!expired && now - wake.composedAt <= SCHEDULE_LIMITS.pollMs) return Result.ok(false);
  const late = Math.max(0, now - wake.dueAt);
  const skipped = wake.intervalMs && Math.floor(late / wake.intervalMs);
  const text = [
    `Schedule ${wake.scheduleId} was due at ${new Date(wake.dueAt).toISOString()}. Its prompt waited for delivery and is now ${Math.floor(late / 1000)} seconds late.`,
    ...(skipped ? [`Skipped ${skipped} later occurrence${skipped === 1 ? "" : "s"}.`] : []),
    expired
      ? "The reminder expired before it reached the agent. Do not perform it. Verify whether the work is still needed before rescheduling."
      : "Verify whether the work is still needed before proceeding.",
  ].join(" ");
  const key = `schedule:${wake.scheduleId}:${wake.dueAt}:${expired ? "expired" : "late"}`;
  const saved = store?.recordDisruption?.(entry.sessionId, key, text);
  if (saved?.isErr()) {
    return Result.err(
      new BusAgentRunnerOperationFailed({
        cause: saved.error,
        failureKind: "storage-unavailable",
        displayMessage: saved.error.message,
        message: "Could not record a delayed scheduled input",
      }),
    );
  }
  return Result.ok(expired);
}
