import type { ScheduleDetail, ScheduleSummary } from "@stanley2058/lilac-client-protocol";
import { nativeFailure } from "@stanley2058/lilac-native-store/errors";
import type { NativeStore } from "@stanley2058/lilac-native-store/store";
import {
  nativeSessionId,
  nativeThreadId,
} from "@stanley2058/lilac-surface-contracts/native/native-protocol";
import { nextRunTime, type Schedule } from "@stanley2058/lilac-workflow/schedules/schedule-domain";
import type {
  ScheduleService,
  ScheduleServiceError,
} from "@stanley2058/lilac-workflow/schedules/schedule-service";
import { Result } from "better-result";
import { externalThreadId } from "./search-external";

type Access = { readonly thread?: ScheduleSummary["thread"]; readonly canEdit: boolean };

const NOT_FOUND = "Schedule not found";

function scheduleFailure(error: ScheduleServiceError) {
  switch (error._tag) {
    case "ScheduleInvalid":
      return nativeFailure("invalid", error.message);
    case "ScheduleConflict":
      return nativeFailure("conflict", error.message);
    case "ScheduleNotFound":
      return nativeFailure("not-found", NOT_FOUND);
    case "ScheduleStoreFailed":
    case "ScheduleStoreCorrupt":
      return nativeFailure("sqlite", "Schedules are unavailable");
  }
}

function scheduleProblem(schedule: Schedule): ScheduleSummary["problem"] {
  if (schedule.lastError !== null) return "run";
  // Once a schedule that runs once has delivered its failed check, the agent has heard about it.
  const isSettled = schedule.state === "ended" && !schedule.pendingRun;
  return schedule.checkFailures > 0 && !isSettled ? "check" : undefined;
}

function summarize(schedule: Schedule, { thread, canEdit }: Access): ScheduleSummary {
  const problem = scheduleProblem(schedule);
  const nextRunAt = nextRunTime(schedule);
  return {
    id: schedule.scheduleId,
    title: schedule.title,
    platform: schedule.platform,
    ...(thread ? { thread } : {}),
    canEdit,
    state: schedule.state,
    timing: schedule.timing,
    timezone: schedule.timezone,
    ...(nextRunAt === null ? {} : { nextRunAt }),
    ...(schedule.lastRunAt === null ? {} : { lastRunAt: schedule.lastRunAt }),
    ...(schedule.runRequestedAt !== null || schedule.pendingRun ? { starting: true as const } : {}),
    ...(problem ? { problem } : {}),
  };
}

function describe(schedule: Schedule): ScheduleDetail {
  const { check, lastCheck } = schedule;
  return {
    note: schedule.note,
    ...(schedule.expiresAt === null ? {} : { expiresAt: schedule.expiresAt }),
    ...(schedule.lastError === null ? {} : { runError: schedule.lastError }),
    ...(check
      ? {
          check: {
            command: check.command,
            ...(lastCheck ? { lastAt: lastCheck.at } : {}),
            ...(lastCheck?.outcome === "failed" ? { failure: lastCheck.detail } : {}),
          },
        }
      : {}),
  };
}

export class NativeSchedules {
  constructor(
    private readonly options: {
      native: Pick<NativeStore, "getUser" | "authorizeThread" | "setScheduleActive">;
      schedules: Pick<
        ScheduleService,
        | "listAll"
        | "find"
        | "update"
        | "requestRun"
        | "delete"
        | "hasActive"
        | "listActiveSessionIds"
        | "endSession"
        | "subscribe"
      >;
      discordTitles: () => Promise<ReadonlyMap<string, string>>;
      warn: (message: string, error: Error) => void;
    },
  ) {}

  /** Keeps the thread flag current until the returned function is called. */
  followActive(): () => void {
    const { native, schedules, warn } = this.options;
    const stop = schedules.subscribe(({ platform, sessionId }) => {
      if (platform !== "native") return;
      schedules.hasActive(sessionId).match({
        ok: (active) => native.setScheduleActive(nativeThreadId(sessionId), active),
        err: (error) => warn("Schedule status is unavailable", error),
      });
    });
    schedules.listActiveSessionIds("native").match({
      ok: (sessionIds) => {
        for (const sessionId of sessionIds)
          native.setScheduleActive(nativeThreadId(sessionId), true);
      },
      err: (error) => warn("Schedule status is unavailable", error),
    });
    return stop;
  }

