import type { Database } from "bun:sqlite";
import { Result, TaggedError, type Result as ResultType } from "better-result";

export const SQLITE_BUSY_TIMEOUT_MS = 10_000;

export function configureSqliteConnection(db: Database): void {
  db.run(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
  // In the default rollback journal, any open read blocks a commit, and each commit syncs four times.
  db.run("PRAGMA journal_mode = WAL");
}

export class StoredSchemaTooOld extends TaggedError("StoredSchemaTooOld")<{
  readonly message: string;
}> {}

export function storedSchemaTooOld(file: string): StoredSchemaTooOld {
  return new StoredSchemaTooOld({
    message:
      `${file} was written by a Lilac release from before 2026-11-30. Start release ` +
      "build-36f8bfddc577-46383573740-1 once with this data, then start this build. " +
      "See MIGRATIONS.md.",
  });
}

/** Finds a layout that only a release from before the oldest supported one could leave behind. */
export function requireSupportedTable(
  db: Database,
  input: { readonly file: string; readonly table: string; readonly definition: string },
): ResultType<void, StoredSchemaTooOld> {
  const table = db
    .query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type='table' AND name=?")
    .get(input.table);
  if (table?.sql.includes(input.definition)) return Result.ok(undefined);
  return Result.err(storedSchemaTooOld(input.file));
}

const INCREMENTAL_AUTO_VACUUM = 2;
const RECLAIMED_PAGES_PER_PASS = 2_000;
/** Kept in the file for new rows, so that it does not shrink and grow again. */
const RESERVED_FREE_PAGES = 2_000;

function readPragma(db: Database, name: "auto_vacuum" | "freelist_count"): number {
  return db.query<{ value: number }, []>(`SELECT ${name} AS value FROM pragma_${name}`).get()!
    .value;
}

/** An existing file takes the mode only through a full VACUUM, which cannot run in a transaction. */
export function enableIncrementalVacuum(db: Database): void {
  if (readPragma(db, "auto_vacuum") === INCREMENTAL_AUTO_VACUUM) return;
  db.run(`PRAGMA auto_vacuum = ${INCREMENTAL_AUTO_VACUUM}`);
  db.run("VACUUM");
  // VACUUM writes the whole database to the write-ahead log, which keeps its size until truncated.
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
}

export function reclaimFreePages(db: Database): void {
  const reclaimable = readPragma(db, "freelist_count") - RESERVED_FREE_PAGES;
  if (reclaimable <= 0) return;
  db.run(`PRAGMA incremental_vacuum(${Math.min(reclaimable, RECLAIMED_PAGES_PER_PASS)})`);
  // The file itself shrinks only when a checkpoint copies the log back to it.
  db.run("PRAGMA wal_checkpoint(PASSIVE)");
}

export function isSqliteBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const normalized = message.toLowerCase();
  return normalized.includes("sqlite_busy") || normalized.includes("database is locked");
}

// SQLite's trim() takes the characters to drop; these are the ones JavaScript's trim() drops.
export const SQL_WHITESPACE =
  "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";
