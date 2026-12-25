import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { CorruptPersistedFields } from "@stanley2058/lilac-utils/persistence";
import { Panic } from "better-result";

import { runThreadSummarizationWorkerOperation } from "../src/thread-summarization-worker";

describe("conversation thread summarization worker failures", () => {
  const run = (operation: () => void) =>
    runThreadSummarizationWorkerOperation(async () => operation());

  it("answers a database error and unreadable data as failed jobs", async () => {
    using db = new Database(":memory:");
    const failed = await run(() => db.run("SELECT * FROM missing"));
    expect(failed.isErr() && failed.error.message).toContain("SQLITE_ERROR");
    const unreadable = await run(() => {
      throw new CorruptPersistedFields({
        table: "native_records",
        field: "data_json",
        version: 1,
        recordId: "turn",
        issueCode: "invalid-row-field",
        message: "Native persisted record is invalid",
      });
    });
    expect(unreadable.isErr() && unreadable.error.message).toBe(
      "Native persisted record is invalid",
    );
  });

  it("keeps any other error a defect", async () => {
    const defect = run(() => {
      throw new TypeError("undefined is not a function");
    });
    await expect(defect).rejects.toBeInstanceOf(Panic);
  });
});
