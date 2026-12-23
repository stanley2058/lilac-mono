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
