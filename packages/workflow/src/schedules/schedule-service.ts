import type { ScheduledWake } from "@stanley2058/lilac-surface-contracts/events";
import { createLogger, formatTaggedErrorForLog, isPanic } from "@stanley2058/lilac-utils";
import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { preserveToolPanic } from "@stanley2058/lilac-utils/tool-result-adapters";
import { deriveRequestDeliveryId } from "@stanley2058/lilac-event-bus/request-delivery-id";
import { Result, type Panic, type Result as ResultType } from "better-result";

import {
  applyNoteEdits,
  HEARTBEAT_DISCOVERY_ID,
  HEARTBEAT_OWNER,
  isHeartbeatDiscovery,
  nextRunAfter,
  SCHEDULE_LIMITS,
  ScheduleConflict,
  ScheduleInvalid,
  ScheduleNotFound,
  systemTimeZone,
  validateTimeZone,
  type NoteEdit,
  type Schedule,
  type ScheduleCheck,
  type ScheduleCheckResult,
  type ScheduledRun,
  type ScheduleOwner,
  type ScheduleUser,
  type SchedulePlatform,
  type ScheduleRunReason,
  type ScheduleTiming,
} from "./schedule-domain";
import { formatMissedRun, formatScheduledRunText } from "./schedule-prompt";
import type {
  ScheduleSession,
  ScheduleStoreError,
  SqliteScheduleStore,
  StoredNoteRevision,
} from "./schedule-store";

const logger = createLogger({ module: "schedule-service" });

export type ScheduleServiceError =
  | ScheduleInvalid
  | ScheduleNotFound
  | ScheduleConflict
  | ScheduleStoreError;

export type ScheduleCheckOutput = {
  /** Null when the command could not run or did not end by itself. */
  readonly exitCode: number | null;
  readonly output: string;
};

export type RunScheduleCheck = (
  check: ScheduleCheck,
  signal: AbortSignal,
) => Promise<ScheduleCheckOutput>;

/** `closed` means that the conversation is gone for good, so the schedule ends. */
export type ScheduleDelivery = "accepted" | "unavailable" | "closed";

type RunOutcome =
  | { lastRunAt: number; lastError: null }
  | { lastError: string; pendingRun?: ScheduledRun };

export type SchedulePort = {
  /** Runs before each look at what is due. */
  readonly prepare?: () => Promise<void>;
  /** The input of a run. By default it is the text for a conversation. */
  readonly formatRun?: (schedule: Schedule, run: ScheduledRun, now: number) => string | undefined;
  readonly deliver: (input: {
    readonly schedule: Schedule;
    readonly wakeId: string;
    readonly scheduledWake?: ScheduledWake;
    readonly text: string;
  }) => Promise<ResultType<ScheduleDelivery, Error>>;
  /** Whether a run cannot start yet. A conversation at work is no reason, because it takes the run as input. */
  readonly mustWait: (schedule: Schedule) => boolean;
  readonly isClosed: (schedule: Schedule) => boolean;
  /** Undefined means the lookup failed. It says nothing about the command. */
  readonly allowsCheck: (schedule: Schedule) => boolean | undefined;
  readonly previousDelivery?: (
    wakeId: string,
    schedule: Schedule,
  ) => "accepted" | "damaged" | "unavailable" | undefined;
  readonly recordMissed?: (
    schedule: Schedule,
    wakeId: string,
    text: string,
  ) => ResultType<void, Error>;
};

export type CreateScheduleInput = {
  readonly owner: ScheduleOwner;
  readonly launchKey: string;
  readonly title: string;
  readonly note: string;
  readonly timing: ScheduleTiming;
  readonly timezone?: string;
  readonly check?: ScheduleCheck;
  readonly expiresAt?: number;
};

export type UpdateScheduleInput = {
  readonly title?: string;
  readonly timing?: ScheduleTiming;
  readonly timezone?: string;
  /** Null removes the check. */
  readonly check?: ScheduleCheck | null;
  /** Null removes the expiry. */
  readonly expiresAt?: number | null;
  readonly enabled?: boolean;
  readonly note?: {
    /** The revision that the caller read. A newer one means that someone else changed the note. */
    readonly revision: number;
    readonly change: { readonly text: string } | { readonly edits: readonly NoteEdit[] };
  };
};

function validateNote(note: string): ResultType<string, ScheduleInvalid> {
  if (note.trim().length === 0) {
    return Result.err(new ScheduleInvalid({ message: "The note cannot be empty" }));
  }
  if (note.length > SCHEDULE_LIMITS.noteLength) {
    return Result.err(
      new ScheduleInvalid({
        message: `The note has ${note.length} characters. The limit is ${SCHEDULE_LIMITS.noteLength}. Keep details in a file and link to it.`,
      }),
    );
  }
  return Result.ok(note);
}

