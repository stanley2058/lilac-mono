import { Database } from "bun:sqlite";
import { classifyBunSqliteError, runBunSqliteTransaction } from "@stanley2058/lilac-utils";
import { configureSqliteConnection } from "@stanley2058/lilac-utils/sqlite";
import {
  captureRuntimeError,
  projectCapturedRuntimeError,
} from "@stanley2058/lilac-utils/runtime-error-format";
import {
  adaptToolResultToHost,
  preserveToolPanic,
} from "@stanley2058/lilac-utils/tool-result-adapters";
import { Result, TaggedError, type Result as ResultType } from "better-result";
import { z } from "zod";

import {
  HEARTBEAT_DISCOVERY_ID,
  SCHEDULE_LIMITS,
  scheduleCheckResultSchema,
  scheduleCheckSchema,
  scheduledRunSchema,
  scheduleEndReasonSchema,
  schedulePlatformSchema,
  scheduleStateSchema,
  scheduleTimingSchema,
  type Schedule,
  type SchedulePlatform,
} from "./schedule-domain";

type ScheduleRow = {
  schedule_id: string;
  platform: string;
  session_id: string;
  owner_user_id: string | null;
  origin_message_id: string | null;
  title: string;
  note: string;
  note_revision: number;
  timing_json: string;
  timezone: string;
  check_json: string | null;
  expires_at: number | null;
  state: string;
  end_reason: string | null;
  next_run_at: number | null;
  run_requested_at: number | null;
  pending_run_json: string | null;
  last_check_json: string | null;
  check_failures: number;
  last_run_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
};

export class ScheduleStoreFailed extends TaggedError("ScheduleStoreFailed")<{
  readonly code: string;
  readonly message: string;
}> {}

export class ScheduleStoreCorrupt extends TaggedError("ScheduleStoreCorrupt")<{
  readonly message: string;
}> {}

export type ScheduleStoreError = ScheduleStoreFailed | ScheduleStoreCorrupt;

function storeFailure(operation: string, cause: Error): ScheduleStoreFailed | undefined {
  const classified = classifyBunSqliteError(cause);
  if (!classified) return undefined;
  return new ScheduleStoreFailed({
    code: classified.code,
    message: `Schedule store SQLite ${operation} failed`,
  });
}

function captureStoreOperation<T>(
  operation: string,
  effect: () => Awaited<T>,
): ResultType<T, ScheduleStoreFailed> {
  const captured = Result.try({ try: effect, catch: captureRuntimeError });
  if (captured.isErr()) {
    const cause = preserveToolPanic(
      projectCapturedRuntimeError(captured.error, "Opaque schedule store failure"),
    );
    const failure = storeFailure(operation, cause);
    if (failure) return Result.err(failure);
    return adaptToolResultToHost(Result.err(cause));
  }
  return Result.ok(captured.value);
}

function jsonColumn<Schema extends z.ZodType>(schema: Schema) {
  return z
    .string()
    .transform((text, context): unknown => {
      const parsed = Result.try({
        try: (): unknown => JSON.parse(text),
        catch: captureRuntimeError,
      });
      if (parsed.isErr()) {
        context.addIssue({ code: "custom", message: "Column is not JSON" });
        return z.NEVER;
      }
      return parsed.value;
    })
    .pipe(schema);
}

const storedScheduleSchema = z.object({
  platform: schedulePlatformSchema,
  timing_json: jsonColumn(scheduleTimingSchema),
  check_json: jsonColumn(scheduleCheckSchema).nullable(),
  state: scheduleStateSchema,
  end_reason: scheduleEndReasonSchema.nullable(),
  pending_run_json: jsonColumn(scheduledRunSchema).nullable(),
  last_check_json: jsonColumn(scheduleCheckResultSchema).nullable(),
});

