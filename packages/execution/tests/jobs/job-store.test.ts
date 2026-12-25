import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { JobOwner, JobRecord } from "../../src/jobs/job-domain";
import { SqliteJobStore } from "../../src/jobs/job-store";

describe("SqliteJobStore", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "lilac-job-store-"));
    dbPath = path.join(dir, "jobs.db");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function reserve(store: SqliteJobStore, owner: JobOwner): JobRecord {
    const reserved = store
      .reserve({
        jobId: `job_${owner.platform}`,
        launchKey: `${owner.requestId}:call`,
        owner,
        toolCallId: "call",
        mode: "await",
        label: "build",
        command: "bun test",
        cwd: "/srv",
        deadlineAt: Date.now() + 1_000,
      })
      .unwrap();
    if (reserved.kind !== "created") throw new Error(`unexpected ${reserved.kind}`);
    return reserved.job;
  }

  it("refuses the table of a release that knew only Discord and native jobs", () => {
    const older = new Database(dbPath, { create: true, strict: true });
    older.run(
      "CREATE TABLE background_jobs (platform TEXT NOT NULL CHECK (platform IN ('discord', 'native')))",
    );
    older.close();

    expect(() => new SqliteJobStore({ dbPath })).toThrow("See MIGRATIONS.md");
  });

  it("accepts heartbeat runs, whose request client is unknown", () => {
    const store = new SqliteJobStore({ dbPath });
    try {
      const job = reserve(store, {
        requestId: "heartbeat-request",
        requestDeliveryId: "delivery",
        sessionId: "__heartbeat__",
        platform: "unknown",
        userId: null,
        originMessageId: null,
        runProfile: "primary",
      });
      expect(job.platform).toBe("unknown");
    } finally {
      store.close();
    }
  });
});