function validateExpiry(
  expiresAt: number | null,
  nextRunAt: number,
  now: number,
): ResultType<void, ScheduleInvalid> {
  if (expiresAt === null) return Result.ok(undefined);
  if (expiresAt <= now) {
    return Result.err(new ScheduleInvalid({ message: "expiresAt must be in the future" }));
  }
  if (expiresAt <= nextRunAt) {
    return Result.err(
      new ScheduleInvalid({ message: "expiresAt must be later than the first run" }),
    );
  }
  return Result.ok(undefined);
}

function firstRun(
  schedule: Pick<Schedule, "timing" | "timezone" | "expiresAt">,
  now: number,
): ResultType<number, ScheduleInvalid> {
  return nextRunAfter(schedule, now, now).andThen((nextRunAt) => {
    if (nextRunAt === null) {
      return Result.err(
        new ScheduleInvalid({
          message: `The time is in the past. It is now ${new Date(now).toISOString()}.`,
        }),
      );
    }
    return validateExpiry(schedule.expiresAt, nextRunAt, now).map(() => nextRunAt);
  });
}

function changeNote(
  schedule: Schedule,
  note: NonNullable<UpdateScheduleInput["note"]>,
): ResultType<Pick<Schedule, "note" | "noteRevision">, ScheduleInvalid | ScheduleConflict> {
  if (note.revision !== schedule.noteRevision) {
    return Result.err(
      new ScheduleConflict({
        message: `The note is at revision ${schedule.noteRevision}, not ${note.revision}. Read it again with action 'get', then repeat your change.`,
      }),
    );
  }
  const changed =
    "text" in note.change
      ? Result.ok(note.change.text)
      : applyNoteEdits(schedule.note, note.change.edits);
  return changed
    .andThen(validateNote)
    .map((text) =>
      text === schedule.note
        ? { note: schedule.note, noteRevision: schedule.noteRevision }
        : { note: text, noteRevision: schedule.noteRevision + 1 },
    );
}

/** A new time, or being turned on again, starts the schedule from now. */
function changeTiming(
  schedule: Schedule,
  { timing, timezone, expiresAt, enabled }: UpdateScheduleInput,
  now: number,
): ResultType<Partial<Schedule>, ScheduleInvalid> {
  return Result.gen(function* () {
    const next = {
      timing: timing ?? schedule.timing,
      timezone: timezone === undefined ? schedule.timezone : yield* validateTimeZone(timezone),
      expiresAt: expiresAt === undefined ? schedule.expiresAt : expiresAt,
    };
    if (enabled === false) {
      if (schedule.state === "ended") {
        return Result.err(new ScheduleInvalid({ message: "The schedule has already ended" }));
      }
      return Result.ok({
        ...next,
        state: "paused" as const,
        nextRunAt: null,
        runRequestedAt: null,
        pendingRun: null,
      });
    }
    const isStarting = enabled === true || (timing !== undefined && schedule.state === "ended");
    if (schedule.state !== "active" && !isStarting) return Result.ok(next);
    const keepsNextRun =
      schedule.state === "active" && timing === undefined && timezone === undefined;
    if (keepsNextRun && schedule.nextRunAt !== null) {
      yield* validateExpiry(expiresAt ?? null, now, now);
      return Result.ok(next);
    }
    // A schedule that runs once can outlive its time only to wait for its last run, at the expiry.
    const awaitsExpiry =
      schedule.state !== "ended" &&
      timing === undefined &&
      schedule.timing.kind === "at" &&
      schedule.timing.at <= now &&
      next.expiresAt !== null;
    if (awaitsExpiry) {
      yield* validateExpiry(next.expiresAt, now, now);
      return Result.ok({ ...next, state: "active" as const, nextRunAt: null });
    }
    return Result.ok({
      ...next,
      state: "active" as const,
      endReason: null,
      nextRunAt: yield* firstRun(next, now),
    });
  });
}

export class ScheduleService {
  readonly #store: SqliteScheduleStore;
  readonly #runCheck: RunScheduleCheck;
  readonly #now: () => number;
  readonly #retryDelaysMs: readonly number[];
  readonly #reportPanic: ((panic: Panic) => void) | undefined;
  readonly #stopping = new AbortController();
  readonly #checks = new Map<string, Promise<void>>();
  #lastTick = 0;
  #discoverySince = 0;
  #port: SchedulePort | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;
  #tick: Promise<void> | null = null;

  constructor(input: {
    readonly store: SqliteScheduleStore;
    readonly runCheck: RunScheduleCheck;
    readonly now?: () => number;
    readonly retryDelaysMs?: readonly number[];
    readonly reportPanic?: (panic: Panic) => void;
  }) {
    this.#store = input.store;
    this.#runCheck = input.runCheck;
    this.#now = input.now ?? Date.now;
    this.#retryDelaysMs = input.retryDelaysMs ?? SCHEDULE_LIMITS.deliveryRetryDelaysMs;
    this.#reportPanic = input.reportPanic;
  }

