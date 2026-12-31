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

export type StoredAnswer = AnswerRun & {
  readonly requestId: string;
  readonly platform: string;
  readonly sessionId: string;
};

type AnswerRow = {
  request_id: string;
  platform: string;
  session_id: string;
  request_delivery_id: string | null;
  run: number;
  first_run: number;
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

/** Which runs a request had, so that a surface can tell whose output it reads. */
export class SqliteAnswerStore {
  readonly #database: Database;

  /** The owner of `database` closes it. */
  constructor(database: Database) {
    this.#database = database;
    this.#database.run(`
      CREATE TABLE IF NOT EXISTS answer_runs (
        request_id TEXT PRIMARY KEY NOT NULL,
        platform TEXT NOT NULL,
        session_id TEXT NOT NULL,
        request_delivery_id TEXT,
        run INTEGER NOT NULL,
        first_run INTEGER NOT NULL,
        started_at INTEGER NOT NULL
      ) STRICT;
    `);
  }

  beginRun(input: {
    readonly requestId: string;
    readonly platform: string;
    readonly sessionId: string;
    /** A request can also run again after its end, for another delivery and with an answer of its own. */
    readonly requestDeliveryId: string | undefined;
    /** Whether the run starts from the stored progress of the one before. */
    readonly recovers: boolean;
    readonly now: number;
  }): ResultType<AnswerRun, AnswerStoreFailed> {
    return transaction(this.#database, "begin-run", () => {
      const previous = this.#select(input.requestId);
      const run = (previous?.run ?? 0) + 1;
      const deliveryId = input.requestDeliveryId ?? null;
      const isRepeated = deliveryId !== null && previous?.request_delivery_id === deliveryId;
      const firstRun = previous && (input.recovers || isRepeated) ? previous.first_run : run;
      this.#database.run(
        `INSERT INTO answer_runs (
           request_id, platform, session_id, request_delivery_id, run, first_run, started_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (request_id) DO UPDATE SET
           request_delivery_id = excluded.request_delivery_id, run = excluded.run,
           first_run = excluded.first_run, started_at = excluded.started_at`,
        [input.requestId, input.platform, input.sessionId, deliveryId, run, firstRun, input.now],
      );
      return Result.ok({ run, firstRun });
    });
  }

  get(requestId: string): ResultType<StoredAnswer | null, AnswerStoreFailed> {
    return transaction(this.#database, "get", () => {
      const row = this.#select(requestId);
      if (!row) return Result.ok(null);
      return Result.ok({
        requestId: row.request_id,
        platform: row.platform,
        sessionId: row.session_id,
        run: row.run,
        firstRun: row.first_run,
      });
    });
  }

  /** Keeps the runs of a request that has not ended. */
  deleteExpired(input: { readonly startedBefore: number }): ResultType<number, AnswerStoreFailed> {
    return transaction(this.#database, "delete-expired", () =>
      Result.ok(
        this.#database.run(
          `DELETE FROM answer_runs WHERE request_id IN (
             SELECT request_id FROM answer_runs AS answer
             WHERE started_at < ? AND NOT EXISTS (
               SELECT 1 FROM request_delivery_records AS record
               WHERE record.request_id = answer.request_id
                 AND record.state IN ('prepared', 'accepted')
             )
             ORDER BY started_at, request_id LIMIT 1000
           )`,
          [input.startedBefore],
        ).changes,
      ),
    );
  }

  #select(requestId: string): AnswerRow | null {
    return this.#database
      .query<AnswerRow, [string]>("SELECT * FROM answer_runs WHERE request_id = ?")
      .get(requestId);
  }
}
