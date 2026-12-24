import type { Database } from "bun:sqlite";

export const SQLITE_BUSY_TIMEOUT_MS = 10_000;

export function configureSqliteConnection(db: Database): void {
  db.run(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
  // In the default rollback journal, any open read blocks a commit, and each commit syncs four times.
  db.run("PRAGMA journal_mode = WAL");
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
