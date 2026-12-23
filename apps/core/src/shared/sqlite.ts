import type { Database } from "bun:sqlite";

export const SQLITE_BUSY_TIMEOUT_MS = 10_000;

export function configureSqliteConnection(db: Database): void {
  db.run(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
  // In the default rollback journal, any open read blocks a commit, and each commit syncs four times.
  db.run("PRAGMA journal_mode = WAL");
}

export function isSqliteBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const normalized = message.toLowerCase();
  return normalized.includes("sqlite_busy") || normalized.includes("database is locked");
}

// SQLite's trim() takes the characters to drop; these are the ones JavaScript's trim() drops.
export const SQL_WHITESPACE =
  "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";
