import type { Database } from "bun:sqlite";
import { classifyBunSqliteError, runBunSqliteTransaction } from "@stanley2058/lilac-utils";
import { Result, TaggedError, type Result as ResultType } from "better-result";

export class AnswerStoreFailed extends TaggedError("AnswerStoreFailed")<{
  readonly code: string;
  readonly message: string;
}> {}

export type AnswerRun = {
  /** Counts the starts of a request. */
  readonly run: number;
  /** The run that began the answer. A later one goes on with it after a restart. */
  readonly firstRun: number;
};

export type NewAnswerRun = {
  readonly requestId: string;
  readonly platform: string;
  readonly sessionId: string;
  /** A request can also run again after its end, for another delivery and with an answer of its own. */
  readonly requestDeliveryId: string | undefined;
  /** Whether the run starts from the stored progress of the one before. */
  readonly recovers: boolean;
  /** Whether an earlier process has taken the request, so that a run which is not stored can have begun the answer. */
  readonly resumes: boolean;
  readonly now: number;
};

/** A message that steered the run, so that the rest of the answer replies to it. */
export type AnswerMove = {
  readonly replyTo: string | null;
  /** The output event after which the answer moved, or null when it moved before the first one. */
  readonly afterCursor: string | null;
};

export type StoredAnswerMessage = {
  readonly key: string;
  readonly part: string | null;
  readonly createdAt: number;
  readonly messageId: string | null;
};

export type StoredAnswer = AnswerRun & {
  readonly requestId: string;
  readonly platform: string;
  readonly sessionId: string;
  /** The delivery with the latest run. */
  readonly requestDeliveryId: string | null;
  /** The last run whose answer the surface shows as it ended. */
  readonly settledRun: number;
  readonly moves: readonly AnswerMove[];
  readonly messages: readonly StoredAnswerMessage[];
  /** Whether no run is going to write more of it. */
  readonly ended: boolean;
  /** The original end of the delivery whose answer may still need repair. */
  readonly terminalAt: number | null;
  readonly cancelled: boolean;
  readonly failed: boolean;
  /** Whether the delivery with the latest run has ended with an answer. */
  readonly completed: boolean;
  /** When the first run of the answer began. */
  readonly startedAt: number;
};

type AnswerRow = {
  request_id: string;
  platform: string;
  session_id: string;
  request_delivery_id: string | null;
  run: number;
  first_run: number;
  started_at: number;
  settled_run: number;
  cancelled: number;
};

function transaction<T, TError extends Error>(
  database: Database,
  operation: string,
  callback: () => ResultType<T, TError>,
): ResultType<T, TError | AnswerStoreFailed> {
  return runBunSqliteTransaction(database, callback, (cause) => {
    const classified = classifyBunSqliteError(cause);
    if (!classified) return undefined;
    return new AnswerStoreFailed({
      code: classified.code,
      message: `Answer store SQLite ${operation} failed`,
    });
  });
}

/**
 * The answers on their way to a surface: which run writes them, which messages they have, and whether the surface
 * shows their end.
 */
export class SqliteAnswerStore {
  readonly #database: Database;

