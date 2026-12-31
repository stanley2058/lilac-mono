import { SQLiteError, type Database } from "bun:sqlite";

import { Panic, Result, TaggedError, type Err, type Result as ResultType } from "better-result";

import { captureError } from "./error-capture";
import { adaptToolResultToHost } from "./tool-result-adapters";

export type PersistenceProvenance = "current" | "migrated" | "missing-defaulted";

export type DecodedPersistedValue<T> = {
  readonly value: T;
  readonly provenance: PersistenceProvenance;
};

export type PersistedDataIssueCode =
  | "unsupported-version"
  | "malformed-json"
  | "invalid-row-version"
  | "missing-required-field"
  | "invalid-row-field"
  | "invalid-string-array"
  | "mixed-string-array"
  | "invalid-aboutness"
  | "invalid-importance"
  | "invalid-transcript-row"
  | "invalid-transcript-messages"
  | "invalid-compaction-context"
  | "invalid-provider-state"
  | "invalid-surface-projection"
  | "invalid-lineage-manifest"
  | "digest-mismatch";

export type PersistedDataErrorContext = {
  readonly table: string;
  readonly field: string;
  readonly version: number;
  readonly issueCode: PersistedDataIssueCode;
  readonly recordId: string;
  readonly message: string;
};

export class UnsupportedVersion extends TaggedError(
  "UnsupportedVersion",
)<PersistedDataErrorContext> {}

export class MalformedSerialization extends TaggedError(
  "MalformedSerialization",
)<PersistedDataErrorContext> {}

export class CorruptPersistedFields extends TaggedError(
  "CorruptPersistedFields",
)<PersistedDataErrorContext> {}

export type PersistedDataError =
  | UnsupportedVersion
  | MalformedSerialization
  | CorruptPersistedFields;

export type BunSqliteDriverFailureClassifier<TDriverError extends Error> = (
  cause: Error,
) => TDriverError | undefined;

export type BunSqliteErrorClassification = {
  readonly code: string;
};

export function classifyBunSqliteError(cause: Error): BunSqliteErrorClassification | undefined {
  return Result.try({
    try: () => {
      if (!(cause instanceof SQLiteError)) return undefined;
      const code = cause.code;
      if (typeof code === "string") return { code };
      const errno = cause.errno;
      return typeof errno === "number" ? { code: `SQLITE_ERRNO_${errno}` } : undefined;
    },
    catch: () => undefined,
  }).match({ ok: (value) => value, err: () => undefined });
}

const TEMPORARY_SQLITE_FAILURE = /^SQLITE_(?:BUSY|LOCKED|FULL|IOERR|CANTOPEN|NOMEM|PROTOCOL)/u;

/** Whether the database could not do its work now, so that the same statement can succeed later. */
export function isTemporarySqliteFailure({ code }: BunSqliteErrorClassification): boolean {
  return TEMPORARY_SQLITE_FAILURE.test(code);
}

class BunSqliteRollbackSentinel<T, TOperationError> {
  readonly #result: Err<T, TOperationError>;

  constructor(result: Err<T, TOperationError>) {
    this.#result = result;
  }

  result(): Err<T, TOperationError> {
    return this.#result;
  }
}

function classifyBunSqliteDriverFailure<TDriverError extends Error>(
  cause: Error,
  classifyDriverFailure: BunSqliteDriverFailureClassifier<TDriverError>,
): TDriverError | undefined {
  return classifyDriverFailure(cause);
}

/** What SQLite answers a COMMIT that it could not write. Nothing of the transaction is stored then. */
const REFUSED_COMMITS: ReadonlySet<string> = new Set([
  "SQLITE_BUSY",
  "SQLITE_FULL",
  "SQLITE_IOERR_WRITE",
]);

/** A database that is still in the transaction has not rolled it back. */
function isCommitRolledBack(database: Database, cause: SQLiteError): boolean {
  const code = classifyBunSqliteError(cause)?.code;
  return code !== undefined && REFUSED_COMMITS.has(code) && !database.inTransaction;
}

/**
 * better-result wraps what a callback of `Result.gen`, `map` and the like throws in a Panic with one of
 * these messages. SQLite refuses a statement there as it does outside, so it must not end the process.
 */
function readWrappedDriverError(cause: unknown): SQLiteError | undefined {
  let root = cause;
  while (Panic.is(root) && root.message.endsWith(" threw")) root = root.cause;
  return root instanceof SQLiteError ? root : undefined;
}

/**
 * Captures only what the SQLite driver throws, also from inside a callback of a Result. Everything else is
 * thrown again.
 */
export function readBunSqlite<T>(
  read: () => Awaited<T>,
): ResultType<T, BunSqliteErrorClassification> {
  const captured = Result.try({ try: read, catch: (cause) => captureError(cause) });
  if (captured.isErr()) {
    const { cause } = captured.error;
    const refused = readWrappedDriverError(cause);
    const failure = refused && classifyBunSqliteError(refused);
    if (failure === undefined) return adaptToolResultToHost(Result.err(cause));
    return Result.err(failure);
  }
  return Result.ok(captured.value);
}

/**
 * Expected operation failures roll back through a private exception that never crosses this adapter
 * boundary.
 */
export function runBunSqliteTransaction<T, TOperationError, TDriverError extends Error>(
  database: Database,
  operation: () => ResultType<T, TOperationError>,
  classifyDriverFailure: BunSqliteDriverFailureClassifier<TDriverError>,
): ResultType<T, TOperationError | TDriverError> {
  let rollbackSentinel: BunSqliteRollbackSentinel<T, TOperationError> | undefined;
  let callbackCompleted = false;

  const transaction = Result.try({
    try: () => ({
      value: database
        .transaction((): T => {
          const result = operation();
          if (result.isErr()) {
            rollbackSentinel = new BunSqliteRollbackSentinel(result);
            throw rollbackSentinel;
          }

          callbackCompleted = true;
          return result.value;
        })
        .immediate(),
    }),
    catch: (cause) => ({ cause }),
  });
  if (transaction.isErr()) {
    const cause = transaction.error.cause;
    if (rollbackSentinel !== undefined && cause === rollbackSentinel) {
      return rollbackSentinel.result();
    }

    const panicObservation = Result.try({
      try: () => {
        if (Panic.is(cause)) throw cause;
      },
      catch: () => true,
    });
    if (panicObservation.isErr()) {
      const refused = readWrappedDriverError(cause);
      const failure = refused && classifyBunSqliteDriverFailure(refused, classifyDriverFailure);
      if (failure === undefined) throw cause;
      return Result.err(failure);
    }

    const isRolledBack = cause instanceof SQLiteError && isCommitRolledBack(database, cause);
    if (rollbackSentinel !== undefined || (callbackCompleted && !isRolledBack)) {
      throw new Panic({
        message: "Bun SQLite transaction finalization failed; atomicity is unknown",
        cause,
      });
    }

    const causeIsError = Result.try({
      try: () => cause instanceof Error,
      catch: () => false,
    }).match({
      ok: (value) => value,
      err: (value) => value,
    });
    if (!causeIsError) throw cause;
    if (!(cause instanceof Error)) throw cause;

    const driverFailure = classifyBunSqliteDriverFailure(cause, classifyDriverFailure);
    if (driverFailure !== undefined) return Result.err(driverFailure);
    throw cause;
  }
  return Result.ok(transaction.value.value);
}