  create(input: CreateScheduleInput): ResultType<Schedule, ScheduleServiceError> {
    return Result.gen(
      function* (this: ScheduleService) {
        const now = this.#now();
        // A replayed call can come after its time has passed, and must return its schedule.
        const created = yield* this.#store.findByLaunchKey(input.launchKey);
        if (created) return Result.ok(created);
        const timing = {
          timing: input.timing,
          timezone: yield* validateTimeZone(input.timezone ?? systemTimeZone()),
          expiresAt: input.expiresAt ?? null,
        };
        const inserted = yield* this.#store.insert(
          {
            ...newSchedule(now),
            ...input.owner,
            ...timing,
            scheduleId: crypto.randomUUID(),
            title: input.title,
            note: yield* validateNote(input.note),
            check: input.check ?? null,
            nextRunAt: yield* firstRun(timing, now),
          },
          input.launchKey,
        );
        if (inserted.kind === "session-capacity") {
          return Result.err(
            new ScheduleInvalid({
              message: `There are already ${inserted.limit} schedules here. Delete one first.`,
            }),
          );
        }
        return Result.ok(inserted.schedule);
      }.bind(this),
    );
  }

  /** Gives the heartbeat's look for work the time from the configuration. `null` turns it off. */
  syncHeartbeatDiscovery(expression: string | null): ResultType<void, ScheduleServiceError> {
    return Result.gen(
      function* (this: ScheduleService) {
        const now = this.#now();
        const stored = yield* this.#store.get(HEARTBEAT_DISCOVERY_ID);
        if (expression === null)
          return stored ? this.#store.delete(stored) : Result.ok<void>(undefined);
        const timing = {
          timing: { kind: "cron" as const, expression },
          timezone: "UTC",
          expiresAt: null,
        };
        if (stored?.timing.kind === "cron" && stored.timing.expression === expression)
          return Result.ok<void>(undefined);
        const next = { ...timing, nextRunAt: yield* firstRun(timing, now), updatedAt: now };
        if (stored) {
          yield* this.#store.change(HEARTBEAT_DISCOVERY_ID, (current) =>
            Result.ok({ ...current, ...next }),
          );
          return Result.ok<void>(undefined);
        }
        yield* this.#store.insert(
          {
            ...newSchedule(now),
            ...HEARTBEAT_OWNER,
            ...next,
            scheduleId: HEARTBEAT_DISCOVERY_ID,
            title: "Heartbeat",
            note: "Follow HEARTBEAT.md.",
          },
          HEARTBEAT_DISCOVERY_ID,
        );
        return Result.ok<void>(undefined);
      }.bind(this),
    );
  }

  update(
    caller: ScheduleOwner,
    scheduleId: string,
    input: UpdateScheduleInput,
  ): ResultType<Schedule, ScheduleServiceError> {
    return this.#changeOwned(caller, scheduleId, (schedule) =>
      Result.gen(
        function* (this: ScheduleService) {
          const now = this.#now();
          const changesTiming =
            input.timing !== undefined ||
            input.timezone !== undefined ||
            input.expiresAt !== undefined ||
            input.enabled !== undefined;
          return Result.ok({
            ...schedule,
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.note ? yield* changeNote(schedule, input.note) : {}),
            ...(input.check === undefined ? {} : { check: input.check, checkFailures: 0 }),
            ...(changesTiming ? yield* changeTiming(schedule, input, now) : {}),
            updatedAt: now,
          });
        }.bind(this),
      ),
    );
  }

  requestRun(
    caller: ScheduleOwner,
    scheduleId: string,
  ): ResultType<Schedule, ScheduleServiceError> {
    return this.#changeOwned(caller, scheduleId, (schedule) => {
      if (schedule.state === "ended") {
        return Result.err(
          new ScheduleInvalid({ message: "The schedule has ended. Give it a new time first." }),
        );
      }
      const now = this.#now();
      return Result.ok({ ...schedule, runRequestedAt: now, updatedAt: now });
    });
  }

  delete(caller: ScheduleOwner, scheduleId: string): ResultType<Schedule, ScheduleServiceError> {
    return this.get(caller, scheduleId).andThen((schedule) =>
      this.#store.delete(schedule).map(() => schedule),
    );
  }

  get(caller: ScheduleOwner, scheduleId: string): ResultType<Schedule, ScheduleServiceError> {
    return this.#store
      .get(scheduleId)
      .andThen((schedule) => this.#owned(caller, scheduleId, schedule));
  }

  listNoteRevisions(
    caller: ScheduleOwner,
    scheduleId: string,
  ): ResultType<StoredNoteRevision[], ScheduleServiceError> {
    return this.get(caller, scheduleId).andThen(() => this.#store.listNoteRevisions(scheduleId));
  }

  getNote(
    caller: ScheduleOwner,
    scheduleId: string,
    revision: number,
  ): ResultType<string, ScheduleServiceError> {
    return this.get(caller, scheduleId)
      .andThen(() => this.#store.getNote(scheduleId, revision))
      .andThen((note) => {
        if (note !== null) return Result.ok(note);
        return Result.err(
          new ScheduleNotFound({ message: `The note has no stored revision ${revision}` }),
        );
      });
  }

  /**
   * `everywhere` adds those of the heartbeat, and those that the caller created in other conversations.
   * The heartbeat is no user, so it names in `users` whose schedules it adds. It can list them only.
   */
  list(
    caller: ScheduleOwner,
    {
      everywhere,
      users = [],
    }: { readonly everywhere: boolean; readonly users?: readonly ScheduleUser[] },
  ): ResultType<Schedule[], ScheduleServiceError> {
    return Result.gen(
      function* (this: ScheduleService) {
        const listed = yield* this.#store.listForSession(caller.sessionId);
        if (everywhere && caller.userId !== null)
          listed.push(...(yield* this.#store.listForUser(caller.platform, caller.userId)));
        for (const user of everywhere ? users : [])
          listed.push(...(yield* this.#store.listForUser(user.platform, user.userId)));
        if (everywhere)
          listed.push(...(yield* this.#store.listForSession(HEARTBEAT_OWNER.sessionId)));
        const unique = new Map(listed.map((schedule) => [schedule.scheduleId, schedule]));
        unique.delete(HEARTBEAT_DISCOVERY_ID);
        return Result.ok([...unique.values()]);
      }.bind(this),
    );
  }

  /** Every conversation's schedules. The caller decides which ones a person may see. */
  listAll(): ResultType<Schedule[], ScheduleStoreError> {
    return this.#store
      .listAll()
      .map((schedules) => schedules.filter((schedule) => !isHeartbeatDiscovery(schedule)));
  }

  find(scheduleId: string): ResultType<Schedule | null, ScheduleStoreError> {
    return this.#store
      .get(scheduleId)
      .map((schedule) => (schedule && isHeartbeatDiscovery(schedule) ? null : schedule));
  }

  listActiveSessionIds(platform: SchedulePlatform): ResultType<string[], ScheduleStoreError> {
    return this.#store.listActiveSessionIds(platform);
  }

  hasActive(sessionId: string): ResultType<boolean, ScheduleStoreError> {
    return this.#store
      .listForSession(sessionId)
      .map((schedules) => schedules.some((schedule) => schedule.state === "active"));
  }

  subscribe(listener: (session: ScheduleSession) => void): () => void {
    return this.#store.subscribe(listener);
  }

  /** Ends the schedules of a closed conversation without waiting for their next run. */
  endSession(sessionId: string): void {
    this.#store.listForSession(sessionId).match({
      ok: (schedules) => {
        for (const schedule of schedules)
          if (schedule.state !== "ended" || schedule.pendingRun) this.#endClosed(schedule);
      },
      err: (error) => this.#logFailure("end-session", Result.err(error)),
    });
  }

  /** Runs once the runner and surfaces can accept a run. */
  start(port: SchedulePort): void {
    this.#port = port;
    this.#lastTick = this.#now();
    this.#discoverySince = this.#lastTick;
    this.#timer ??= setInterval(() => void this.tick(), SCHEDULE_LIMITS.pollMs);
    this.#timer.unref?.();
    void this.tick();
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.#stopping.abort();
    await this.#tick;
    await Promise.all(this.#checks.values());
  }

  /** Decides what is due and delivers it. Checks keep running after it returns. */
  tick(): Promise<void> {
    this.#tick ??= this.#supervise("tick", () => this.#tickOnce()).finally(() => {
      this.#tick = null;
    });
    return this.#tick;
  }

  /** Settles when no check runs anymore. */
  async checksSettled(): Promise<void> {
    await Promise.all(this.#checks.values());
  }

  async #supervise(operation: string, run: () => Promise<void>): Promise<void> {
    const attempt = await Result.tryPromise({
      try: run,
      catch: (cause) => captureError(cause, "Opaque schedule failure"),
    });
    if (attempt.isErr()) {
      const cause = attempt.error.cause;
      if (isPanic(cause)) {
        if (!this.#reportPanic) preserveToolPanic(cause);
        this.#reportPanic?.(cause);
        return;
      }
      logger.error("schedule operation failed", { operation }, cause);
    }
  }

  async #tickOnce(): Promise<void> {
    await this.#port?.prepare?.();
    if (!this.#port || this.#stopping.signal.aborted) return;
    const now = this.#now();
    if (now - this.#lastTick > 2 * SCHEDULE_LIMITS.pollMs)
      this.#discoverySince = now - SCHEDULE_LIMITS.pollMs;
    this.#lastTick = now;
    this.#logFailure(
      "delete-ended",
      this.#store.deleteEndedBefore(now - SCHEDULE_LIMITS.endedRetentionMs),
    );
    for (const scheduleId of this.#ids("list-due", this.#store.listDueIds(now))) {
      this.#decide(scheduleId, now);
    }
    await this.#deliverPending();
  }

  /** Decides whether a due schedule runs. A check decides later, without holding up the others. */
  #decide(scheduleId: string, now: number): void {
    if (this.#checks.has(scheduleId)) return;
    const schedule = this.#read(scheduleId);
    if (!schedule) return;
    if (this.#port?.isClosed(schedule)) {
      this.#endClosed(schedule);
      return;
    }
    if (schedule.expiresAt !== null && schedule.expiresAt <= now) {
      this.#prepareRun(schedule, { reason: "expired", dueAt: schedule.expiresAt });
      return;
    }
    if (schedule.runRequestedAt !== null) {
      this.#prepareRun(schedule, { reason: "requested", dueAt: schedule.runRequestedAt });
      return;
    }
    const { check, nextRunAt } = schedule;
    if (nextRunAt === null) return;
    if (isHeartbeatDiscovery(schedule) && nextRunAt < this.#discoverySince) {
      this.#advance(schedule, {});
      return;
    }
    if (!check || now >= deliveryDeadline(schedule, { reason: "due", dueAt: nextRunAt })) {
      this.#prepareRun(schedule, { reason: "due", dueAt: nextRunAt });
      return;
    }
    // A check uses up its due time, so it waits for the time when its run can start.
    if (this.#port?.mustWait(schedule)) return;
    const running = this.#supervise("check", () => this.#check(schedule, check, nextRunAt)).finally(
      () => this.#checks.delete(scheduleId),
    );
    this.#checks.set(scheduleId, running);
  }

  async #check(schedule: Schedule, check: ScheduleCheck, dueAt: number): Promise<void> {
    const allowed = this.#port?.allowsCheck(schedule);
    if (allowed === undefined) return;
    if (this.#now() >= deliveryDeadline(schedule, { reason: "due", dueAt })) return;
    const result = allowed ? await this.#runCheck(check, this.#stopping.signal) : CHECK_NOT_ALLOWED;
    // A check that the shutdown stopped says nothing. It runs again at the next start.
    if (this.#stopping.signal.aborted) return;
    const outcome = checkOutcome(result);
    const lastCheck: ScheduleCheckResult = {
      at: this.#now(),
      outcome,
      detail: outcome === "failed" ? describeFailedCheck(result) : "",
      unreportedFailure: schedule.lastCheck?.unreportedFailure,
    };
    const checkFailures = outcome === "failed" ? schedule.checkFailures + 1 : 0;
    logger.info("schedule check done", {
      scheduleId: schedule.scheduleId,
      sessionId: schedule.sessionId,
      outcome,
      exitCode: result.exitCode,
      checkFailures,
    });
    const progress = { lastCheck, checkFailures };
    if (outcome === "passed") {
      this.#prepareRun(schedule, { reason: "due", dueAt, checkOutput: result.output }, progress);
      return;
    }
    // A schedule that runs once has no later check to wait for.
    const isTimeToTell =
      checkFailures === SCHEDULE_LIMITS.checkFailuresBeforeRun ||
      (checkFailures > SCHEDULE_LIMITS.checkFailuresBeforeRun && !!lastCheck.unreportedFailure) ||
      schedule.timing.kind === "at";
    if (outcome === "failed" && isTimeToTell) {
      this.#prepareRun(
        schedule,
        { reason: "check_failing", dueAt, checkOutput: lastCheck.detail },
        progress,
      );
      return;
    }
    this.#advance(schedule, progress);
  }

  #prepareRun(
    schedule: Schedule,
    run: { reason: ScheduleRunReason; dueAt: number; checkOutput?: string },
    progress: Partial<Schedule> = {},
  ): void {
    const pendingRun: ScheduledRun = {
      wakeId: deriveRequestDeliveryId(
        "schedule-run",
        schedule.scheduleId,
        run.reason,
        String(run.dueAt),
      ),
      reason: run.reason,
      dueAt: run.dueAt,
      checkOutput: run.checkOutput ?? null,
      text: null,
    };
    this.#advance(schedule, { ...progress, pendingRun });
  }

  /**
   * Stores the outcome of one due time and the time of the next one. It drops an outcome that a
   * change made outdated while the check ran.
   */
  #advance(decided: Schedule, outcome: Partial<Schedule>): void {
    const now = this.#now();
    const isRequested = outcome.pendingRun?.reason === "requested";
    const isExpired = outcome.pendingRun?.reason === "expired";
    const changed = this.#store.change(decided.scheduleId, (current) => {
      const isOutdated =
        current.nextRunAt !== decided.nextRunAt ||
        current.runRequestedAt !== decided.runRequestedAt ||
        current.expiresAt !== decided.expiresAt ||
        current.check?.command !== decided.check?.command;
      if (isOutdated) return Result.ok(null);
      if (isRequested)
        return Result.ok({ ...current, ...outcome, runRequestedAt: null, updatedAt: now });
      if (isExpired) {
        return Result.ok({
          ...current,
          ...outcome,
          state: "ended" as const,
          endReason: "expired" as const,
          nextRunAt: null,
          runRequestedAt: null,
          updatedAt: now,
        });
      }
      return nextRunAfter(current, now, current.nextRunAt ?? now).map((nextRunAt) => {
        // Without a run, a schedule that has an expiry still owes its last one.
        const isCompleted = nextRunAt === null && (!!outcome.pendingRun || !current.expiresAt);
        return {
          ...current,
          ...outcome,
          nextRunAt,
          ...(isCompleted ? { state: "ended" as const, endReason: "completed" as const } : {}),
          updatedAt: now,
        };
      });
    });
    this.#logFailure("advance", changed, decided);
  }

  async #deliverPending(): Promise<void> {
    const started = new Set<string>();
    for (const scheduleId of this.#ids("list-pending", this.#store.listPendingRunIds())) {
      const schedule = this.#read(scheduleId);
      if (!schedule?.pendingRun || started.has(schedule.sessionId)) continue;
      if (await this.#deliver(schedule, schedule.pendingRun)) started.add(schedule.sessionId);
    }
  }

  #reconcile(stored: Schedule, pendingRun: ScheduledRun) {
    if (pendingRun.text === null) return undefined;
    const previous = this.#port?.previousDelivery?.(pendingRun.wakeId, stored);
    if (previous === "accepted") {
      this.#settleRun(stored, pendingRun, {
        lastRunAt: pendingRun.retry?.startedAt ?? stored.updatedAt,
        lastError: null,
      });
      return previous;
    }
    if (previous === "damaged") this.#miss(stored, pendingRun, "The stored request was damaged.");
    return previous;
  }

  /** Returns whether the conversation took the run. */
  async #deliver(stored: Schedule, pendingRun: ScheduledRun): Promise<boolean> {
    const port = this.#port;
    const now = this.#now();
    if (!port || this.#stopping.signal.aborted) return false;
    const previous = this.#reconcile(stored, pendingRun);
    // A deadline stops new sends, but a prior send can still have a receipt.
    if (previous !== undefined) return previous === "accepted";
    if (isHeartbeatDiscovery(stored) && pendingRun.dueAt < this.#discoverySince) {
      this.#settleRun(stored, pendingRun, { lastError: "Skipped a missed heartbeat." });
      return false;
    }
    const last = lastRunAfterExpiry(stored, pendingRun, now);
    const run: ScheduledRun = last?.pendingRun ?? pendingRun;
    const schedule = { ...stored, ...last };
    if (now >= deliveryDeadline(schedule, run) || run.retry?.at === null) {
      this.#miss(schedule, run, "Delivery time or attempts ran out.");
      return false;
    }
    if (port.mustWait(schedule) || (run.retry && run.retry.at > now)) return false;
    // The note can change until now, but a repeated delivery must have the same text.
    const text =
      run.text ??
      port.formatRun?.(schedule, run, now) ??
      formatScheduledRunText(schedule, run, now);
    const retry = this.#reserveRetry(schedule, run, now);
    const marked = this.#store.change(schedule.scheduleId, (current) => {
      if (current.pendingRun?.wakeId !== pendingRun.wakeId) return Result.ok(null);
      return Result.ok({ ...current, ...last, pendingRun: { ...run, text, retry } });
    });
    if (marked.isErr()) {
      this.#logFailure("mark-delivery", marked, schedule);
      return false;
    }
    if (marked.value?.pendingRun?.wakeId !== run.wakeId) return false;
    if (this.#now() >= deliveryDeadline(schedule, run)) {
      this.#miss(schedule, run, "The delivery deadline passed.");
      return false;
    }
    const deadline = deliveryDeadline(schedule, { reason: run.reason, dueAt: run.dueAt });
    const scheduledWake = isHeartbeatDiscovery(schedule)
      ? undefined
      : {
          scheduleId: schedule.scheduleId,
          dueAt: run.dueAt,
          composedAt: run.text === null ? now : retry.startedAt,
          ...(Number.isFinite(deadline) ? { deadline } : {}),
          ...(schedule.timing.kind === "every" && run.reason === "due"
            ? { intervalMs: schedule.timing.minutes * 60_000 }
            : {}),
        };
    const delivered = (
      await port.deliver({ schedule, wakeId: run.wakeId, text, scheduledWake })
    ).match<{
      readonly outcome: ScheduleDelivery;
      readonly detail: string;
      readonly retryText: string | null;
    }>({
      // An earlier attempt without a known outcome may have been taken, and left its text.
      ok: (outcome) => ({
        outcome,
        detail: "The conversation cannot start a turn",
        retryText: run.text,
      }),
      err: (error) => ({ outcome: "unavailable", detail: error.message, retryText: text }),
    });
    const logFields = {
      scheduleId: schedule.scheduleId,
      sessionId: schedule.sessionId,
      wakeId: run.wakeId,
      reason: run.reason,
    };
    switch (delivered.outcome) {
      case "accepted":
        logger.info("schedule run delivered", logFields);
        this.#settleRun(schedule, run, { lastRunAt: now, lastError: null });
        return true;
      case "closed":
        this.#endClosed(schedule);
        return false;
      case "unavailable":
        return this.#retryLater(
          schedule,
          { ...run, retry, text: delivered.retryText },
          delivered.detail,
        );
    }
  }

  /** Reserve the attempt before publication. A crash can lose the acknowledgement but cannot restore the budget. */
  #reserveRetry(schedule: Schedule, run: ScheduledRun, now: number) {
    const attempt = run.retry?.attempt ?? 0;
    const extended =
      schedule.timing.kind === "at" && (run.reason === "due" || run.reason === "check_failing");
    const delay =
      this.#retryDelaysMs[attempt] ?? (extended ? this.#retryDelaysMs.at(-1) : undefined);
    const startedAt = run.text === null ? now : (run.retry?.startedAt ?? run.dueAt);
    return { attempt: attempt + 1, at: delay === undefined ? null : now + delay, startedAt };
  }

  #retryLater(schedule: Schedule, run: ScheduledRun, detail: string): boolean {
    const willRetry = run.retry?.at !== null && this.#now() < deliveryDeadline(schedule, run);
    logger.warn("schedule run could not start", {
      scheduleId: schedule.scheduleId,
      sessionId: schedule.sessionId,
      wakeId: run.wakeId,
      attempt: run.retry?.attempt,
      willRetry,
      detail,
    });
    if (!willRetry) {
      // Even the last attempt can commit and then lose its acknowledgement.
      const previous = this.#reconcile(schedule, run);
      if (previous !== undefined) return previous === "accepted";
      this.#miss(
        schedule,
        run,
        "The conversation could not take the run within its delivery budget.",
      );
      return false;
    }
    this.#settleRun(schedule, run, { lastError: detail, pendingRun: run });
    return false;
  }

  #miss(schedule: Schedule, run: ScheduledRun, detail: string): void {
    const text = formatMissedRun(schedule, run, this.#now(), detail);
    if (!isHeartbeatDiscovery(schedule)) {
      const recorded = this.#port?.recordMissed?.(schedule, run.wakeId, text);
      if (recorded?.isErr()) {
        logger.warn("could not record missed schedule", { scheduleId: schedule.scheduleId });
        return;
      }
    }
    this.#settleRun(schedule, run, { lastError: text });
  }

  #settleRun(schedule: Schedule, run: ScheduledRun, outcome: RunOutcome): void {
    const now = this.#now();
    const changed = this.#store.change(schedule.scheduleId, (current) => {
      if (current.pendingRun?.wakeId !== run.wakeId) return Result.ok(null);
      const lastCheck = checkAfterDelivery(current, run, outcome);
      const expired =
        outcome.lastError !== null &&
        current.endReason === "completed" &&
        now >= deliveryDeadline(current, run);
      const missedReminder =
        run.reason === "expired" &&
        current.timing.kind === "at" &&
        !(lastCheck?.outcome === "waiting" && lastCheck.at >= current.timing.at)
          ? `Missed reminder due ${new Date(current.timing.at).toISOString()}. Only the expiry notice was delivered.`
          : null;
      const settled = {
        ...current,
        pendingRun: null,
        ...outcome,
        lastError: outcome.lastError ?? missedReminder,
        lastCheck,
        updatedAt: now,
        endReason: expired ? ("expired" as const) : current.endReason,
      };
      if (
        settled.pendingRun ||
        run.reason === "requested" ||
        current.nextRunAt === null ||
        current.nextRunAt > now
      )
        return Result.ok(settled);
      // Delivery may have waited across more ticks. Those belong to the same catch-up.
      return nextRunAfter(current, now, current.nextRunAt).map((nextRunAt) => ({
        ...settled,
        nextRunAt,
      }));
    });
    this.#logFailure("settle-run", changed, schedule);
  }

  #endClosed(schedule: Schedule): void {
    logger.info("schedule ended because its conversation is closed", {
      scheduleId: schedule.scheduleId,
      sessionId: schedule.sessionId,
    });
    const now = this.#now();
    const changed = this.#store.change(schedule.scheduleId, (current) =>
      Result.ok({
        ...current,
        state: "ended" as const,
        endReason: "conversation_closed" as const,
        nextRunAt: null,
        runRequestedAt: null,
        pendingRun: null,
        updatedAt: now,
      }),
    );
    this.#logFailure("end-closed", changed, schedule);
  }

  #changeOwned(
    caller: ScheduleOwner,
    scheduleId: string,
    apply: (schedule: Schedule) => ResultType<Schedule, ScheduleServiceError>,
  ): ResultType<Schedule, ScheduleServiceError> {
    return this.#store
      .change<ScheduleServiceError>(scheduleId, (current) =>
        this.#owned(caller, scheduleId, current).andThen(apply),
      )
      .andThen((changed) => this.#owned(caller, scheduleId, changed));
  }

  /**
   * Everyone in a conversation shares its schedules, and a person reaches their own from anywhere. The
   * heartbeat works for every conversation that can use schedules.
   */
  #owned(
    caller: ScheduleOwner,
    scheduleId: string,
    schedule: Schedule | null,
  ): ResultType<Schedule, ScheduleNotFound> {
    const isHere = schedule?.sessionId === caller.sessionId;
    const isOwn =
      caller.userId !== null &&
      schedule?.userId === caller.userId &&
      schedule.platform === caller.platform;
    const isHeartbeat = schedule?.platform === "heartbeat";
    if (schedule && (isHere || isOwn || isHeartbeat) && !isHeartbeatDiscovery(schedule))
      return Result.ok(schedule);
    return Result.err(new ScheduleNotFound({ message: `No schedule ${scheduleId}` }));
  }

  #read(scheduleId: string): Schedule | null {
    const read = this.#store.get(scheduleId);
    if (read.isErr()) {
      logger.warn("schedule cannot be read", {
        scheduleId,
        ...formatTaggedErrorForLog(read.error),
      });
      return null;
    }
    return read.value;
  }

  #ids(operation: string, listed: ResultType<string[], ScheduleStoreError>): string[] {
    return listed.match({
      ok: (ids) => ids,
      err: (error) => {
        logger.warn("schedules cannot be listed", { operation, ...formatTaggedErrorForLog(error) });
        return [];
      },
    });
  }

  #logFailure<T>(
    operation: string,
    result: ResultType<T, ScheduleServiceError>,
    schedule?: Schedule,
  ): void {
    if (result.isErr()) {
      logger.warn("schedule store change failed", {
        operation,
        scheduleId: schedule?.scheduleId,
        ...formatTaggedErrorForLog(result.error),
      });
    }
  }
}

