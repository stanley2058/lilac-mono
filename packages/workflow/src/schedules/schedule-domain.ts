import { z } from "zod";
import { HEARTBEAT_SESSION_ID } from "@stanley2058/lilac-surface-contracts/heartbeat-session";
import { captureRuntimeError } from "@stanley2058/lilac-utils/runtime-error-format";
import { Result, TaggedError, type Result as ResultType } from "better-result";

import { computeNextCronAtMsResult } from "../cron";

export const SCHEDULE_LIMITS = {
  pollMs: 5_000,
  titleLength: 120,
  noteLength: 16_000,
  checkLength: 8_000,
  /** One year. */
  intervalMinutes: 366 * 24 * 60,
  perSession: 20,
  /** The heartbeat holds what all conversations gave it. */
  heartbeat: 60,
  keptNoteRevisions: 20,
  checkTimeoutMs: 60_000,
  checkOutputBytes: 16 * 1024,
  checkDetailLength: 1_000,
  /** One failure can be a passing outage. The agent hears about this many in a row, once. */
  checkFailuresBeforeRun: 3,
  deliveryRetryDelaysMs: [5_000, 30_000, 120_000, 600_000, 600_000, 600_000],
  reminderGraceMs: 7 * 24 * 60 * 60 * 1000,
  endedRetentionMs: 7 * 24 * 60 * 60 * 1000,
} as const;

/** Only these surfaces can start a turn without a message from a person. */
const conversationPlatformSchema = z.enum(["discord", "native"]);
/** The heartbeat belongs to no surface. */
export const schedulePlatformSchema = z.enum([...conversationPlatformSchema.options, "heartbeat"]);
export type SchedulePlatform = z.output<typeof schedulePlatformSchema>;

export function canSchedule(
  requestClient: string,
): requestClient is z.output<typeof conversationPlatformSchema> {
  return conversationPlatformSchema.options.some((platform) => platform === requestClient);
}

export const scheduleTimingSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("cron"), expression: z.string().min(1) }),
  z.strictObject({ kind: z.literal("every"), minutes: z.number().int().positive() }),
  z.strictObject({ kind: z.literal("at"), at: z.number().int() }),
]);
export type ScheduleTiming = z.output<typeof scheduleTimingSchema>;

export const scheduleCheckSchema = z.strictObject({ command: z.string().min(1), cwd: z.string() });
export type ScheduleCheck = z.output<typeof scheduleCheckSchema>;

export const scheduleStateSchema = z.enum(["active", "paused", "ended"]);
export type ScheduleState = z.output<typeof scheduleStateSchema>;

export const scheduleEndReasonSchema = z.enum(["completed", "expired", "conversation_closed"]);
export type ScheduleEndReason = z.output<typeof scheduleEndReasonSchema>;

export const scheduleRunReasonSchema = z.enum(["due", "requested", "expired", "check_failing"]);
export type ScheduleRunReason = z.output<typeof scheduleRunReasonSchema>;

/** A run that is decided but that no conversation has accepted yet. */
export const scheduledRunSchema = z.strictObject({
  wakeId: z.string().min(1),
  reason: scheduleRunReasonSchema,
  dueAt: z.number().int(),
  checkOutput: z.string().nullable(),
  /** Set while a delivery is in progress, so that a retry after a crash repeats the same input. */
  text: z.string().nullable(),
  /** Reserved before publication. A null time means the last attempt has begun. */
  retry: z
    .strictObject({
      attempt: z.number().int().positive(),
      at: z.number().int().nullable(),
      startedAt: z.number().int(),
    })
    .optional(),
});
export type ScheduledRun = z.output<typeof scheduledRunSchema>;

export const scheduleCheckResultSchema = z.strictObject({
  at: z.number().int(),
  outcome: z.enum(["passed", "waiting", "failed"]),
  detail: z.string(),
  unreportedFailure: z.strictObject({ at: z.number().int(), detail: z.string() }).optional(),
});
export type ScheduleCheckResult = z.output<typeof scheduleCheckResultSchema>;

export type ScheduleOwner = {
  readonly platform: SchedulePlatform;
  readonly sessionId: string;
  readonly userId: string | null;
  readonly originMessageId: string | null;
};

export type ScheduleUser = {
  readonly platform: SchedulePlatform;
  readonly userId: string;
};

export const HEARTBEAT_OWNER: ScheduleOwner = {
  platform: "heartbeat",
  sessionId: HEARTBEAT_SESSION_ID,
  userId: null,
  originMessageId: null,
};