  /** The owner of `database` closes it. */
  constructor(database: Database) {
    this.#database = database;
    this.#database.run(`
      CREATE TABLE IF NOT EXISTS conversation_disruptions (
        session_id TEXT NOT NULL,
        key TEXT NOT NULL,
        text TEXT NOT NULL,
        read_at INTEGER,
        PRIMARY KEY (session_id, key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS answer_runs (
        request_id TEXT PRIMARY KEY NOT NULL,
        platform TEXT NOT NULL,
        session_id TEXT NOT NULL,
        request_delivery_id TEXT,
        run INTEGER NOT NULL,
        first_run INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        settled_run INTEGER NOT NULL DEFAULT 0,
        cancelled INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS answer_moves (
        request_id TEXT NOT NULL,
        lane INTEGER NOT NULL,
        reply_to TEXT,
        after_cursor TEXT,
        PRIMARY KEY (request_id, lane)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS answer_messages (
        key TEXT PRIMARY KEY NOT NULL,
        request_id TEXT NOT NULL,
        part TEXT,
        message_id TEXT,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS answer_messages_request_idx ON answer_messages(request_id);
    `);
  }

  recordDisruption(
    sessionId: string,
    key: string,
    text: string,
  ): ResultType<void, AnswerStoreFailed> {
    return transaction(this.#database, "record-disruption", () => {
      this.#database.run(
        "INSERT INTO conversation_disruptions(session_id, key, text) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
        [sessionId, key, text],
      );
      return Result.ok(undefined);
    });
  }

  pendingDisruptions(
    sessionId: string,
  ): ResultType<{ key: string; text: string }[], AnswerStoreFailed> {
    return transaction(this.#database, "pending-disruptions", () =>
      Result.ok(
        this.#database
          .query<{ key: string; text: string }, [string]>(
            "SELECT key, text FROM conversation_disruptions WHERE session_id = ? AND read_at IS NULL ORDER BY rowid",
          )
          .all(sessionId),
      ),
    );
  }

  acknowledgeDisruptions(
    sessionId: string,
    keys: readonly string[],
  ): ResultType<void, AnswerStoreFailed> {
    return transaction(this.#database, "acknowledge-disruptions", () => {
      const readAt = Date.now();
      for (const key of keys) {
        this.#database.run(
          "UPDATE conversation_disruptions SET read_at = ?, text = '' WHERE session_id = ? AND key = ? AND read_at IS NULL",
          [readAt, sessionId, key],
        );
      }
      return Result.ok(undefined);
    });
  }

  beginRun(input: NewAnswerRun): ResultType<AnswerRun, AnswerStoreFailed> {
    return transaction(this.#database, "begin-run", () => {
      const previous = this.#select(input.requestId);
      const { run, firstRun } = this.#number(input);
      this.#database.run(
        `INSERT INTO answer_runs (
           request_id, platform, session_id, request_delivery_id, run, first_run, started_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (request_id) DO UPDATE SET
           request_delivery_id = excluded.request_delivery_id, run = excluded.run,
           first_run = excluded.first_run,
           started_at = iif(first_run = excluded.first_run, started_at, excluded.started_at),
           cancelled = 0`,
        [
          input.requestId,
          input.platform,
          input.sessionId,
          input.requestDeliveryId ?? null,
          run,
          firstRun,
          input.now,
        ],
      );
      if (firstRun !== previous?.first_run) this.#forgetMessages(input.requestId);
      return Result.ok({ run, firstRun });
    });
  }

  /**
   * The number of a run that {@link beginRun} could not store, when the run goes on with a stored answer. With it, the
   * relay settles that answer. Undefined for a run that begins an answer.
   */
  numberUnstoredRun(input: NewAnswerRun): ResultType<AnswerRun | undefined, AnswerStoreFailed> {
    return transaction(this.#database, "number-unstored-run", () => {
      const next = this.#number(input);
      const goesOn = next.firstRun === this.#select(input.requestId)?.first_run;
      return Result.ok(goesOn ? next : undefined);
    });
  }

  /**
   * Stores the run that {@link beginRun} could not, now that the surface gets its first message. Undefined when the
   * request has an answer that is settled or belongs to another delivery.
   */
  beginUnstoredRun(input: {
    readonly requestId: string;
    readonly requestDeliveryId?: string;
    readonly platform: string;
    readonly sessionId: string;
    readonly now: number;
  }): ResultType<AnswerRun | undefined, AnswerStoreFailed> {
    return transaction(this.#database, "begin-unstored-run", () => {
      const { requestId, platform, sessionId, now } = input;
      const deliveryId = input.requestDeliveryId ?? this.#lastDeliveryOf(requestId);
      const stored = this.#select(requestId);
      if (stored) {
        const goesOn = stored.settled_run < stored.run && stored.request_delivery_id === deliveryId;
        return Result.ok(goesOn ? { run: stored.run, firstRun: stored.first_run } : undefined);
      }
      this.#database.run(
        `INSERT INTO answer_runs (
           request_id, platform, session_id, request_delivery_id, run, first_run, started_at
         ) VALUES (?, ?, ?, ?, 1, 1, ?)`,
        [requestId, platform, sessionId, deliveryId, now],
      );
      this.#forgetMessages(requestId);
      return Result.ok({ run: 1, firstRun: 1 });
    });
  }

  get(requestId: string): ResultType<StoredAnswer | null, AnswerStoreFailed> {
    return transaction(this.#database, "get", () => {
      const row = this.#select(requestId);
      return Result.ok(row && this.#read(row));
    });
  }

  /** The answers whose end the surface may not show. */
  listUnsettled(platform: string): ResultType<readonly StoredAnswer[], AnswerStoreFailed> {
    return transaction(this.#database, "list-unsettled", () =>
      Result.ok(
        this.#database
          .query<AnswerRow, [string]>(
            "SELECT * FROM answer_runs WHERE platform = ? AND settled_run < run ORDER BY started_at",
          )
          .all(platform)
          .map((row) => this.#read(row)),
      ),
    );
  }

  /**
   * Records that the surface shows the end of a run, also of an unstored one, unless a later one has begun. The
   * messages stay for a run that a crash repeats after that.
   */
  settle(input: {
    readonly requestId: string;
    readonly run: number;
  }): ResultType<void, AnswerStoreFailed> {
    return transaction(this.#database, "settle", () => {
      this.#database.run(
        "UPDATE answer_runs SET run = ?1, settled_run = ?1 WHERE request_id = ?2 AND run <= ?1",
        [input.run, input.requestId],
      );
      return Result.ok(undefined);
    });
  }

  /** A user has cancelled the request, so the answer ends with what it has. */
  cancel(requestId: string): ResultType<void, AnswerStoreFailed> {
    return transaction(this.#database, "cancel", () => {
      this.#database.run("UPDATE answer_runs SET cancelled = 1 WHERE request_id = ?", [requestId]);
      return Result.ok(undefined);
    });
  }

  recordMove(
    input: AnswerMove & { readonly requestId: string; readonly lane: number },
  ): ResultType<void, AnswerStoreFailed> {
    return transaction(this.#database, "record-move", () => {
      this.#database.run(
        `INSERT OR REPLACE INTO answer_moves (request_id, lane, reply_to, after_cursor)
         VALUES (?, ?, ?, ?)`,
        [input.requestId, input.lane, input.replyTo, input.afterCursor],
      );
      return Result.ok(undefined);
    });
  }

  saveMessage(
    requestId: string,
    { key, part, messageId, createdAt }: StoredAnswerMessage,
  ): ResultType<void, AnswerStoreFailed> {
    return transaction(this.#database, "save-message", () => {
      this.#database.run(
        `INSERT INTO answer_messages (key, request_id, part, message_id, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET part = excluded.part, message_id = excluded.message_id`,
        [key, requestId, part, messageId, createdAt],
      );
      return Result.ok(undefined);
    });
  }

  /** The request whose answer has the message. */
  requestOfMessage(
    platform: string,
    messageId: string,
    requesting?: string,
  ): ResultType<string | null, AnswerStoreFailed> {
    return transaction(this.#database, "request-of-message", () => {
      const owner = this.#database
        .query<{ id: string }, [string, string, string | null]>(
          `SELECT request_id AS id FROM answer_messages JOIN answer_runs USING (request_id)
           WHERE platform = ? AND message_id = ? ORDER BY request_id = ? LIMIT 1`,
        )
        .get(platform, messageId, requesting ?? null);
      return Result.ok(owner?.id ?? null);
    });
  }

  removeMessage(key: string): ResultType<void, AnswerStoreFailed> {
    return transaction(this.#database, "remove-message", () => {
      this.#database.run("DELETE FROM answer_messages WHERE key = ?", [key]);
      return Result.ok(undefined);
    });
  }

  /** Keeps an answer whose end the surface may not show, because somebody still has to come back to it. */
  deleteExpired(input: { readonly startedBefore: number }): ResultType<number, AnswerStoreFailed> {
    return transaction(this.#database, "delete-expired", () => {
      this.#database.run("DELETE FROM conversation_disruptions WHERE read_at < ?", [
        input.startedBefore,
      ]);
      const expired = this.#database
        .query<AnswerRow, [number]>(
          `SELECT * FROM answer_runs WHERE started_at < ? AND settled_run >= run
           ORDER BY started_at, request_id LIMIT 1000`,
        )
        .all(input.startedBefore)
        .filter((row) => this.#hasEnded(row.request_id));
      for (const { request_id: requestId } of expired) {
        this.#forgetMessages(requestId);
        this.#database.run("DELETE FROM answer_runs WHERE request_id = ?", [requestId]);
      }
      return Result.ok(expired.length);
    });
  }

  #number({ requestId, requestDeliveryId, recovers, resumes }: NewAnswerRun): AnswerRun {
    const previous = this.#select(requestId);
    const run = (previous?.run ?? 0) + 1;
    const isRepeated =
      requestDeliveryId !== undefined && previous?.request_delivery_id === requestDeliveryId;
    if (previous && (recovers || isRepeated)) return { run, firstRun: previous.first_run };
    return { run: resumes ? run + 1 : run, firstRun: run };
  }

  #forgetMessages(requestId: string): void {
    this.#database.run("DELETE FROM answer_moves WHERE request_id = ?", [requestId]);
    this.#database.run("DELETE FROM answer_messages WHERE request_id = ?", [requestId]);
  }

  #lastDeliveryOf(requestId: string): string | null {
    const last = this.#database
      .query<{ id: string }, [string]>(
        `SELECT request_delivery_id AS id FROM request_delivery_records
         WHERE request_id = ? ORDER BY state = 'accepted' DESC, state = 'prepared', created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(requestId);
    return last?.id ?? null;
  }

  #hasEnded(requestId: string): boolean {
    const open = this.#database
      .query<{ request_id: string }, [string]>(
        `SELECT request_id FROM request_delivery_records
         WHERE request_id = ? AND state IN ('prepared', 'accepted') LIMIT 1`,
      )
      .get(requestId);
    return open === null;
  }

  #wasCancelled({ request_id: requestId, cancelled }: AnswerRow, outcome: string | null): boolean {
    // A late Cancel button has its own delivery with the same request ID and can find no target.
    if (outcome === "failed") return false;
    if (outcome === "cancelled") return true;
    if (cancelled) return true;
    const last = this.#database
      .query<{ kind: string | null }, [string]>(
        `SELECT json_extract(terminal_outcome_json, '$.kind') AS kind FROM request_delivery_records
         WHERE request_id = ? AND state = 'terminal' ORDER BY terminal_at DESC LIMIT 1`,
      )
      .get(requestId);
    return last?.kind === "cancelled";
  }

  #read(row: AnswerRow): StoredAnswer {
    const requestId = row.request_id;
    const terminal = this.#database
      .query<{ kind: string | null; terminal_at: number }, [string | null]>(
        `SELECT json_extract(terminal_outcome_json, '$.kind') AS kind, terminal_at
         FROM request_delivery_records WHERE request_delivery_id = ? AND state = 'terminal'`,
      )
      .get(row.request_delivery_id);
    return {
      requestId,
      platform: row.platform,
      sessionId: row.session_id,
      requestDeliveryId: row.request_delivery_id,
      run: row.run,
      firstRun: row.first_run,
      settledRun: row.settled_run,
      moves: this.#database
        .query<AnswerMove, [string]>(
          `SELECT reply_to AS replyTo, after_cursor AS afterCursor FROM answer_moves
           WHERE request_id = ? ORDER BY lane`,
        )
        .all(requestId),
      messages: this.#database
        .query<StoredAnswerMessage, [string]>(
          `SELECT key, part, created_at AS createdAt, message_id AS messageId FROM answer_messages
           WHERE request_id = ? ORDER BY created_at, rowid`,
        )
        .all(requestId),
      ended: this.#hasEnded(requestId),
      cancelled: this.#wasCancelled(row, terminal?.kind ?? null),
      failed: terminal?.kind === "failed",
      terminalAt: terminal?.terminal_at ?? null,
      completed: terminal?.kind === "completed",
      startedAt: row.started_at,
    };
  }

  #select(requestId: string): AnswerRow | null {
    return this.#database
      .query<AnswerRow, [string]>("SELECT * FROM answer_runs WHERE request_id = ?")
      .get(requestId);
  }
}