function checkAfterDelivery(
  { lastCheck, nextRunAt }: Schedule,
  run: ScheduledRun,
  outcome: RunOutcome,
): ScheduleCheckResult | null {
  if (!lastCheck) return null;
  if (outcome.lastError === null) return { ...lastCheck, unreportedFailure: undefined };
  if (outcome.pendingRun || run.reason !== "check_failing" || nextRunAt === null) return lastCheck;
  return { ...lastCheck, unreportedFailure: { at: lastCheck.at, detail: lastCheck.detail } };
}

function newSchedule(now: number) {
  return {
    noteRevision: 1,
    check: null,
    state: "active",
    endReason: null,
    runRequestedAt: null,
    pendingRun: null,
    lastCheck: null,
    checkFailures: 0,
    lastRunAt: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  } as const;
}

const CHECK_NOT_ALLOWED: ScheduleCheckOutput = {
  exitCode: null,
  output: "This conversation can no longer run commands.",
};

/**
 * A run that waited past the expiry becomes the last one, so that the conversation does not get an
 * expiry run right after it. A run that was already sent stays as it is.
 */
function lastRunAfterExpiry(schedule: Schedule, run: ScheduledRun, now: number) {
  const { expiresAt } = schedule;
  if (schedule.state !== "active" || expiresAt === null || expiresAt > now) return undefined;
  if (run.text !== null) return undefined;
  return {
    state: "ended" as const,
    endReason: "expired" as const,
    nextRunAt: null,
    runRequestedAt: null,
    updatedAt: now,
    pendingRun: {
      wakeId: deriveRequestDeliveryId(
        "schedule-run",
        schedule.scheduleId,
        "expired",
        String(expiresAt),
      ),
      reason: "expired" as const,
      dueAt: expiresAt,
      checkOutput: run.checkOutput,
      text: null,
    },
  };
}