/** The heartbeat's own look for work. The configuration owns its time, so nobody sees or changes it here. */
export const HEARTBEAT_DISCOVERY_ID = "heartbeat-discovery";

export function isHeartbeatDiscovery({ scheduleId }: Pick<Schedule, "scheduleId">): boolean {
  return scheduleId === HEARTBEAT_DISCOVERY_ID;
}

export type Schedule = ScheduleOwner & {
  readonly scheduleId: string;
  readonly title: string;
  readonly note: string;
  readonly noteRevision: number;
  readonly timing: ScheduleTiming;
  readonly timezone: string;
  readonly check: ScheduleCheck | null;
  readonly expiresAt: number | null;
  readonly state: ScheduleState;
  readonly endReason: ScheduleEndReason | null;
  readonly nextRunAt: number | null;
  readonly runRequestedAt: number | null;
  readonly pendingRun: ScheduledRun | null;
  readonly lastCheck: ScheduleCheckResult | null;
  readonly checkFailures: number;
  readonly lastRunAt: number | null;
  readonly lastError: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
};

/** When an active schedule next acts. Its expiry can come before its next time. */
export function nextRunTime({
  state,
  nextRunAt,
  expiresAt,
}: Pick<Schedule, "state" | "nextRunAt" | "expiresAt">): number | null {
  if (state !== "active") return null;
  const times = [nextRunAt, expiresAt].filter((time) => time !== null);
  return times.length > 0 ? Math.min(...times) : null;
}

export class ScheduleInvalid extends TaggedError("ScheduleInvalid")<{
  readonly message: string;
}> {}

export class ScheduleNotFound extends TaggedError("ScheduleNotFound")<{
  readonly message: string;
}> {}

export class ScheduleConflict extends TaggedError("ScheduleConflict")<{
  readonly message: string;
}> {}

/** The zone of the process, which a container sets with `TZ`. */
export function systemTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function validateTimeZone(timezone: string): ResultType<string, ScheduleInvalid> {
  return Result.try({
    try: () => new Intl.DateTimeFormat("en-US", { timeZone: timezone }).resolvedOptions().timeZone,
    catch: captureRuntimeError,
  }).mapError(() => new ScheduleInvalid({ message: `Unknown time zone '${timezone}'` }));
}

/** The first run after `now`. `anchor` is the time that intervals count from. */
export function nextRunAfter(
  { timing, timezone }: Pick<Schedule, "timing" | "timezone">,
  now: number,
  anchor: number,
): ResultType<number | null, ScheduleInvalid> {
  switch (timing.kind) {
    case "at":
      return Result.ok(timing.at > now ? timing.at : null);
    case "every": {
      const interval = timing.minutes * 60_000;
      const passed = Math.max(0, Math.floor((now - anchor) / interval));
      return Result.ok(anchor + (passed + 1) * interval);
    }
    case "cron":
      return computeNextCronAtMsResult({ expr: timing.expression, tz: timezone }, now + 1).mapError(
        (error) => new ScheduleInvalid({ message: error.message }),
      );
  }
}

/** For example `2026-12-31 09:00:00 GMT+08:00 (Asia/Taipei)`. */
export function formatTimeInZone(at: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "longOffset",
  }).formatToParts(new Date(at));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? "";
  const date = `${part("year")}-${part("month")}-${part("day")}`;
  const time = `${part("hour")}:${part("minute")}:${part("second")}`;
  return `${date} ${time} ${part("timeZoneName")} (${timezone})`;
}

export function describeTiming({ timing, timezone }: Pick<Schedule, "timing" | "timezone">) {
  switch (timing.kind) {
    case "at":
      return `once at ${formatTimeInZone(timing.at, timezone)}`;
    case "every":
      return `every ${timing.minutes} min`;
    case "cron":
      return `cron '${timing.expression}' in ${timezone}`;
  }
}

export type NoteEdit = { readonly oldText: string; readonly newText: string };

export function applyNoteEdits(
  note: string,
  edits: readonly NoteEdit[],
): ResultType<string, ScheduleInvalid> {
  let edited = note;
  for (const { oldText, newText } of edits) {
    const first = edited.indexOf(oldText);
    if (first === -1) {
      return Result.err(
        new ScheduleInvalid({ message: `The note does not contain this oldText: ${oldText}` }),
      );
    }
    if (edited.includes(oldText, first + 1)) {
      return Result.err(
        new ScheduleInvalid({
          message: `The note contains this oldText more than once. Include more text around it: ${oldText}`,
        }),
      );
    }
    edited = edited.slice(0, first) + newText + edited.slice(first + oldText.length);
  }
  return Result.ok(edited);
}