export function decodeScheduleRow(row: ScheduleRow): ResultType<Schedule, ScheduleStoreCorrupt> {
  const decoded = storedScheduleSchema.safeParse(row);
  if (!decoded.success) {
    return Result.err(
      new ScheduleStoreCorrupt({ message: `Stored schedule ${row.schedule_id} is invalid` }),
    );
  }
  return Result.ok({
    scheduleId: row.schedule_id,
    platform: decoded.data.platform,
    sessionId: row.session_id,
    userId: row.owner_user_id,
    originMessageId: row.origin_message_id,
    title: row.title,
    note: row.note,
    noteRevision: row.note_revision,
    timing: decoded.data.timing_json,
    timezone: row.timezone,
    check: decoded.data.check_json,
    expiresAt: row.expires_at,
    state: decoded.data.state,
    endReason: decoded.data.end_reason,
    nextRunAt: row.next_run_at,
    runRequestedAt: row.run_requested_at,
    pendingRun: decoded.data.pending_run_json,
    lastCheck: decoded.data.last_check_json,
    checkFailures: row.check_failures,
    lastRunAt: row.last_run_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

export type StoredNoteRevision = { readonly revision: number; readonly createdAt: number };

export type InsertScheduleResult =
  | { readonly kind: "created" | "existing"; readonly schedule: Schedule }
  | { readonly kind: "session-capacity"; readonly limit: number };

const SELECT_SCHEDULE = `
  SELECT s.*, n.note FROM schedules s
  JOIN schedule_notes n ON n.schedule_id = s.schedule_id AND n.revision = s.note_revision`;

/** The conversation whose schedules changed. */
export type ScheduleSession = Pick<Schedule, "platform" | "sessionId">;

export class SqliteScheduleStore {
  readonly #database: Database;
  readonly #listeners = new Set<(session: ScheduleSession) => void>();

  constructor(input: { readonly dbPath: string }) {
    this.#database = new Database(input.dbPath, { create: true, strict: true });
    configureSqliteConnection(this.#database);
    this.#database.run("PRAGMA foreign_keys = ON");
    this.#database.run(`
      CREATE TABLE IF NOT EXISTS schedules (
        schedule_id TEXT PRIMARY KEY NOT NULL,
        launch_key TEXT NOT NULL UNIQUE,
        platform TEXT NOT NULL,
        session_id TEXT NOT NULL,
        owner_user_id TEXT,
        origin_message_id TEXT,
        title TEXT NOT NULL,
        note_revision INTEGER NOT NULL,
        timing_json TEXT NOT NULL,
        timezone TEXT NOT NULL,
        check_json TEXT,
        expires_at INTEGER,
        state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'ended')),
        end_reason TEXT,
        next_run_at INTEGER,
        run_requested_at INTEGER,
        pending_run_json TEXT,
        last_check_json TEXT,
        check_failures INTEGER NOT NULL DEFAULT 0,
        last_run_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS schedules_session_idx ON schedules(session_id, created_at);
      CREATE TABLE IF NOT EXISTS schedule_notes (
        schedule_id TEXT NOT NULL REFERENCES schedules(schedule_id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        note TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (schedule_id, revision)
      ) STRICT;
    `);
  }

  close(): void {
    this.#database.close();
  }

  subscribe(listener: (session: ScheduleSession) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  #notify({ platform, sessionId }: ScheduleSession): void {
    for (const listener of this.#listeners) listener({ platform, sessionId });
  }

  /** A replayed tool call has the same launch key, and gets the schedule that it created. */
  insert(
    schedule: Schedule,
    launchKey: string,
  ): ResultType<InsertScheduleResult, ScheduleStoreError> {
    return runBunSqliteTransaction(
      this.#database,
      () =>
        Result.gen(
          function* (this: SqliteScheduleStore) {
            const existing = yield* this.one("insert.find", "s.launch_key = ?", [launchKey]);
            if (existing)
              return Result.ok<InsertScheduleResult>({ kind: "existing", schedule: existing });
            const open = yield* captureStoreOperation(
              "insert.count",
              () =>
                this.#database
                  .query<{ count: number }, [string, string]>(
                    `SELECT COUNT(*) AS count FROM schedules
                     WHERE session_id = ? AND state != 'ended' AND schedule_id != ?`,
                  )
                  .get(schedule.sessionId, HEARTBEAT_DISCOVERY_ID)?.count ?? 0,
            );
            const limit =
              schedule.platform === "heartbeat"
                ? SCHEDULE_LIMITS.heartbeat
                : SCHEDULE_LIMITS.perSession;
            if (open >= limit && schedule.scheduleId !== HEARTBEAT_DISCOVERY_ID)
              return Result.ok<InsertScheduleResult>({ kind: "session-capacity", limit });
            yield* captureStoreOperation("insert.write", () => {
              this.#database
                .query(
                  `INSERT INTO schedules (
                     schedule_id, launch_key, platform, session_id, owner_user_id, origin_message_id,
                     title, note_revision, timing_json, timezone, state, created_at, updated_at
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                  schedule.scheduleId,
                  launchKey,
                  schedule.platform,
                  schedule.sessionId,
                  schedule.userId,
                  schedule.originMessageId,
                  schedule.title,
                  schedule.noteRevision,
                  JSON.stringify(schedule.timing),
                  schedule.timezone,
                  schedule.state,
                  schedule.createdAt,
                  schedule.updatedAt,
                );
              this.write(schedule);
            });
            return Result.ok<InsertScheduleResult>({ kind: "created", schedule });
          }.bind(this),
        ),
      (cause) => storeFailure("insert", cause),
    ).tap((inserted) => {
      if (inserted.kind === "created") this.#notify(inserted.schedule);
    });
  }

  /** Reads the schedule, changes it, and stores it in one transaction. `null` leaves it as it is. */
  change<E extends Error>(
    scheduleId: string,
    apply: (schedule: Schedule) => ResultType<Schedule | null, E>,
  ): ResultType<Schedule | null, E | ScheduleStoreError> {
    return runBunSqliteTransaction(
      this.#database,
      () =>
        Result.gen(
          function* (this: SqliteScheduleStore) {
            const current = yield* this.get(scheduleId);
            if (!current) return Result.ok<Schedule | null>(null);
            const next = yield* apply(current);
            if (!next) return Result.ok<Schedule | null>(current);
            yield* captureStoreOperation("change", () => this.write(next));
            return Result.ok<Schedule | null>(next);
          }.bind(this),
        ),
      (cause) => storeFailure("change", cause),
    ).tap((changed) => {
      if (changed) this.#notify(changed);
    });
  }

  get(scheduleId: string): ResultType<Schedule | null, ScheduleStoreError> {
    return this.one("get", "s.schedule_id = ?", [scheduleId]);
  }

  findByLaunchKey(launchKey: string): ResultType<Schedule | null, ScheduleStoreError> {
    return this.one("find-launch", "s.launch_key = ?", [launchKey]);
  }

  listForSession(sessionId: string): ResultType<Schedule[], ScheduleStoreError> {
    return this.list("list-session", "s.session_id = ?", [sessionId]);
  }

  listForUser(platform: string, userId: string): ResultType<Schedule[], ScheduleStoreError> {
    return this.list("list-user", "s.platform = ? AND s.owner_user_id = ?", [platform, userId]);
  }

  listAll(): ResultType<Schedule[], ScheduleStoreError> {
    return this.list("list-all", "TRUE", []);
  }

  listActiveSessionIds(platform: SchedulePlatform): ResultType<string[], ScheduleStoreError> {
    return captureStoreOperation("list-active-sessions", () =>
      this.#database
        .query<{ session_id: string }, [string]>(
          "SELECT DISTINCT session_id FROM schedules WHERE platform = ? AND state = 'active'",
        )
        .all(platform)
        .map((row) => row.session_id),
    );
  }

  /** Schedules whose next run is decided but not delivered wait until it is. */
  listDueIds(now: number): ResultType<string[], ScheduleStoreError> {
    return this.ids(
      "list-due",
      `pending_run_json IS NULL AND (
         run_requested_at IS NOT NULL
         OR (state = 'active' AND (next_run_at <= ?1 OR expires_at <= ?1))
       )`,
      [now],
    );
  }

  listPendingRunIds(): ResultType<string[], ScheduleStoreError> {
    return this.ids("list-pending", "pending_run_json IS NOT NULL", []);
  }

  listNoteRevisions(scheduleId: string): ResultType<StoredNoteRevision[], ScheduleStoreError> {
    return captureStoreOperation("list-notes", () =>
      this.#database
        .query<{ revision: number; created_at: number }, [string]>(
          "SELECT revision, created_at FROM schedule_notes WHERE schedule_id = ? ORDER BY revision DESC",
        )
        .all(scheduleId)
        .map((row) => ({ revision: row.revision, createdAt: row.created_at })),
    );
  }

  getNote(scheduleId: string, revision: number): ResultType<string | null, ScheduleStoreError> {
    return captureStoreOperation(
      "get-note",
      () =>
        this.#database
          .query<{ note: string }, [string, number]>(
            "SELECT note FROM schedule_notes WHERE schedule_id = ? AND revision = ?",
          )
          .get(scheduleId, revision)?.note ?? null,
    );
  }

  delete(schedule: Schedule): ResultType<void, ScheduleStoreError> {
    return captureStoreOperation("delete", () => {
      this.#database.query("DELETE FROM schedules WHERE schedule_id = ?").run(schedule.scheduleId);
    }).tap(() => this.#notify(schedule));
  }

  deleteEndedBefore(cutoff: number): ResultType<void, ScheduleStoreError> {
    return captureStoreOperation("delete-ended", () => {
      this.#database
        .query(
          "DELETE FROM schedules WHERE state = 'ended' AND updated_at < ? AND pending_run_json IS NULL",
        )
        .run(cutoff);
    });
  }

  private write(schedule: Schedule): void {
    this.#database
      .query(
        `INSERT INTO schedule_notes (schedule_id, revision, note, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (schedule_id, revision) DO NOTHING`,
      )
      .run(schedule.scheduleId, schedule.noteRevision, schedule.note, schedule.updatedAt);
    this.#database
      .query("DELETE FROM schedule_notes WHERE schedule_id = ? AND revision <= ?")
      .run(schedule.scheduleId, schedule.noteRevision - SCHEDULE_LIMITS.keptNoteRevisions);
    const json = (value: object | null) => (value === null ? null : JSON.stringify(value));
    this.#database
      .query(
        `UPDATE schedules SET
           title = ?, note_revision = ?, timing_json = ?, timezone = ?, check_json = ?, expires_at = ?,
           state = ?, end_reason = ?, next_run_at = ?, run_requested_at = ?, pending_run_json = ?,
           last_check_json = ?, check_failures = ?, last_run_at = ?, last_error = ?, updated_at = ?
         WHERE schedule_id = ?`,
      )
      .run(
        schedule.title,
        schedule.noteRevision,
        JSON.stringify(schedule.timing),
        schedule.timezone,
        json(schedule.check),
        schedule.expiresAt,
        schedule.state,
        schedule.endReason,
        schedule.nextRunAt,
        schedule.runRequestedAt,
        json(schedule.pendingRun),
        json(schedule.lastCheck),
        schedule.checkFailures,
        schedule.lastRunAt,
        schedule.lastError,
        schedule.updatedAt,
        schedule.scheduleId,
      );
  }

  private one(
    operation: string,
    condition: string,
    params: readonly string[],
  ): ResultType<Schedule | null, ScheduleStoreError> {
    return captureStoreOperation(operation, () =>
      this.#database
        .query<ScheduleRow, string[]>(`${SELECT_SCHEDULE} WHERE ${condition}`)
        .get(...params),
    ).andThen((row) => (row ? decodeScheduleRow(row) : Result.ok(null)));
  }

  private list(
    operation: string,
    condition: string,
    params: readonly string[],
  ): ResultType<Schedule[], ScheduleStoreError> {
    return captureStoreOperation(operation, () =>
      this.#database
        .query<ScheduleRow, string[]>(
          `${SELECT_SCHEDULE} WHERE ${condition} ORDER BY s.created_at, s.schedule_id`,
        )
        .all(...params),
    ).andThen((rows) => Result.all(rows.map(decodeScheduleRow)));
  }

  /** Only the IDs, so that one damaged row does not stop the other schedules. */
  private ids(
    operation: string,
    condition: string,
    params: readonly number[],
  ): ResultType<string[], ScheduleStoreError> {
    return captureStoreOperation(operation, () =>
      this.#database
        .query<{ schedule_id: string }, number[]>(
          `SELECT schedule_id FROM schedules WHERE ${condition} ORDER BY created_at, schedule_id`,
        )
        .all(...params)
        .map((row) => row.schedule_id),
    );
  }
}