function deliveryDeadline(
  { timing, expiresAt }: Schedule,
  {
    reason,
    dueAt,
    text,
    retry,
  }: Pick<ScheduledRun, "reason" | "dueAt"> & Partial<Pick<ScheduledRun, "text" | "retry">>,
): number {
  // An unconfirmed effect can outlive its deduplication receipt. Older rows only have the due time.
  const deduplication = text
    ? (retry?.startedAt ?? dueAt) + SCHEDULE_LIMITS.reminderGraceMs
    : Infinity;
  if (reason === "expired") return deduplication;
  const expiry = Math.min(expiresAt ?? Infinity, deduplication);
  if (timing.kind !== "at" && reason !== "requested") return expiry;
  return Math.min(expiry, dueAt + SCHEDULE_LIMITS.reminderGraceMs);
}

/** Commands such as `grep` exit with 1 when they find nothing, and with another code when they fail. */
function checkOutcome({ exitCode }: ScheduleCheckOutput): ScheduleCheckResult["outcome"] {
  if (exitCode === 0) return "passed";
  return exitCode === 1 ? "waiting" : "failed";
}

function describeFailedCheck({ exitCode, output }: ScheduleCheckOutput): string {
  const status = exitCode === null ? "The check did not finish." : `Exit code ${exitCode}.`;
  return `${status}\n${output}`.trim().slice(0, SCHEDULE_LIMITS.checkDetailLength);
}
