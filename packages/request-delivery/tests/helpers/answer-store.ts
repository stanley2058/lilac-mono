import { Database } from "bun:sqlite";

import { SqliteAnswerStore } from "../../src/answer-store";

/** An answer store in memory, with functions that begin and end the runs of requests. */
export function createTestAnswers() {
  const database = new Database(":memory:");
  database.run(`
    CREATE TABLE request_delivery_records (
      request_delivery_id TEXT NOT NULL, request_id TEXT NOT NULL, state TEXT NOT NULL,
      created_at INTEGER NOT NULL, terminal_at INTEGER, terminal_outcome_json TEXT
    ) STRICT;
  `);
  const answers = new SqliteAnswerStore(database);
  const beginRun = (
    input: {
      requestId?: string;
      sessionId?: string;
      delivery?: string;
      recovers?: boolean;
      resumes?: boolean;
      now?: number;
    } = {},
  ) =>
    answers
      .beginRun({
        requestId: input.requestId ?? "request",
        platform: "discord",
        sessionId: input.sessionId ?? "channel",
        requestDeliveryId: input.delivery,
        recovers: input.recovers ?? false,
        resumes: input.resumes ?? false,
        now: input.now ?? Date.now(),
      })
      .unwrap();
  /** Replaces the only delivery of the request. */
  const setDelivery = (
    requestId: string,
    state: "accepted" | "terminal",
    outcome?: string,
    delivery = "one",
    now = Date.now(),
  ) => {
    database.run("DELETE FROM request_delivery_records WHERE request_id = ?", [requestId]);
    database.run("INSERT INTO request_delivery_records VALUES (?, ?, ?, 1, ?, ?)", [
      delivery,
      requestId,
      state,
      state === "terminal" ? now : null,
      outcome ? JSON.stringify({ kind: outcome }) : null,
    ]);
  };
  return { answers, beginRun, setDelivery, database };
}
