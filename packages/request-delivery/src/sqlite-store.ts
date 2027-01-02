import { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  blobHandleV1Schema,
  blobRefV1Schema,
  type BlobHandleV1,
  type BlobRefV1,
} from "@stanley2058/lilac-blob-storage";
import { classifyBunSqliteError, runBunSqliteTransaction } from "@stanley2058/lilac-utils";
import { Result, type Result as ResultType } from "better-result";

import { configureSqliteConnection } from "@stanley2058/lilac-utils/sqlite";
import { SqliteAnswerStore } from "./answer-store";
import {
  RequestDeliveryCodecFailure,
  RequestDeliveryConflict,
  RequestDeliveryInvalidTransition,
  RequestDeliveryNotFound,
  RequestDeliverySqliteFailure,
  type AcceptedRequestDelivery,
  type PreparedRequestDelivery,
  type RequestDeliveryAcceptanceResult,
  type RequestDeliveryInputTarget,
  type RequestDeliveryInputMessage,
  type RequestDeliveryPrepareResult,
  type RequestDeliveryPublication,
  type RequestDeliveryRecord,
  type RequestDeliverySerializedValue,
  type RequestDeliveryState,
  type RequestDeliveryStoreError,
  type RequestDeliveryTakeover,
  type RequestDeliveryTerminalOutcome,
  type RequestDeliveryTerminalizeResult,
  type RequestDeliveryValueCodec,
  type RequestOutputLifecycle,
  type TerminalRequestDelivery,
} from "./types";

type RequestDeliveryRow = {
  request_delivery_id: string;
  request_id: string;
  state: string;
  envelope_json: string | null;
  input_handles_json: string | null;
  accepted_work_json: string | null;
  input_references_json: string | null;
  publication_stream_id: string | null;
  publication_recorded_at: number | null;
  created_at: number;
  accepted_at: number | null;
  terminal_at: number | null;
  terminal_outcome_json: string | null;
  transport_commit_required: number;
  transport_committed_at: number | null;
  input_cleanup_json: string | null;
  final_replay_deadline: number | null;
};

type RequestOutputRow = {
  request_delivery_id: string;
  request_id: string;
  object_id: string;
  target_json: string;
  metadata_json: string;
  created_at: number;
  delete_after: number | null;
};

type RequestInputMessageRow = {
  request_delivery_id: string | null;
  request_id: string | null;
  state: string | null;
  outcome_kind: string | null;
  outcome_code: string | null;
};

export type RequestDeliveryCodecs<TEnvelope, TWork, TOutputMetadata> = {
  readonly envelope: RequestDeliveryValueCodec<TEnvelope>;
  readonly acceptedWork: RequestDeliveryValueCodec<TWork>;
  readonly outputMetadata: RequestDeliveryValueCodec<TOutputMetadata>;
};

export type AcceptedRecoveryRow<TWork> = {
  readonly requestDeliveryId: string;
  readonly acceptedAt: number;
  readonly record: ResultType<AcceptedRequestDelivery<TWork>, RequestDeliveryCodecFailure>;
};

export type PreparedRecoveryRow<TEnvelope> = {
  readonly requestDeliveryId: string;
  /** Grows with each prepared record, so it orders records of the same millisecond too. */
  readonly sequence: number;
  readonly record: ResultType<PreparedRequestDelivery<TEnvelope>, RequestDeliveryCodecFailure>;
};

/** An unfinished request whose record does not decode. */
export type DamagedRequestDelivery = {
  readonly requestDeliveryId: string;
  readonly requestId: string;
  readonly error: RequestDeliveryCodecFailure;
  /** The stored envelope or work, as it is. */
  readonly storedJson: string | null;
};

export type InputCleanupRow = {
  readonly requestDeliveryId: string;
  readonly record: ResultType<TerminalRequestDelivery, RequestDeliveryCodecFailure>;
};

function invalidState(): RequestDeliveryCodecFailure {
  return new RequestDeliveryCodecFailure({
    message: "Persisted request delivery state is invalid",
  });
}

function sqliteFailure(operation: string, cause: Error): RequestDeliverySqliteFailure | undefined {
  const classified = classifyBunSqliteError(cause);
  if (!classified) return undefined;
  return new RequestDeliverySqliteFailure({
    code: classified.code,
    message: `Request delivery SQLite ${operation} failed`,
  });
}

function transaction<T, TError extends Error>(
  database: Database,
  operation: string,
  callback: () => ResultType<T, TError>,
): ResultType<T, TError | RequestDeliverySqliteFailure> {
  return runBunSqliteTransaction(database, callback, (cause) => sqliteFailure(operation, cause));
}

function encodeJson<T>(
  value: T,
  codec: RequestDeliveryValueCodec<T>,
  field: string,
): ResultType<string, RequestDeliveryCodecFailure> {
  if (codec.serialize) {
    return codec.serialize(value).mapError(
      () =>
        new RequestDeliveryCodecFailure({
          message: `Request delivery ${field} is not serializable`,
        }),
    );
  }
  return codec
    .decode(value)
    .mapError(
      () =>
        new RequestDeliveryCodecFailure({
          message: `Request delivery ${field} failed codec validation`,
        }),
    )
    .andThen((decoded) =>
      Result.try({
        try: () => JSON.stringify(decoded),
        catch: () =>
          new RequestDeliveryCodecFailure({
            message: `Request delivery ${field} is not JSON serializable`,
          }),
      }).andThen((json) =>
        json === undefined
          ? Result.err(
              new RequestDeliveryCodecFailure({
                message: `Request delivery ${field} is not JSON serializable`,
              }),
            )
          : Result.ok(json),
      ),
    );
}

function decodeJson<T>(
  json: string,
  codec: RequestDeliveryValueCodec<T>,
  field: string,
): ResultType<T, RequestDeliveryCodecFailure> {
  if (codec.deserialize) {
    return codec.deserialize(json).mapError(
      () =>
        new RequestDeliveryCodecFailure({
          message: `Persisted request delivery ${field} failed codec validation`,
        }),
    );
  }
  return Result.try({
    try: () => JSON.parse(json) as RequestDeliverySerializedValue,
    catch: () =>
      new RequestDeliveryCodecFailure({
        message: `Persisted request delivery ${field} is not valid JSON`,
      }),
  })
    .mapError((error) => error)
    .andThen((value) =>
      codec.decode(value).mapError(
        () =>
          new RequestDeliveryCodecFailure({
            message: `Persisted request delivery ${field} failed codec validation`,
          }),
      ),
    );
}

function blobHandleCodec(): RequestDeliveryValueCodec<BlobHandleV1> {
  return {
    decode(value) {
      const decoded = blobHandleV1Schema.safeParse(value);
      return decoded.success ? Result.ok(decoded.data) : Result.err(decoded.error);
    },
  };
}

function blobRefCodec(): RequestDeliveryValueCodec<BlobRefV1> {
  return {
    decode(value) {
      const decoded = blobRefV1Schema.safeParse(value);
      return decoded.success ? Result.ok(decoded.data) : Result.err(decoded.error);
    },
  };
}

