import { expect, test } from "bun:test";
import { SqliteAnswerStore } from "../src/answer-store";
import { createTestAnswers } from "./helpers/answer-store";

test("only acknowledge facts read by this conversation, even across restarts", () => {
  const { answers, database } = createTestAnswers();
  answers.recordDisruption("one", "job", "lost").unwrap();
  answers.recordDisruption("two", "job", "other").unwrap();
  const restarted = new SqliteAnswerStore(database);
  const first = restarted.pendingDisruptions("one").unwrap();
  expect(first).toEqual([{ key: "job", text: "lost" }]);
  restarted.recordDisruption("one", "reply", "uncertain").unwrap();
  restarted
    .acknowledgeDisruptions(
      "one",
      first.map((f) => f.key),
    )
    .unwrap();
  restarted.recordDisruption("one", "job", "lost").unwrap();
  expect(answers.pendingDisruptions("one").unwrap()).toEqual([{ key: "reply", text: "uncertain" }]);
  expect(answers.pendingDisruptions("two").unwrap()).toEqual([{ key: "job", text: "other" }]);
  database.close();
});