  endThread(threadId: string): void {
    this.options.schedules.endSession(nativeSessionId(threadId));
  }

  async list(actorId: string) {
    return Result.gen(async function* (this: NativeSchedules) {
      const stored = yield* this.options.schedules.listAll().mapError(scheduleFailure);
      const access = yield* Result.await(this.accessFor(actorId, stored));
      return Result.ok({
        items: stored.flatMap((schedule) => {
          const allowed = access(schedule);
          return allowed ? [summarize(schedule, allowed)] : [];
        }),
      });
    }, this);
  }

  async get(actorId: string, scheduleId: string) {
    return (await this.find(actorId, scheduleId)).map(({ schedule }) => describe(schedule));
  }

  async update(actorId: string, input: { scheduleId: string; enabled: boolean }) {
    return this.change(actorId, input.scheduleId, (schedule) =>
      this.options.schedules.update(schedule, schedule.scheduleId, { enabled: input.enabled }),
    );
  }

  async run(actorId: string, scheduleId: string) {
    return this.change(actorId, scheduleId, (schedule) =>
      this.options.schedules.requestRun(schedule, schedule.scheduleId),
    );
  }

  async delete(actorId: string, scheduleId: string) {
    return this.change(actorId, scheduleId, (schedule) =>
      this.options.schedules.delete(schedule, schedule.scheduleId),
    );
  }

  /** `apply` acts as the schedule's own conversation, because the access check has already passed. */
  private async change(
    actorId: string,
    scheduleId: string,
    apply: (schedule: Schedule) => Result<Schedule, ScheduleServiceError>,
  ) {
    return Result.gen(async function* (this: NativeSchedules) {
      const { schedule, access } = yield* Result.await(this.find(actorId, scheduleId));
      if (!access.canEdit)
        return Result.err(nativeFailure("forbidden", "You cannot change this schedule"));
      yield* apply(schedule).mapError(scheduleFailure);
      return Result.ok({ ok: true as const });
    }, this);
  }

  /** A missing schedule and one the viewer cannot see fail alike, so an id reveals nothing. */
  private async find(actorId: string, scheduleId: string) {
    return Result.gen(async function* (this: NativeSchedules) {
      const schedule = yield* this.options.schedules.find(scheduleId).mapError(scheduleFailure);
      const access = schedule
        ? (yield* Result.await(this.accessFor(actorId, [schedule])))(schedule)
        : undefined;
      if (!schedule || !access) return Result.err(nativeFailure("not-found", NOT_FOUND));
      return Result.ok({ schedule, access });
    }, this);
  }

  /** Those of Discord and the heartbeat belong to the owner, the only one that can read those threads. */
  private async accessFor(actorId: string, schedules: readonly Schedule[]) {
    return Result.gen(async function* (this: NativeSchedules) {
      const user = yield* this.options.native.getUser(actorId);
      const owner = user.role === "owner";
      const usesDiscord = schedules.some((schedule) => schedule.platform === "discord");
      const titles = owner && usesDiscord ? await this.options.discordTitles() : undefined;
      const native = new Map<string, Access | undefined>();
      return Result.ok(({ platform, sessionId }: Schedule): Access | undefined => {
        if (platform === "native") {
          if (!native.has(sessionId))
            native.set(sessionId, this.nativeAccess(actorId, nativeThreadId(sessionId)));
          return native.get(sessionId);
        }
        if (!owner) return undefined;
        if (platform === "heartbeat") return { canEdit: true };
        const title = titles?.get(sessionId) ?? sessionId;
        return { thread: { id: externalThreadId(platform, sessionId), title }, canEdit: true };
      });
    }, this);
  }

  private nativeAccess(actorId: string, threadId: string): Access | undefined {
    const { native } = this.options;
    const thread = native.authorizeThread(actorId, threadId).unwrapOr(undefined);
    if (!thread) return undefined;
    return {
      thread: { id: thread.id, title: thread.title },
      canEdit: native
        .authorizeThread(actorId, threadId, true)
        .map(() => true)
        .unwrapOr(false),
    };
  }
}