function arrayCodec<T>(
  codec: RequestDeliveryValueCodec<T>,
): RequestDeliveryValueCodec<readonly T[]> {
  return {
    decode(value) {
      if (!Array.isArray(value)) return Result.err(new Error("Expected an array"));
      return Result.all(value.map((entry) => codec.decode(entry)));
    },
  };
}

function decodeRequestDeliveryInputTarget(
  value: unknown,
): ResultType<RequestDeliveryInputTarget, Error> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return Result.err(new Error("Expected an input target"));
  }
  const candidate = value as {
    kind?: RequestDeliverySerializedValue;
    blob?: RequestDeliverySerializedValue;
  };
  if (candidate.kind === "handle") {
    if (candidate.blob === undefined) return Result.err(new Error("Expected a blob handle"));
    return blobHandleCodec()
      .decode(candidate.blob)
      .map((blob) => ({ kind: "handle", blob }));
  }
  if (candidate.kind === "reference") {
    if (candidate.blob === undefined) return Result.err(new Error("Expected a blob reference"));
    return blobRefCodec()
      .decode(candidate.blob)
      .map((blob) => ({ kind: "reference", blob }));
  }
  return Result.err(new Error("Expected a versioned input target"));
}

const inputTargetCodec: RequestDeliveryValueCodec<RequestDeliveryInputTarget> = {
  decode: decodeRequestDeliveryInputTarget,
};

function decodeRequestDeliveryTerminalOutcome(
  value: unknown,
): ResultType<RequestDeliveryTerminalOutcome, Error> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return Result.err(new Error("Expected a terminal outcome"));
  }
  const candidate = value as {
    kind?: RequestDeliverySerializedValue;
    code?: RequestDeliverySerializedValue;
  };
  const allowed = new Set([
    "completed",
    "failed",
    "cancelled",
    "abandoned",
    "publication-failed",
    "upload-failed",
    "upload-timeout",
  ]);
  if (typeof candidate.kind !== "string" || !allowed.has(candidate.kind)) {
    return Result.err(new Error("Expected a terminal outcome kind"));
  }
  if (candidate.code !== undefined && typeof candidate.code !== "string") {
    return Result.err(new Error("Expected an optional terminal outcome code"));
  }
  return Result.ok({
    kind: candidate.kind as RequestDeliveryTerminalOutcome["kind"],
    ...(candidate.code === undefined ? {} : { code: candidate.code }),
  });
}

const terminalOutcomeCodec: RequestDeliveryValueCodec<RequestDeliveryTerminalOutcome> = {
  decode: decodeRequestDeliveryTerminalOutcome,
};

/** A run that fails or is cancelled gives its input no code, except to what joined it. */
function isUnreadInput({ state, outcome_kind, outcome_code }: RequestInputMessageRow): boolean {
  if (state !== "terminal") return true;
  if (outcome_kind === "completed" || outcome_code === null) return false;
  return outcome_code !== "coalesced-into-active-run";
}

function requiredString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function requiredTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function publicationFromRow(
  row: RequestDeliveryRow,
): ResultType<RequestDeliveryPublication | undefined, RequestDeliveryCodecFailure> {
  if (row.publication_stream_id === null && row.publication_recorded_at === null) {
    return Result.ok(undefined);
  }
  if (
    !requiredString(row.publication_stream_id) ||
    !requiredTimestamp(row.publication_recorded_at)
  ) {
    return Result.err(
      new RequestDeliveryCodecFailure({
        message: "Persisted request delivery publication is incomplete",
      }),
    );
  }
  return Result.ok({
    streamId: row.publication_stream_id,
    recordedAt: row.publication_recorded_at,
  });
}

export class SqliteRequestDeliveryStore<TEnvelope, TWork, TOutputMetadata> {
  readonly #database: Database;
  readonly #codecs: RequestDeliveryCodecs<TEnvelope, TWork, TOutputMetadata>;
  readonly answers: SqliteAnswerStore;

