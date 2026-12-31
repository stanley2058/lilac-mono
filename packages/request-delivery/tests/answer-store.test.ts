import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { SqliteAnswerStore } from "../src";

function createAnswers() {
  const database = new Database(":memory:");
  database.run(`
    CREATE TABLE request_delivery_records (request_id TEXT NOT NULL, state TEXT NOT NULL) STRICT;
  `);
  const answers = new SqliteAnswerStore(database);
  const beginRun = (input: {
    requestId?: string;
    delivery?: string;
    recovers?: boolean;
    now?: number;
  }) =>
    answers
      .beginRun({
        requestId: input.requestId ?? "request",
        platform: "discord",
        sessionId: "channel",
        requestDeliveryId: input.delivery,
        recovers: input.recovers ?? false,
        now: input.now ?? 1,
      })
      .unwrap();
  return { database, answers, beginRun };
}

describe("the runs of an answer", () => {
  test("a repeated or recovered run goes on with the answer, another delivery begins one", () => {
    const { answers, beginRun } = createAnswers();

    expect(beginRun({ delivery: "one" })).toEqual({ run: 1, firstRun: 1 });
    expect(beginRun({ delivery: "one" })).toEqual({ run: 2, firstRun: 1 });
    expect(beginRun({ delivery: "two" })).toEqual({ run: 3, firstRun: 3 });
    expect(beginRun({ recovers: true })).toEqual({ run: 4, firstRun: 3 });
    expect(beginRun({})).toEqual({ run: 5, firstRun: 5 });

    expect(answers.get("request").unwrap()).toMatchObject({ run: 5, firstRun: 5 });
    expect(answers.get("other").unwrap()).toBeNull();
  });

  test("keeps the runs of a request that has not ended", () => {
    const { database, answers, beginRun } = createAnswers();
    for (const requestId of ["ended", "open"]) beginRun({ requestId, now: 1 });
    beginRun({ requestId: "new", now: 5 });
    database.run(
      "INSERT INTO request_delivery_records VALUES ('ended', 'terminal'), ('open', 'accepted')",
    );

    expect(answers.deleteExpired({ startedBefore: 5 }).unwrap()).toBe(1);

    expect(answers.get("ended").unwrap()).toBeNull();
    expect(answers.get("open").unwrap()).not.toBeNull();
    expect(answers.get("new").unwrap()).not.toBeNull();
  });
});