  constructor(input: {
    readonly dbPath: string;
    readonly codecs: RequestDeliveryCodecs<TEnvelope, TWork, TOutputMetadata>;
  }) {
    this.#database = new Database(input.dbPath, { create: true, strict: true });
    this.#codecs = input.codecs;
    this.#database.run("PRAGMA foreign_keys = ON");
    configureSqliteConnection(this.#database);
    this.#database.run(`
      CREATE TABLE IF NOT EXISTS request_delivery_records (
        request_delivery_id TEXT PRIMARY KEY NOT NULL,
        request_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('prepared', 'accepted', 'terminal')),
        envelope_json TEXT,
        input_handles_json TEXT,
        accepted_work_json TEXT,
        input_references_json TEXT,
        publication_stream_id TEXT,
        publication_recorded_at INTEGER,
        created_at INTEGER NOT NULL,
        accepted_at INTEGER,
        terminal_at INTEGER,
        terminal_outcome_json TEXT,
        transport_commit_required INTEGER NOT NULL DEFAULT 0,
        transport_committed_at INTEGER,
        input_cleanup_json TEXT,
        final_replay_deadline INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS request_delivery_outputs (
        request_delivery_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        object_id TEXT PRIMARY KEY NOT NULL,
        target_json TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        delete_after INTEGER,
        FOREIGN KEY (request_delivery_id) REFERENCES request_delivery_records(request_delivery_id)
          ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX IF NOT EXISTS request_delivery_records_recovery_idx
        ON request_delivery_records(state, created_at, request_delivery_id);
      CREATE INDEX IF NOT EXISTS request_delivery_records_request_idx
        ON request_delivery_records(request_id, state, created_at, request_delivery_id);
      CREATE INDEX IF NOT EXISTS request_delivery_outputs_cleanup_idx
        ON request_delivery_outputs(delete_after, object_id);
      CREATE TABLE IF NOT EXISTS request_delivery_receipts (
        request_delivery_id TEXT PRIMARY KEY NOT NULL,
        published_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS request_delivery_receipts_expiry_idx
        ON request_delivery_receipts(published_at, request_delivery_id);
      CREATE TABLE IF NOT EXISTS request_delivery_input_messages (
        message_key TEXT NOT NULL,
        request_delivery_id TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (request_delivery_id) REFERENCES request_delivery_records(request_delivery_id)
          ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX IF NOT EXISTS request_delivery_input_messages_key_idx
        ON request_delivery_input_messages(message_key);
      CREATE INDEX IF NOT EXISTS request_delivery_input_messages_request_idx
        ON request_delivery_input_messages(request_delivery_id, created_at);
    `);
    this.answers = new SqliteAnswerStore(this.#database);
  }

  close(): void {
    this.#database.close();
  }

  prepare(input: {
    readonly requestDeliveryId: string;
    readonly requestId: string;
    readonly envelope: TEnvelope;
    readonly inputHandles: readonly BlobHandleV1[];
    readonly createdAt: number;
    readonly takesOver?: RequestDeliveryTakeover;
    /** The messages that the request answers, without those that it only has as context. */
    readonly inputMessageKeys?: readonly string[];
  }): ResultType<RequestDeliveryPrepareResult<TEnvelope>, RequestDeliveryStoreError> {
    if (!requiredString(input.requestDeliveryId) || !requiredString(input.requestId)) {
      return Result.err(
        new RequestDeliveryConflict({
          message: "Request delivery IDs must be non-empty",
        }),
      );
    }
    if (!requiredTimestamp(input.createdAt)) {
      return Result.err(
        new RequestDeliveryConflict({
          message: "Request delivery createdAt must be a non-negative safe integer",
        }),
      );
    }

    const envelopeJsonResult = encodeJson(input.envelope, this.#codecs.envelope, "envelope");
    if (envelopeJsonResult.isErr()) return Result.err(envelopeJsonResult.error);
    const envelopeJson = envelopeJsonResult.value;
    const handlesJsonResult = encodeJson(
      input.inputHandles,
      arrayCodec(blobHandleCodec()),
      "inputHandles",
    );
    if (handlesJsonResult.isErr()) return Result.err(handlesJsonResult.error);
    const handlesJson = handlesJsonResult.value;
    return transaction(
      this.#database,
      "prepare",
      (): ResultType<RequestDeliveryPrepareResult<TEnvelope>, RequestDeliveryStoreError> => {
        const existing = this.#selectRow(input.requestDeliveryId);
        if (existing) {
          return this.#decodeRow(existing).andThen((record) => {
            if (
              record.state !== "prepared" ||
              record.requestId !== input.requestId ||
              !isDeepStrictEqual(record.envelope, input.envelope) ||
              !isDeepStrictEqual(record.inputHandles, input.inputHandles)
            ) {
              return Result.err(
                new RequestDeliveryConflict({
                  message: "Request delivery ID is already bound to different durable work",
                }),
              );
            }
            return Result.ok({ status: "existing", record } as const);
          });
        }
        const keys = input.inputMessageKeys ?? [];
        const answered = keys.filter((key) => this.#needsRequest(key, input.takesOver));
        if (keys.length > 0 && answered.length === 0) {
          return Result.err(
            new RequestDeliveryConflict({
              message: "The messages of the request were withdrawn, or wait for another request",
            }),
          );
        }
        this.#database.run(
          `INSERT INTO request_delivery_records (
      request_delivery_id, request_id, state, envelope_json, input_handles_json, created_at
    ) VALUES (?, ?, 'prepared', ?, ?, ?)`,
          [input.requestDeliveryId, input.requestId, envelopeJson, handlesJson, input.createdAt],
        );
        for (const key of answered) {
          this.#insertInputMessage(key, input.requestDeliveryId, input.createdAt);
        }
        const created = {
          status: "created",
          record: {
            state: "prepared",
            requestDeliveryId: input.requestDeliveryId,
            requestId: input.requestId,
            envelope: input.envelope,
            inputHandles: input.inputHandles,
            createdAt: input.createdAt,
          },
        } as const;
        if (!input.takesOver) return Result.ok(created);
        return this.#endTakenOver(input.takesOver, input.createdAt).map((ended) => ({
          ...created,
          ended,
        }));
      },
    );
  }

  load(
    requestDeliveryId: string,
  ): ResultType<RequestDeliveryRecord<TEnvelope, TWork>, RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "load",
      (): ResultType<RequestDeliveryRecord<TEnvelope, TWork>, RequestDeliveryStoreError> => {
        const row = this.#selectRow(requestDeliveryId);
        return row
          ? this.#decodeRow(row)
          : Result.err(
              new RequestDeliveryNotFound({
                message: "Request delivery record was not found",
              }),
            );
      },
    );
  }

  findByPublication(
    streamId: string,
  ): ResultType<RequestDeliveryRecord<TEnvelope, TWork> | null, RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "find-by-publication",
      (): ResultType<RequestDeliveryRecord<TEnvelope, TWork> | null, RequestDeliveryStoreError> => {
        const row = this.#database
          .query<RequestDeliveryRow, [string]>(
            "SELECT * FROM request_delivery_records WHERE publication_stream_id = ?",
          )
          .get(streamId);
        return row ? this.#decodeRow(row) : Result.ok(null);
      },
    );
  }

  /** The newest request that answers the message. */
  findInputMessage(
    messageKey: string,
  ): ResultType<RequestDeliveryInputMessage | null, RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "find-input-message",
      (): ResultType<RequestDeliveryInputMessage | null, RequestDeliveryStoreError> => {
        const row = this.#selectInputMessage(messageKey);
        if (!row) return Result.ok(null);
        if (row.request_delivery_id === null || row.request_id === null) {
          return Result.ok({ kind: "withdrawn" });
        }
        const missedRequestId = this.#selectMissedRequestId(messageKey);
        return Result.ok({
          kind: "request",
          requestDeliveryId: row.request_delivery_id,
          requestId: row.request_id,
          hasEnded: row.state === "terminal",
          isUnread: isUnreadInput(row),
          ...(missedRequestId === null ? {} : { missedRequestId }),
        });
      },
    );
  }

  /** Preparation orders an input and its cancel even when the transport delivers them in reverse. */
  unfinishedPeers(
    requestDeliveryId: string,
    direction: "before" | "after",
  ): ResultType<readonly RequestDeliveryRecord<TEnvelope, TWork>[], RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "unfinished-peers",
      (): ResultType<
        readonly RequestDeliveryRecord<TEnvelope, TWork>[],
        RequestDeliveryStoreError
      > => {
        const rows = this.#database
          .query<RequestDeliveryRow, [string, string]>(
            `SELECT peer.* FROM request_delivery_records owner
             JOIN request_delivery_records peer ON peer.request_id = owner.request_id
             WHERE owner.request_delivery_id = ? AND peer.state IN ('prepared', 'accepted')
             AND CASE WHEN ? = 'before' THEN peer.rowid < owner.rowid ELSE peer.rowid > owner.rowid END
             ORDER BY peer.rowid`,
          )
          .all(requestDeliveryId, direction);
        const records: RequestDeliveryRecord<TEnvelope, TWork>[] = [];
        for (const row of rows) {
          const decoded = this.#decodeRow(row);
          if (decoded.isErr()) return Result.err(decoded.error);
          records.push(decoded.value);
        }
        return Result.ok(records);
      },
    );
  }

  hasRequestOutcome(
    requestId: string,
    code: string,
  ): ResultType<boolean, RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "has-request-outcome",
      (): ResultType<boolean, RequestDeliveryStoreError> =>
        Result.ok(
          this.#database
            .query<{ found: number }, [string, string]>(
              `SELECT 1 AS found FROM request_delivery_records
               WHERE request_id = ? AND state = 'terminal'
                 AND json_extract(terminal_outcome_json, '$.code') = ? LIMIT 1`,
            )
            .get(requestId, code) !== null,
        ),
    );
  }

  hasUnfinishedRequest(requestId: string): ResultType<boolean, RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "has-unfinished-request",
      (): ResultType<boolean, RequestDeliveryStoreError> =>
        Result.ok(
          this.#database
            .query<{ found: number }, [string]>(
              `SELECT 1 AS found FROM request_delivery_records
               WHERE request_id = ? AND state IN ('prepared', 'accepted') LIMIT 1`,
            )
            .get(requestId) !== null,
        ),
    );
  }

  #selectInputMessage(messageKey: string): RequestInputMessageRow | null {
    return this.#database
      .query<RequestInputMessageRow, [string]>(
        `SELECT message.request_delivery_id, record.request_id, record.state,
           json_extract(record.terminal_outcome_json, '$.kind') AS outcome_kind,
           json_extract(record.terminal_outcome_json, '$.code') AS outcome_code
         FROM request_delivery_input_messages AS message
         LEFT JOIN request_delivery_records AS record
           ON record.request_delivery_id = message.request_delivery_id
         WHERE message.message_key = ? ORDER BY message.rowid DESC LIMIT 1`,
      )
      .get(messageKey);
  }

  #selectMissedRequestId(messageKey: string): string | null {
    const row = this.#database
      .query<{ request_id: string }, [string]>(
        `SELECT record.request_id
         FROM request_delivery_input_messages AS message
         JOIN request_delivery_records AS record
           ON record.request_delivery_id = message.request_delivery_id
         WHERE message.message_key = ?
           AND json_extract(record.terminal_outcome_json, '$.code') = 'target-ended'
         ORDER BY message.rowid DESC LIMIT 1`,
      )
      .get(messageKey);
    return row?.request_id ?? null;
  }

  /** Two producers can compose a request for the same message at once, and only one of them answers it. */
  #needsRequest(messageKey: string, takesOver: RequestDeliveryTakeover | undefined): boolean {
    const row = this.#selectInputMessage(messageKey);
    if (!row) return true;
    if (row.request_delivery_id === null) return false;
    const isWaiting = row.state === "prepared" || row.state === "accepted";
    return !isWaiting || row.request_delivery_id === takesOver?.requestDeliveryId;
  }

  /** Until the receipts expire, `prepare` gives the message no request. */
  withdrawInputMessage(input: {
    readonly messageKey: string;
    readonly withdrawnAt: number;
  }): ResultType<void, RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "withdraw-input-message",
      (): ResultType<void, RequestDeliveryStoreError> => {
        this.#insertInputMessage(input.messageKey, null, input.withdrawnAt);
        return Result.ok(undefined);
      },
    );
  }

  #insertInputMessage(
    messageKey: string,
    requestDeliveryId: string | null,
    createdAt: number,
  ): void {
    this.#database.run(
      `INSERT INTO request_delivery_input_messages (message_key, request_delivery_id, created_at)
       VALUES (?, ?, ?)`,
      [messageKey, requestDeliveryId, createdAt],
    );
  }

  /** Leaves out the request itself, which holds the whole history that the model gets. */
  state(requestDeliveryId: string): ResultType<RequestDeliveryState, RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "state",
      (): ResultType<RequestDeliveryState, RequestDeliveryStoreError> => {
        const row = this.#database
          .query<Pick<RequestDeliveryRow, "state" | "terminal_outcome_json">, [string]>(
            "SELECT state, terminal_outcome_json FROM request_delivery_records WHERE request_delivery_id = ?",
          )
          .get(requestDeliveryId);
        if (!row)
          return Result.err(
            new RequestDeliveryNotFound({
              message: "Request delivery record was not found",
            }),
          );
        if (row.state === "prepared" || row.state === "accepted")
          return Result.ok({ state: row.state });
        if (row.state === "terminal")
          return decodeJson(
            row.terminal_outcome_json ?? "null",
            terminalOutcomeCodec,
            "terminalOutcome",
          ).map((outcome) => ({ state: "terminal", outcome }));
        return Result.err(invalidState());
      },
    );
  }

  /** Redis has this entry now. It can have lost the one that is recorded, so the newer one replaces that. */
  recordPublication(input: {
    readonly requestDeliveryId: string;
    readonly streamId: string;
    readonly recordedAt: number;
  }): ResultType<RequestDeliveryRecord<TEnvelope, TWork>, RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "record-publication",
      (): ResultType<RequestDeliveryRecord<TEnvelope, TWork>, RequestDeliveryStoreError> => {
        const row = this.#selectRow(input.requestDeliveryId);
        if (!row) {
          return Result.err(
            new RequestDeliveryNotFound({
              message: "Cannot record publication for a missing request delivery",
            }),
          );
        }
        this.#database.run(
          `UPDATE request_delivery_records
         SET publication_stream_id = ?,
             publication_recorded_at = COALESCE(publication_recorded_at, ?)
         WHERE request_delivery_id = ?`,
          [input.streamId, input.recordedAt, input.requestDeliveryId],
        );
        this.#recordReceipt(input.requestDeliveryId, input.recordedAt);
        const updated = this.#selectRow(input.requestDeliveryId);
        return updated ? this.#decodeRow(updated) : Result.err(this.#missing());
      },
    );
  }

  /**
   * Makes a request unpublished again after its stream entry was lost. False if the runner took the entry
   * before: it then ends or accepts the request before the entry can leave the stream.
   */
  forgetLostPublication(input: {
    readonly requestDeliveryId: string;
    readonly streamId: string;
  }): ResultType<boolean, RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "forget-lost-publication",
      (): ResultType<boolean, RequestDeliveryStoreError> => {
        const { changes } = this.#database.run(
          `UPDATE request_delivery_records
         SET publication_stream_id = NULL, publication_recorded_at = NULL
         WHERE request_delivery_id = ? AND state = 'prepared' AND publication_stream_id = ?`,
          [input.requestDeliveryId, input.streamId],
        );
        if (changes === 0) return Result.ok(false);
        this.#database.run("DELETE FROM request_delivery_receipts WHERE request_delivery_id = ?", [
          input.requestDeliveryId,
        ]);
        return Result.ok(true);
      },
    );
  }

  accept(input: {
    readonly requestDeliveryId: string;
    readonly work: TWork;
    readonly inputReferences: readonly BlobRefV1[];
    readonly acceptedAt: number;
  }): ResultType<RequestDeliveryAcceptanceResult<TWork>, RequestDeliveryStoreError> {
    const workJsonResult = encodeJson(input.work, this.#codecs.acceptedWork, "acceptedWork");
    if (workJsonResult.isErr()) return Result.err(workJsonResult.error);
    const workJson = workJsonResult.value;
    const referencesJsonResult = encodeJson(
      input.inputReferences,
      arrayCodec(blobRefCodec()),
      "inputReferences",
    );
    if (referencesJsonResult.isErr()) return Result.err(referencesJsonResult.error);
    const referencesJson = referencesJsonResult.value;
    return transaction(
      this.#database,
      "accept",
      (): ResultType<RequestDeliveryAcceptanceResult<TWork>, RequestDeliveryStoreError> => {
        const row = this.#selectRow(input.requestDeliveryId);
        if (!row) return Result.err(this.#missing());
        if (row.state === "accepted") {
          return this.#decodeAccepted(row).andThen((record) =>
            isDeepStrictEqual(record.work, input.work) &&
            isDeepStrictEqual(record.inputReferences, input.inputReferences)
              ? Result.ok({ status: "already-accepted", record } as const)
              : Result.err(
                  new RequestDeliveryConflict({
                    message: "Accepted request delivery is bound to different durable work",
                  }),
                ),
          );
        }
        if (row.state !== "prepared") {
          return Result.err(
            new RequestDeliveryInvalidTransition({
              message: "Only a prepared request delivery can be accepted",
            }),
          );
        }
        this.#database.run(
          `UPDATE request_delivery_records SET
       state = 'accepted', envelope_json = NULL, input_handles_json = NULL,
       accepted_work_json = ?, input_references_json = ?, accepted_at = ?
     WHERE request_delivery_id = ?`,
          [workJson, referencesJson, input.acceptedAt, input.requestDeliveryId],
        );
        this.#recordReceipt(input.requestDeliveryId, input.acceptedAt);
        const updated = this.#selectRow(input.requestDeliveryId);
        if (!updated) return Result.err(this.#missing());
        return this.#decodeAccepted(updated).map((record) => ({
          status: "accepted",
          record,
        }));
      },
    );
  }

  replaceAcceptedWork(input: {
    readonly requestDeliveryId: string;
    readonly requestId: string;
    readonly work: TWork;
  }): ResultType<AcceptedRequestDelivery<TWork>, RequestDeliveryStoreError> {
    if (input.requestId.length === 0) {
      return Result.err(
        new RequestDeliveryConflict({
          message: "Projected durable work must retain a non-empty request identity",
        }),
      );
    }
    const workJsonResult = encodeJson(input.work, this.#codecs.acceptedWork, "acceptedWork");
    if (workJsonResult.isErr()) return Result.err(workJsonResult.error);
    const workJson = workJsonResult.value;
    return transaction(
      this.#database,
      "replace-accepted-work",
      (): ResultType<AcceptedRequestDelivery<TWork>, RequestDeliveryStoreError> => {
        const row = this.#selectRow(input.requestDeliveryId);
        if (!row) return Result.err(this.#missing());
        if (row.state !== "accepted") {
          return Result.err(
            new RequestDeliveryInvalidTransition({
              message: "Only accepted durable work can record projected queue facts",
            }),
          );
        }
        this.#database.run(
          `UPDATE request_delivery_records
             SET request_id = ?, accepted_work_json = ?
           WHERE request_delivery_id = ?`,
          [input.requestId, workJson, input.requestDeliveryId],
        );
        this.#database.run(
          `UPDATE request_delivery_outputs
             SET request_id = ?
           WHERE request_delivery_id = ?`,
          [input.requestId, input.requestDeliveryId],
        );
        const updated = this.#selectRow(input.requestDeliveryId);
        return updated ? this.#decodeAccepted(updated) : Result.err(this.#missing());
      },
    );
  }

  terminalize(input: {
    readonly requestDeliveryId: string;
    readonly outcome: RequestDeliveryTerminalOutcome;
    readonly terminalAt: number;
    readonly transportCommitRequired: boolean;
    readonly finalReplayDeadline?: number;
  }): ResultType<RequestDeliveryTerminalizeResult, RequestDeliveryStoreError> {
    if (
      !requiredTimestamp(input.terminalAt) ||
      (input.finalReplayDeadline !== undefined && !requiredTimestamp(input.finalReplayDeadline))
    ) {
      return Result.err(
        new RequestDeliveryConflict({
          message: "Request terminal and replay timestamps must be non-negative safe integers",
        }),
      );
    }
    const outcomeJsonResult = encodeJson(input.outcome, terminalOutcomeCodec, "terminalOutcome");
    if (outcomeJsonResult.isErr()) return Result.err(outcomeJsonResult.error);
    const outcomeJson = outcomeJsonResult.value;
    return transaction(
      this.#database,
      "terminalize",
      (): ResultType<RequestDeliveryTerminalizeResult, RequestDeliveryStoreError> => {
        const row = this.#selectRow(input.requestDeliveryId);
        if (!row) return Result.err(this.#missing());
        if (row.state === "terminal") {
          return this.#decodeTerminal(row).andThen((record) =>
            isDeepStrictEqual(record.outcome, input.outcome) &&
            record.finalReplayDeadline === input.finalReplayDeadline
              ? Result.ok({ status: "already-terminal", record } as const)
              : Result.err(
                  new RequestDeliveryConflict({
                    message: "Terminal request delivery has a different outcome or replay deadline",
                  }),
                ),
          );
        }

        // A damaged list only leaves its blobs behind. It must not keep the request open.
        const targets = (
          row.state === "prepared"
            ? decodeJson(
                row.input_handles_json ?? "null",
                arrayCodec(blobHandleCodec()),
                "inputHandles",
              ).map((handles) => handles.map((blob) => ({ kind: "handle", blob }) as const))
            : decodeJson(
                row.input_references_json ?? "null",
                arrayCodec(blobRefCodec()),
                "inputReferences",
              ).map((references) =>
                references.map((blob) => ({ kind: "reference", blob }) as const),
              )
        ).unwrapOr([]);
        const outputCount =
          this.#database
            .query<{ count: number }, [string]>(
              "SELECT COUNT(*) AS count FROM request_delivery_outputs WHERE request_delivery_id = ?",
            )
            .get(input.requestDeliveryId)?.count ?? 0;
        if (outputCount > 0 && input.finalReplayDeadline === undefined) {
          return Result.err(
            new RequestDeliveryConflict({
              message:
                "A request with output blobs needs a Redis replay deadline before terminalization",
            }),
          );
        }
        const cleanupJson = encodeJson(targets, arrayCodec(inputTargetCodec), "inputCleanup");
        if (cleanupJson.isErr()) return Result.err(cleanupJson.error);
        this.#database.run(
          `UPDATE request_delivery_records SET
                   state = 'terminal', envelope_json = NULL, input_handles_json = NULL,
                   accepted_work_json = NULL, input_references_json = NULL,
                   terminal_at = ?, terminal_outcome_json = ?, transport_commit_required = ?,
                   input_cleanup_json = ?, final_replay_deadline = ?
                 WHERE request_delivery_id = ?`,
          [
            input.terminalAt,
            outcomeJson,
            input.transportCommitRequired ? 1 : 0,
            cleanupJson.value,
            input.finalReplayDeadline ?? null,
            input.requestDeliveryId,
          ],
        );
        if (input.finalReplayDeadline !== undefined) {
          this.#database.run(
            `UPDATE request_delivery_outputs SET delete_after = ?
                   WHERE request_delivery_id = ?`,
            [input.finalReplayDeadline, input.requestDeliveryId],
          );
        }
        const updated = this.#selectRow(input.requestDeliveryId);
        if (!updated) return Result.err(this.#missing());
        return this.#decodeTerminal(updated).map((record) => ({
          status: "terminalized" as const,
          record,
        }));
      },
    );
  }

  /** Runs as a savepoint of the transaction that prepares the new request. */
  #endTakenOver(
    takeover: RequestDeliveryTakeover,
    terminalAt: number,
  ): ResultType<TerminalRequestDelivery, RequestDeliveryStoreError> {
    if (this.#selectRow(takeover.requestDeliveryId)?.state !== "accepted") {
      return Result.err(
        new RequestDeliveryInvalidTransition({
          message: "Only an accepted request delivery can be taken over",
        }),
      );
    }
    return this.terminalize({ ...takeover, terminalAt, transportCommitRequired: true }).map(
      ({ record }) => record,
    );
  }

  observeTransportCommit(input: {
    readonly requestDeliveryId: string;
    readonly streamId?: string;
    readonly committedAt: number;
  }): ResultType<void, RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "observe-transport-commit",
      (): ResultType<void, RequestDeliveryStoreError> => {
        const row = this.#selectRow(input.requestDeliveryId);
        if (!row) return Result.err(this.#missing());
        this.#database.run(
          `UPDATE request_delivery_records
         SET transport_committed_at = COALESCE(transport_committed_at, ?),
             publication_stream_id = COALESCE(?, publication_stream_id),
             publication_recorded_at = COALESCE(publication_recorded_at, ?)
         WHERE request_delivery_id = ?`,
          [
            input.committedAt,
            input.streamId ?? null,
            input.streamId === undefined ? null : input.committedAt,
            input.requestDeliveryId,
          ],
        );
        return Result.ok(undefined);
      },
    );
  }

  registerOutputHandle(input: {
    readonly requestDeliveryId: string;
    readonly handle: BlobHandleV1;
    readonly metadata: TOutputMetadata;
    readonly createdAt: number;
  }): ResultType<RequestOutputLifecycle<TOutputMetadata>, RequestDeliveryStoreError> {
    const target: RequestDeliveryInputTarget = {
      kind: "handle",
      blob: input.handle,
    };
    const targetJsonResult = encodeJson(target, inputTargetCodec, "outputTarget");
    if (targetJsonResult.isErr()) return Result.err(targetJsonResult.error);
    const targetJson = targetJsonResult.value;
    const metadataJsonResult = encodeJson(
      input.metadata,
      this.#codecs.outputMetadata,
      "outputMetadata",
    );
    if (metadataJsonResult.isErr()) return Result.err(metadataJsonResult.error);
    const metadataJson = metadataJsonResult.value;
    return transaction(
      this.#database,
      "register-output",
      (): ResultType<RequestOutputLifecycle<TOutputMetadata>, RequestDeliveryStoreError> => {
        const owner = this.#selectRow(input.requestDeliveryId);
        if (!owner) {
          return Result.err(
            new RequestDeliveryNotFound({
              message: "No request delivery owns the output lifecycle registration",
            }),
          );
        }
        if (owner.state !== "accepted") {
          return Result.err(
            new RequestDeliveryInvalidTransition({
              message: "Only an accepted request can register output",
            }),
          );
        }
        const existing = this.#selectOutput(input.handle.objectId);
        if (existing) {
          return this.#decodeOutput(existing).andThen((record) =>
            record.requestDeliveryId === input.requestDeliveryId &&
            isDeepStrictEqual(record.target, target) &&
            isDeepStrictEqual(record.metadata, input.metadata)
              ? Result.ok(record)
              : Result.err(
                  new RequestDeliveryConflict({
                    message: "Output object is already owned by another lifecycle record",
                  }),
                ),
          );
        }
        this.#database.run(
          `INSERT INTO request_delivery_outputs (
       request_delivery_id, request_id, object_id, target_json, metadata_json, created_at
     ) VALUES (?, ?, ?, ?, ?, ?)`,
          [
            owner.request_delivery_id,
            owner.request_id,
            input.handle.objectId,
            targetJson,
            metadataJson,
            input.createdAt,
          ],
        );
        return Result.ok({
          requestDeliveryId: owner.request_delivery_id,
          requestId: owner.request_id,
          target,
          metadata: input.metadata,
          createdAt: input.createdAt,
        });
      },
    );
  }

  /** Each row decodes on its own so one bad row stays isolated. */
  listPreparedForPublication(input?: {
    readonly limit?: number;
    readonly afterSequence?: number;
    readonly beforeUnpublishedId?: string;
    readonly unpublishedOnly?: boolean;
    /** Keeps older published requests in an `unpublishedOnly` list. */
    readonly publishedCreatedBefore?: number;
  }): ResultType<readonly PreparedRecoveryRow<TEnvelope>[], RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "list-prepared",
      (): ResultType<readonly PreparedRecoveryRow<TEnvelope>[], RequestDeliveryStoreError> => {
        const limit = Math.max(1, Math.min(1_000, input?.limit ?? 100));
        // Sort only the row IDs. Sorting full envelopes can spill every pending prompt to disk.
        // If another publisher already advanced this request, keep the original full-page check.
        const rows = this.#database
          .query<
            RequestDeliveryRow & { readonly sequence: number },
            [number, number, number | null, string | null, number]
          >(
            `SELECT rowid AS sequence, * FROM request_delivery_records
             WHERE rowid IN (
               SELECT rowid FROM request_delivery_records
               WHERE state = 'prepared' AND rowid > ?
                 AND (? = 0 OR publication_stream_id IS NULL OR COALESCE(created_at < ?, 0))
                 AND COALESCE(rowid < (
                   SELECT rowid FROM request_delivery_records
                   WHERE request_delivery_id = ? AND state = 'prepared' AND publication_stream_id IS NULL
                 ), 1)
               ORDER BY rowid LIMIT ?
             )
             ORDER BY rowid`,
          )
          .all(
            input?.afterSequence ?? 0,
            input?.unpublishedOnly ? 1 : 0,
            input?.publishedCreatedBefore ?? null,
            input?.beforeUnpublishedId ?? null,
            limit,
          );
        return Result.ok(
          rows.map((row) => ({
            requestDeliveryId: row.request_delivery_id,
            sequence: row.sequence,
            record: this.#decodePrepared(row),
          })),
        );
      },
    );
  }

  /** Each row decodes on its own so one bad row stays isolated. */
  listAcceptedForRecovery(input?: {
    readonly limit?: number;
    readonly after?: { readonly acceptedAt: number; readonly requestDeliveryId: string };
  }): ResultType<readonly AcceptedRecoveryRow<TWork>[], RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "list-accepted",
      (): ResultType<readonly AcceptedRecoveryRow<TWork>[], RequestDeliveryStoreError> => {
        const limit = Math.max(1, Math.min(1_000, input?.limit ?? 100));
        const rows = input?.after
          ? this.#database
              .query<RequestDeliveryRow, [number, number, string, number]>(
                `SELECT * FROM request_delivery_records
                 WHERE state = 'accepted'
                   AND (accepted_at > ? OR (accepted_at = ? AND request_delivery_id > ?))
                 ORDER BY accepted_at, request_delivery_id LIMIT ?`,
              )
              .all(
                input.after.acceptedAt,
                input.after.acceptedAt,
                input.after.requestDeliveryId,
                limit,
              )
          : this.#database
              .query<RequestDeliveryRow, [number]>(
                `SELECT * FROM request_delivery_records
                 WHERE state = 'accepted'
                 ORDER BY accepted_at, request_delivery_id LIMIT ?`,
              )
              .all(limit);
        return Result.ok(
          rows.map((row) => ({
            requestDeliveryId: row.request_delivery_id,
            acceptedAt: row.accepted_at ?? 0,
            record: this.#decodeAccepted(row),
          })),
        );
      },
    );
  }

  listDamaged(): ResultType<readonly DamagedRequestDelivery[], RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "list-damaged",
      (): ResultType<readonly DamagedRequestDelivery[], RequestDeliveryStoreError> => {
        const rows = this.#database
          .query<RequestDeliveryRow, []>(
            "SELECT * FROM request_delivery_records WHERE state IN ('prepared', 'accepted') ORDER BY rowid",
          )
          .all();
        return Result.ok(
          rows.flatMap((row) =>
            this.#decodeRow(row).match<readonly DamagedRequestDelivery[]>({
              ok: () => [],
              err: (error) => [
                {
                  requestDeliveryId: row.request_delivery_id,
                  requestId: row.request_id,
                  error,
                  storedJson: row.envelope_json ?? row.accepted_work_json,
                },
              ],
            }),
          ),
        );
      },
    );
  }

  listUnfinishedRequestIds(): ResultType<readonly string[], RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "list-unfinished",
      (): ResultType<readonly string[], RequestDeliveryStoreError> =>
        Result.ok(
          this.#database
            .query<{ request_id: string }, []>(
              "SELECT DISTINCT request_id FROM request_delivery_records WHERE state IN ('prepared', 'accepted')",
            )
            .all()
            .map((row) => row.request_id),
        ),
    );
  }

  /** Each row decodes on its own so one bad row stays isolated. */
  listPendingInputCleanup(input?: {
    readonly limit?: number;
  }): ResultType<readonly InputCleanupRow[], RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "list-input-cleanup",
      (): ResultType<readonly InputCleanupRow[], RequestDeliveryStoreError> => {
        const rows = this.#database
          .query<RequestDeliveryRow, [number]>(
            `SELECT * FROM request_delivery_records
           WHERE state = 'terminal' AND input_cleanup_json <> '[]'
           ORDER BY terminal_at, request_delivery_id LIMIT ?`,
          )
          .all(Math.max(1, Math.min(1_000, input?.limit ?? 100)));
        return Result.ok(
          rows.map((row) => ({
            requestDeliveryId: row.request_delivery_id,
            record: this.#decodeTerminal(row),
          })),
        );
      },
    );
  }

  markInputObjectDeleted(input: {
    readonly requestDeliveryId: string;
    readonly objectId: string;
  }): ResultType<void, RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "mark-input-deleted",
      (): ResultType<void, RequestDeliveryStoreError> => {
        const row = this.#selectRow(input.requestDeliveryId);
        if (!row) return Result.err(this.#missing());
        if (row.state !== "terminal") {
          return Result.err(
            new RequestDeliveryInvalidTransition({
              message: "Input ownership can be detached only from a terminal request",
            }),
          );
        }
        return decodeJson(
          row.input_cleanup_json ?? "null",
          arrayCodec(inputTargetCodec),
          "inputCleanup",
        ).andThen((targets) =>
          encodeJson(
            targets.filter((target) => target.blob.objectId !== input.objectId),
            arrayCodec(inputTargetCodec),
            "inputCleanup",
          ).map((json) => {
            this.#database.run(
              "UPDATE request_delivery_records SET input_cleanup_json = ? WHERE request_delivery_id = ?",
              [json, input.requestDeliveryId],
            );
          }),
        );
      },
    );
  }

  listOutputsForRequest(
    requestId: string,
  ): ResultType<readonly RequestOutputLifecycle<TOutputMetadata>[], RequestDeliveryStoreError> {
    return transaction(this.#database, "list-request-outputs", () => {
      const rows = this.#database
        .query<RequestOutputRow, [string]>(
          "SELECT * FROM request_delivery_outputs WHERE request_id = ? ORDER BY created_at, object_id",
        )
        .all(requestId);
      return Result.all(rows.map((row) => this.#decodeOutput(row)));
    });
  }

  listDueOutputs(input: {
    readonly now: number;
    readonly limit?: number;
  }): ResultType<readonly RequestOutputLifecycle<TOutputMetadata>[], RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "list-due-outputs",
      (): ResultType<
        readonly RequestOutputLifecycle<TOutputMetadata>[],
        RequestDeliveryStoreError
      > => {
        const rows = this.#database
          .query<RequestOutputRow, [number, number]>(
            `SELECT * FROM request_delivery_outputs
           WHERE delete_after IS NOT NULL AND delete_after <= ?
           ORDER BY delete_after, object_id LIMIT ?`,
          )
          .all(input.now, Math.max(1, Math.min(1_000, input.limit ?? 100)));
        return Result.all(rows.map((row) => this.#decodeOutput(row)));
      },
    );
  }

  markOutputDeleted(input: {
    readonly requestDeliveryId: string;
    readonly objectId: string;
  }): ResultType<void, RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "mark-output-deleted",
      (): ResultType<void, RequestDeliveryStoreError> => {
        this.#database.run(
          "DELETE FROM request_delivery_outputs WHERE request_delivery_id = ? AND object_id = ?",
          [input.requestDeliveryId, input.objectId],
        );
        return Result.ok(undefined);
      },
    );
  }

  /** A published request keeps its ended record until `endedBefore`, so a repeat of it finds the end. */
  deleteEligibleTombstones(input: {
    readonly endedBefore: number;
    readonly limit?: number;
  }): ResultType<number, RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "delete-tombstones",
      (): ResultType<number, RequestDeliveryStoreError> => {
        const ids = this.#database
          .query<{ request_delivery_id: string }, [number, number]>(
            `SELECT request_delivery_id FROM request_delivery_records AS record
           WHERE state = 'terminal'
             AND (publication_stream_id IS NULL OR terminal_at < ?)
             AND input_cleanup_json = '[]'
             AND (
               transport_commit_required = 0 OR (
                 transport_committed_at IS NOT NULL AND publication_stream_id IS NOT NULL
               )
             )
             AND NOT EXISTS (
               SELECT 1 FROM request_delivery_outputs AS output
               WHERE output.request_delivery_id = record.request_delivery_id
             )
           ORDER BY terminal_at, request_delivery_id LIMIT ?`,
          )
          .all(input.endedBefore, Math.max(1, Math.min(1_000, input.limit ?? 100)));
        for (const row of ids) {
          this.#database.run("DELETE FROM request_delivery_records WHERE request_delivery_id = ?", [
            row.request_delivery_id,
          ]);
        }
        return Result.ok(ids.length);
      },
    );
  }

  /** Only covers the receipt retention window. */
  hasReceipt(requestDeliveryId: string): ResultType<boolean, RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "has-receipt",
      (): ResultType<boolean, RequestDeliveryStoreError> =>
        Result.ok(
          this.#database
            .query<{ found: number }, [string]>(
              "SELECT 1 AS found FROM request_delivery_receipts WHERE request_delivery_id = ?",
            )
            .get(requestDeliveryId) !== null,
        ),
    );
  }

  deleteExpiredReceipts(input: {
    readonly publishedBefore: number;
  }): ResultType<number, RequestDeliveryStoreError> {
    return transaction(
      this.#database,
      "delete-expired-receipts",
      (): ResultType<number, RequestDeliveryStoreError> => {
        this.#database.run(
          `DELETE FROM request_delivery_input_messages
           WHERE request_delivery_id IS NULL AND created_at < ?`,
          [input.publishedBefore],
        );
        return Result.ok(
          this.#database.run(
            `DELETE FROM request_delivery_receipts WHERE request_delivery_id IN (
               SELECT request_delivery_id FROM request_delivery_receipts
               WHERE published_at < ?
               ORDER BY published_at, request_delivery_id LIMIT ?
             )`,
            [input.publishedBefore, 1_000],
          ).changes,
        );
      },
    );
  }

  /**
   * Receipts outlive the delivery record, which maintenance deletes once the request completes.
   * Writing one in the transaction that records publication or acceptance leaves no gap in which
   * a published request has neither a record nor a receipt.
   */
  #recordReceipt(requestDeliveryId: string, publishedAt: number): void {
    this.#database.run(
      `INSERT OR IGNORE INTO request_delivery_receipts (request_delivery_id, published_at)
       VALUES (?, ?)`,
      [requestDeliveryId, publishedAt],
    );
  }

  #selectRow(requestDeliveryId: string): RequestDeliveryRow | null {
    return this.#database
      .query<RequestDeliveryRow, [string]>(
        "SELECT * FROM request_delivery_records WHERE request_delivery_id = ?",
      )
      .get(requestDeliveryId);
  }

  #selectOutput(objectId: string): RequestOutputRow | null {
    return this.#database
      .query<RequestOutputRow, [string]>(
        "SELECT * FROM request_delivery_outputs WHERE object_id = ?",
      )
      .get(objectId);
  }

  #missing(): RequestDeliveryNotFound {
    return new RequestDeliveryNotFound({
      message: "Request delivery record disappeared during its transaction",
    });
  }

  #decodeRow(
    row: RequestDeliveryRow,
  ): ResultType<RequestDeliveryRecord<TEnvelope, TWork>, RequestDeliveryCodecFailure> {
    switch (row.state) {
      case "prepared":
        return this.#decodePrepared(row);
      case "accepted":
        return this.#decodeAccepted(row);
      case "terminal":
        return this.#decodeTerminal(row);
      default:
        return Result.err(invalidState());
    }
  }

  #decodePrepared(
    row: RequestDeliveryRow,
  ): ResultType<PreparedRequestDelivery<TEnvelope>, RequestDeliveryCodecFailure> {
    const envelopeCodec = this.#codecs.envelope;
    return Result.gen(function* () {
      if (!requiredTimestamp(row.created_at)) {
        return yield* Result.err(
          new RequestDeliveryCodecFailure({
            message: "Persisted prepared request delivery has an invalid creation timestamp",
          }),
        );
      }
      const envelope = yield* decodeJson(row.envelope_json ?? "null", envelopeCodec, "envelope");
      const inputHandles = yield* decodeJson(
        row.input_handles_json ?? "null",
        arrayCodec(blobHandleCodec()),
        "inputHandles",
      );
      const publication = yield* publicationFromRow(row);
      return Result.ok<PreparedRequestDelivery<TEnvelope>>({
        state: "prepared",
        requestDeliveryId: row.request_delivery_id,
        requestId: row.request_id,
        envelope,
        inputHandles,
        ...(publication ? { publication } : {}),
        createdAt: row.created_at,
        ...(row.transport_committed_at === null
          ? {}
          : { transportCommittedAt: row.transport_committed_at }),
      });
    });
  }

  #decodeAccepted(
    row: RequestDeliveryRow,
  ): ResultType<AcceptedRequestDelivery<TWork>, RequestDeliveryCodecFailure> {
    const acceptedWorkCodec = this.#codecs.acceptedWork;
    return Result.gen(function* () {
      if (!requiredTimestamp(row.created_at) || !requiredTimestamp(row.accepted_at)) {
        return yield* Result.err(
          new RequestDeliveryCodecFailure({
            message: "Persisted accepted request delivery has invalid timestamps",
          }),
        );
      }
      const work = yield* decodeJson(
        row.accepted_work_json ?? "null",
        acceptedWorkCodec,
        "acceptedWork",
      );
      const inputReferences = yield* decodeJson(
        row.input_references_json ?? "null",
        arrayCodec(blobRefCodec()),
        "inputReferences",
      );
      const publication = yield* publicationFromRow(row);
      return Result.ok<AcceptedRequestDelivery<TWork>>({
        state: "accepted",
        requestDeliveryId: row.request_delivery_id,
        requestId: row.request_id,
        work,
        inputReferences,
        ...(publication ? { publication } : {}),
        createdAt: row.created_at,
        acceptedAt: row.accepted_at,
        ...(row.transport_committed_at === null
          ? {}
          : { transportCommittedAt: row.transport_committed_at }),
      });
    });
  }

  #decodeTerminal(
    row: RequestDeliveryRow,
  ): ResultType<TerminalRequestDelivery, RequestDeliveryCodecFailure> {
    return Result.gen(function* () {
      if (!requiredTimestamp(row.created_at) || !requiredTimestamp(row.terminal_at)) {
        return yield* Result.err(
          new RequestDeliveryCodecFailure({
            message: "Persisted terminal request delivery has invalid timestamps",
          }),
        );
      }
      const outcome = yield* decodeJson(
        row.terminal_outcome_json ?? "null",
        terminalOutcomeCodec,
        "terminalOutcome",
      );
      const inputCleanupPending = yield* decodeJson(
        row.input_cleanup_json ?? "null",
        arrayCodec(inputTargetCodec),
        "inputCleanup",
      );
      const publication = yield* publicationFromRow(row);
      return Result.ok<TerminalRequestDelivery>({
        state: "terminal",
        requestDeliveryId: row.request_delivery_id,
        requestId: row.request_id,
        outcome,
        ...(publication ? { publication } : {}),
        createdAt: row.created_at,
        ...(row.accepted_at === null ? {} : { acceptedAt: row.accepted_at }),
        terminalAt: row.terminal_at,
        transportCommitRequired: row.transport_commit_required === 1,
        ...(row.transport_committed_at === null
          ? {}
          : { transportCommittedAt: row.transport_committed_at }),
        inputCleanupPending,
        ...(row.final_replay_deadline === null
          ? {}
          : { finalReplayDeadline: row.final_replay_deadline }),
      });
    });
  }

  #decodeOutput(
    row: RequestOutputRow,
  ): ResultType<RequestOutputLifecycle<TOutputMetadata>, RequestDeliveryCodecFailure> {
    const outputMetadataCodec = this.#codecs.outputMetadata;
    return Result.gen(function* () {
      const target = yield* decodeJson(row.target_json, inputTargetCodec, "outputTarget");
      if (target.blob.objectId !== row.object_id) {
        return yield* Result.err(
          new RequestDeliveryCodecFailure({
            message: "Persisted output lifecycle object ID does not match its target",
          }),
        );
      }
      const metadata = yield* decodeJson(row.metadata_json, outputMetadataCodec, "outputMetadata");
      return Result.ok<RequestOutputLifecycle<TOutputMetadata>>({
        requestDeliveryId: row.request_delivery_id,
        requestId: row.request_id,
        target,
        metadata,
        createdAt: row.created_at,
        ...(row.delete_after === null ? {} : { deleteAfter: row.delete_after }),
      });
    });
  }
}
