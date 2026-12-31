import { migratedWorkflowDb } from "./helpers/migrated-workflow-db";
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DurableWorkflowStore } from "../src/durable-workflow-store";
import { canonicalJsonSha256 } from "../src/workflow-definition";
import { type WorkflowRun, type WorkflowSurfaceBinding } from "../src/workflow-domain";
import {
  applyWorkflowSchemaMigrations,
  WorkflowBlobStorageMigrationRequired,
  WORKFLOW_BLOB_MIGRATION_COMMAND,
  WORKFLOW_MIGRATION_VERSIONS,
  WORKFLOW_SCHEMA_VERSION,
} from "../src/workflow-migrations";
import { workflowResolvedModelRequestSchema } from "../src/workflow-request-authority";
import { workflowSourceArtifactReferenceForTest } from "./workflow-test-blob-store";
import { operation, revision, run } from "./helpers/workflow-records";
import { pendingWait } from "./helpers/workflow-wait";

function emptyDbPath(label: string): string {
  return join(tmpdir(), `lilac-workflow-${label}-${crypto.randomUUID()}.sqlite`);
}
function dbPath(label: string): string {
  return migratedWorkflowDb(emptyDbPath(label));
}
function liveParentRun(id: string, parentRequestId: string): WorkflowRun {
  return {
    ...run(id),
    completionTarget: {
      kind: "live_parent",
      parentRequestId,
      parentSessionId: "session-1",
      parentRequestClient: "discord",
      parentToolCallId: `tool-${id}`,
      childRequestId: `child-${id}`,
      childSessionId: `child-session-${id}`,
      profile: "general",
      sessionName: `session-${id}`,
      depth: 1,
      reasoning: null,
      fallbackToSurface: true,
      fallbackProgressTarget: {
        platform: "discord",
        channelId: "session-1",
        replyToMessageId: null,
      },
      deferredDelivery: true,
    },
  };
}
function schemaVersion(file: string): number | undefined {
  using db = new Database(file, { readonly: true });
  return db
    .query<{ version: number }, []>(
      "SELECT MAX(version) AS version FROM workflow_schema_migrations",
    )
    .get()?.version;
}
describe("durable workflow store minimal dispatch schema", () => {
  it("keeps the reported schema version aligned with the latest migration", () => {
    const latestMigrationVersion = Math.max(...WORKFLOW_MIGRATION_VERSIONS);
    expect(WORKFLOW_SCHEMA_VERSION).toBe(latestMigrationVersion);
  });
  it("upgrades populated schema 26 online without rewriting workflow data", () => {
    const file = dbPath("v26-publication-upgrade");
    const original = new DurableWorkflowStore(file);
    const saved = original.createInvocation({ revision: revision(), run: run() }).unwrap();
    expect(saved.status).toBe("accepted");
    const originalRun = original.getRun("run-1").unwrap();
    const originalRevision = original.getRevision("revision-1").unwrap();
    const originalArtifact = original
      .getWorkflowArtifact(revision().snapshotArtifact.artifactId)
      .unwrap();
    original.close();
    const previous = new Database(file);
    previous.run("DROP TABLE workflow_artifact_publications");
    previous.run("DELETE FROM workflow_schema_migrations WHERE version = 27");
    previous.close();
    const upgraded = new DurableWorkflowStore(file);
    try {
      expect(upgraded.getRun("run-1").unwrap()).toEqual(originalRun);
      expect(upgraded.getRevision("revision-1").unwrap()).toEqual(originalRevision);
      expect(upgraded.getWorkflowArtifact(revision().snapshotArtifact.artifactId).unwrap()).toEqual(
        originalArtifact,
      );
      expect(upgraded.listWorkflowArtifactPublications().unwrap()).toEqual([]);
      expect(schemaVersion(file)).toBe(WORKFLOW_SCHEMA_VERSION);
    } finally {
      upgraded.close();
      rmSync(file, { force: true });
    }
  });

  it("keeps duplicate publication ownership until losing bytes are cleaned", () => {
    const file = dbPath("publication-winner");
    const first = new DurableWorkflowStore(file);
    const firstReference = workflowSourceArtifactReferenceForTest("shared source");
    const secondReference = {
      ...firstReference,
      blobRef: { ...firstReference.blobRef, objectId: `b1_${"b".repeat(32)}` },
    };
    expect(first.beginWorkflowArtifactPublication(firstReference, 10).status).toBe("ok");
    expect(first.beginWorkflowArtifactPublication(firstReference, 30).status).toBe("ok");
    first.close();
    const resumed = new DurableWorkflowStore(file);
    const concurrent = new DurableWorkflowStore(file);
    try {
      expect(concurrent.beginWorkflowArtifactPublication(secondReference, 20).status).toBe("ok");
      expect(resumed.listWorkflowArtifactPublications(1).unwrap()).toEqual([firstReference]);
      expect(concurrent.completeWorkflowArtifactPublication(secondReference, 20).unwrap()).toEqual(
        secondReference,
      );
      expect(resumed.completeWorkflowArtifactPublication(firstReference, 10).unwrap()).toEqual(
        secondReference,
      );
      expect(resumed.listWorkflowArtifactPublications().unwrap()).toEqual([firstReference]);
      expect(resumed.getWorkflowArtifact(firstReference.artifactId).unwrap()).toEqual(
        secondReference,
      );
      expect(resumed.removeWorkflowArtifactPublication(firstReference).status).toBe("ok");
      expect(resumed.removeWorkflowArtifactPublication(firstReference).status).toBe("ok");
      expect(concurrent.listWorkflowArtifactPublications().unwrap()).toEqual([]);
      expect(concurrent.completeWorkflowArtifactPublication(secondReference, 30).unwrap()).toEqual(
        secondReference,
      );
    } finally {
      concurrent.close();
      resumed.close();
      rmSync(file, { force: true });
    }
  });

  it("rejects absent and mismatched publication identities without discarding ownership", () => {
    const store = new DurableWorkflowStore(dbPath("publication-mismatch"));
    const reference = workflowSourceArtifactReferenceForTest("identity source");
    const mismatch = { ...reference, blobRef: { ...reference.blobRef, sha256: "c".repeat(64) } };
    try {
      expect(store.completeWorkflowArtifactPublication(reference, 10).status).toBe("error");
      expect(store.getWorkflowArtifact(reference.artifactId).unwrap()).toBeNull();
      expect(store.beginWorkflowArtifactPublication(reference, 10).status).toBe("ok");
      expect(store.beginWorkflowArtifactPublication(mismatch, 20).status).toBe("error");
      expect(store.completeWorkflowArtifactPublication(mismatch, 20).status).toBe("error");
      expect(store.removeWorkflowArtifactPublication(mismatch).status).toBe("error");
      expect(store.listWorkflowArtifactPublications().unwrap()).toEqual([reference]);
      expect(store.completeWorkflowArtifactPublication(reference, 10).unwrap()).toEqual(reference);
      expect(store.listWorkflowArtifactPublications().unwrap()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("rolls back canonical registration when intent removal fails", () => {
    const file = dbPath("publication-atomicity");
    const store = new DurableWorkflowStore(file);
    const raw = new Database(file);
    const reference = workflowSourceArtifactReferenceForTest("rollback source");
    try {
      expect(store.beginWorkflowArtifactPublication(reference, 10).status).toBe("ok");
      raw.run(`CREATE TRIGGER reject_publication_removal BEFORE DELETE ON workflow_artifact_publications
               BEGIN SELECT RAISE(ABORT, 'injected intent deletion failure'); END`);
      const failed = store.completeWorkflowArtifactPublication(reference, 10);
      expect(failed.status).toBe("error");
      if (failed.status === "error")
        expect(failed.error._tag).toBe("DurableWorkflowSqliteDriverFailure");
      expect(store.getWorkflowArtifact(reference.artifactId).unwrap()).toBeNull();
      expect(store.listWorkflowArtifactPublications().unwrap()).toEqual([reference]);
      raw.run("DROP TRIGGER reject_publication_removal");
      expect(store.completeWorkflowArtifactPublication(reference, 10).unwrap()).toEqual(reference);
      expect(store.listWorkflowArtifactPublications().unwrap()).toEqual([]);
    } finally {
      raw.close();
      store.close();
      rmSync(file, { force: true });
    }
  });

  it("decodes publication references before recovery or mutation", () => {
    const file = dbPath("publication-corruption");
    const store = new DurableWorkflowStore(file);
    const raw = new Database(file);
    const reference = workflowSourceArtifactReferenceForTest("corrupt source");
    try {
      expect(store.beginWorkflowArtifactPublication(reference, 10).status).toBe("ok");
      raw.run("UPDATE workflow_artifact_publications SET blob_ref_json = ?", [
        JSON.stringify({ ...reference.blobRef, byteLength: -1 }),
      ]);
      const listed = store.listWorkflowArtifactPublications();
      expect(listed.status).toBe("error");
      if (listed.status === "error") expect(listed.error._tag).toBe("CorruptPersistedFields");
      expect(store.completeWorkflowArtifactPublication(reference, 10).status).toBe("error");
      expect(store.removeWorkflowArtifactPublication(reference).status).toBe("error");
      expect(store.getWorkflowArtifact(reference.artifactId).unwrap()).toBeNull();
      expect(
        raw.query("SELECT COUNT(*) AS count FROM workflow_artifact_publications").get(),
      ).toEqual({ count: 1 });
    } finally {
      raw.close();
      store.close();
      rmSync(file, { force: true });
    }
  });

  it("opens a new database again after its first start runs out of disk space", () => {
    const db = new Database(":memory:");
    try {
      db.run("PRAGMA max_page_count = 20");
      expect(applyWorkflowSchemaMigrations(db).isErr()).toBe(true);
      db.run("PRAGMA max_page_count = 100000");
      expect(applyWorkflowSchemaMigrations(db).isOk()).toBe(true);
    } finally {
      db.close();
    }
  });
  for (const historicalVersion of [25, 26, 27, 28, 29, 30]) {
    it(`opens v${historicalVersion} online only after the blob migration baseline`, () => {
      const db = new Database(":memory:");
      try {
        const historical = applyWorkflowSchemaMigrations(
          db,
          () => historicalVersion,
          historicalVersion,
        );
        expect(historical.status).toBe("ok");
        const prefix = db
          .query<
            {
              version: number;
            },
            []
          >("SELECT version FROM workflow_schema_migrations ORDER BY version")
          .all();
        expect(prefix.map(({ version }) => version)).toEqual(
          WORKFLOW_MIGRATION_VERSIONS.filter((version) => version <= historicalVersion),
        );
        const upgraded = applyWorkflowSchemaMigrations(db, () => WORKFLOW_SCHEMA_VERSION);
        if (historicalVersion < 26) {
          expect(upgraded.status).toBe("error");
          if (upgraded.status === "error") {
            expect(upgraded.error).toBeInstanceOf(WorkflowBlobStorageMigrationRequired);
            expect(upgraded.error.message).toContain(WORKFLOW_BLOB_MIGRATION_COMMAND);
          }
        } else {
          expect(upgraded.status).toBe("ok");
        }
        const complete = db
          .query<
            {
              version: number;
            },
            []
          >("SELECT version FROM workflow_schema_migrations ORDER BY version")
          .all();
        expect(complete.map(({ version }) => version)).toEqual(
          historicalVersion < 26
            ? WORKFLOW_MIGRATION_VERSIONS.filter((version) => version <= historicalVersion)
            : [...WORKFLOW_MIGRATION_VERSIONS],
        );
      } finally {
        db.close();
      }
    });
  }
  it("finds the cards that an earlier version left behind the end of their run", () => {
    const file = emptyDbPath("cards-left-behind");
    const db = new Database(file);
    let store: DurableWorkflowStore | null = null;
    try {
      applyWorkflowSchemaMigrations(db);
      store = new DurableWorkflowStore(file);
      const cards = { behind: 30, shown: 31, running: null } as const;
      for (const [runId, changedAt] of Object.entries(cards)) {
        store.createInvocation({
          revision: revision(),
          run: { ...run(), runId },
        });
        store.upsertSurfaceBinding({
          runId,
          target: { platform: "discord", channelId: "channel", replyToMessageId: null },
          messageRef: { platform: "discord", channelId: "channel", messageId: `card-${runId}` },
          lastRenderedSha256: null,
          lastError: null,
          retryCount: 0,
          nextAttemptAt: null,
          permanentFailure: null,
          createdAt: 20,
          updatedAt: changedAt ?? 20,
        });
      }
      db.run(`DROP TRIGGER workflow_run_card_due;
        DELETE FROM workflow_schema_migrations WHERE version = 30`);
      for (const runId of ["behind", "shown"])
        store.transitionRun({ runId, from: "queued", to: "cancelled", now: 30 });

      expect(applyWorkflowSchemaMigrations(db).isOk()).toBe(true);
      const nextAttempts = Object.keys(cards).map(
        (runId) => store?.getSurfaceBinding(runId).unwrap()?.nextAttemptAt,
      );
      expect(nextAttempts).toEqual([0, null, null]);
    } finally {
      store?.close();
      db.close();
      rmSync(file, { force: true });
    }
  });

  it("marks the card with each change of the run, unless it waits for its next attempt", () => {
    const store = new DurableWorkflowStore(dbPath("card-due"));
    try {
      store.createInvocation({ revision: revision(), run: run() });
      const { runId } = run();
      const card: WorkflowSurfaceBinding = {
        runId,
        target: { platform: "discord", channelId: "channel", replyToMessageId: null },
        messageRef: { platform: "discord", channelId: "channel", messageId: "card" },
        lastRenderedSha256: null,
        lastError: null,
        retryCount: 0,
        nextAttemptAt: null,
        permanentFailure: null,
        createdAt: 20,
        updatedAt: 20,
      };
      const nextAttemptAt = () => store.getSurfaceBinding(runId).unwrap()?.nextAttemptAt;
      store.upsertSurfaceBinding(card);
      expect(store.tryClaimRun({ runId, claimerId: "engine", now: 20 })).not.toBeNull();
      expect(nextAttemptAt()).toBe(0);

      store.upsertSurfaceBinding({ ...card, retryCount: 1, nextAttemptAt: 1_000 });
      expect(store.transitionRun({ runId, from: "running", to: "failed", now: 20 })).toBe(true);
      expect(nextAttemptAt()).toBe(1_000);
    } finally {
      store.close();
    }
  });

  it("rejects workflow databases migrated by an unknown future runtime", () => {
    const file = emptyDbPath("future-schema");
    const db = new Database(file);
    const futureVersion = WORKFLOW_SCHEMA_VERSION + 1;
    try {
      applyWorkflowSchemaMigrations(db);
      db.run(
        "INSERT INTO workflow_schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
        [futureVersion, "future migration", 1],
      );
      const migrated = applyWorkflowSchemaMigrations(db);
      expect(migrated.status).toBe("error");
      if (migrated.status === "error") {
        expect(migrated.error).toMatchObject({
          _tag: "WorkflowMigrationFailed",
          message: `Workflow database migration ${futureVersion} is newer than this runtime`,
        });
      }
    } finally {
      db.close();
      rmSync(file, { force: true });
    }
  });
  it("fails a corrupt list row and emits only bounded redacted provenance", async () => {
    const file = dbPath("corrupt-list-row");
    const diagnostics: Array<{
      table: string;
      field: string;
      version: number;
      issueCode: string;
      recordId: string;
    }> = [];
    const store = new DurableWorkflowStore(file, {
      onPersistenceDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    const corruptor = new Database(file);
    try {
      store.createInvocation({ revision: revision(), run: run() });
      corruptor.run("UPDATE workflow_runs SET args_json = ? WHERE run_id = ?", [
        '{"secret":"must-not-appear"',
        "run-1",
      ]);
      const listed = store.listRuns();
      expect(listed.status).toBe("error");
      if (listed.status === "error") expect(listed.error._tag).toBe("MalformedSerialization");
      await Promise.resolve();
      expect(diagnostics).toEqual([
        {
          table: "workflow_runs",
          field: "args_json",
          version: WORKFLOW_SCHEMA_VERSION,
          issueCode: "malformed-json",
          recordId: "run-1",
        },
      ]);
      expect(JSON.stringify(diagnostics)).not.toContain("must-not-appear");
    } finally {
      corruptor.close();
      store.close();
      rmSync(file, { force: true });
    }
  });
  it("reads and cancels a run whose stored error text is longer than the limit", () => {
    const file = dbPath("overlong-error-text");
    const store = new DurableWorkflowStore(file);
    const raw = new Database(file);
    try {
      store.createInvocation({ revision: revision(), run: run() });
      raw.run("UPDATE workflow_runs SET terminal_detail = ? WHERE run_id = ?", [
        "x".repeat(40_000),
        "run-1",
      ]);

      expect(store.getRun("run-1").unwrap()?.terminalDetail).toBe("x".repeat(16_384));
      expect(store.listRuns().unwrap()).toHaveLength(1);
      expect(
        store.cancelRunAndChildren({ runId: "run-1", now: 20, detail: "y".repeat(40_000) }),
      ).toMatchObject({ state: "cancelled", terminalDetail: "y".repeat(16_384) });
    } finally {
      raw.close();
      store.close();
      rmSync(file, { force: true });
    }
  });
  it("stores error text within the limit so an older version can read it", () => {
    const file = dbPath("bounded-error-writes");
    const store = new DurableWorkflowStore(file);
    const raw = new Database(file);
    const long = "x".repeat(40_000);
    const progressTarget = {
      platform: "discord" as const,
      channelId: "channel-1",
      replyToMessageId: null,
    };
    try {
      store.createInvocation({ revision: revision(), run: { ...run(), progressTarget } });
      store.createRun({ ...run("run-2"), progressTarget });
      for (const runId of ["run-1", "run-2"]) {
        store.tryClaimRun({ runId, claimerId: "worker", now: 20 });
        store.createOperation(operation(runId, "active"), "worker");
      }
      store.createOperation(operation("run-1", "failing"), "worker");
      for (const [from, to] of [
        ["queued", "dispatched"],
        ["dispatched", "failed"],
      ] as const) {
        expect(
          store.transitionOperation({
            runId: "run-1",
            operationId: "failing",
            from,
            to,
            now: 21,
            error: long,
            runOwnerId: "worker",
          }),
        ).toBe(true);
      }
      expect(
        store.terminalizeRun({
          runId: "run-1",
          from: "running",
          to: "failed",
          ownerId: "worker",
          now: 22,
          detail: long,
          result: null,
          resultArtifact: null,
        }),
      ).toBe(true);
      store.cancelRunAndChildren({ runId: "run-2", now: 22, detail: long });
      store.upsertSurfaceBinding({
        runId: "run-1",
        target: progressTarget,
        messageRef: null,
        lastRenderedSha256: null,
        lastError: long,
        retryCount: 0,
        nextAttemptAt: null,
        permanentFailure: {
          operation: "send",
          reason: "invalid-input",
          configurationRevision: "test-config",
          message: long,
          failedAt: 22,
        },
        createdAt: 10,
        updatedAt: 22,
      });

      expect(
        raw
          .query<{ field: string; length: number }, []>(
            `SELECT run_id || ' terminal_detail' AS field, length(terminal_detail) AS length
               FROM workflow_runs
             UNION ALL SELECT run_id || ' ' || operation_id || ' error', length(error)
               FROM workflow_operations
             UNION ALL SELECT 'last_error', length(last_error) FROM workflow_surface_bindings
             UNION ALL SELECT 'permanent failure',
               length(json_extract(permanent_failure_json, '$.message'))
               FROM workflow_surface_bindings
             ORDER BY field`,
          )
          .all(),
      ).toEqual(
        [
          "last_error",
          "permanent failure",
          "run-1 active error",
          "run-1 failing error",
          "run-1 terminal_detail",
          "run-2 active error",
          "run-2 terminal_detail",
        ].map((field) => ({ field, length: 16_384 })),
      );
    } finally {
      raw.close();
      store.close();
      rmSync(file, { force: true });
    }
  });
  it("bounds reconciliation to active runs and terminal runs missing bindings", () => {
    const file = dbPath("active-progress-targets");
    const store = new DurableWorkflowStore(file);
    const progressTarget = {
      platform: "discord" as const,
      channelId: "channel-1",
      replyToMessageId: null,
    };
    try {
      const rev = revision();
      store.createInvocation({
        revision: rev,
        run: { ...run("active-a"), progressTarget, updatedAt: 11 },
      });
      store.createRun({ ...run("active-b"), progressTarget, updatedAt: 12 });
      store.createRun({ ...run("terminal"), progressTarget, updatedAt: 9 });
      store.createRun({ ...run("without-target"), updatedAt: 8 });
      expect(
        store.transitionRun({
          runId: "terminal",
          from: "queued",
          to: "cancelled",
          now: 13,
        }),
      ).toBe(true);
      expect(
        store
          .listRunsNeedingProjectionReconciliation({ limit: 1 })
          .unwrap()
          .map((item) => item.runId),
      ).toEqual(["active-a"]);
      expect(
        store
          .listRunsNeedingProjectionReconciliation()
          .unwrap()
          .map((item) => item.runId),
      ).toEqual(["active-a", "active-b", "terminal"]);
      const reconciledWithNewerBinding = (
        permanentFailure: WorkflowSurfaceBinding["permanentFailure"],
      ) => {
        store.upsertSurfaceBinding({
          runId: "terminal",
          target: progressTarget,
          messageRef: null,
          lastRenderedSha256: null,
          lastError: null,
          retryCount: 0,
          nextAttemptAt: null,
          permanentFailure,
          createdAt: 10,
          updatedAt: 14,
        });
        return store
          .listRunsNeedingProjectionReconciliation()
          .unwrap()
          .map((item) => item.runId);
      };
      expect(reconciledWithNewerBinding(null)).toEqual(["active-a", "active-b"]);
      expect(
        reconciledWithNewerBinding({
          operation: "edit",
          reason: "unsupported",
          configurationRevision: "configuration-1",
          message: "terminal edit unsupported",
          failedAt: 14,
        }),
      ).toEqual(["active-a", "active-b", "terminal"]);
    } finally {
      store.close();
      rmSync(file, { force: true });
    }
  });
  it("rolls back a binding upsert when action revocation fails", () => {
    const file = dbPath("binding-action-revocation-rollback");
    const target = {
      platform: "discord" as const,
      channelId: "channel-1",
      replyToMessageId: null,
    };
    const originalBinding = {
      runId: "run-1",
      target,
      messageRef: null,
      lastRenderedSha256: null,
      lastError: null,
      retryCount: 0,
      nextAttemptAt: null,
      permanentFailure: null,
      createdAt: 10,
      updatedAt: 10,
    };
    const store = new DurableWorkflowStore(file);
    try {
      store.createInvocation({
        revision: revision(),
        run: { ...run(), progressTarget: target },
      });
      store.upsertSurfaceBinding(originalBinding);
      store.createSurfaceAction({
        actionId: "action-1",
        tokenSha256: "e".repeat(64),
        runId: "run-1",
        kind: "pause",
        expectedPlatform: "discord",
        expectedUserId: "user-1",
        expectedMessageRef: null,
        expiresAt: 100,
        consumedAt: null,
        consumedByPlatform: null,
        consumedByUserId: null,
        createdAt: 10,
      });
      const faultDb = new Database(file);
      try {
        faultDb.run(`CREATE TRIGGER fail_workflow_surface_action_expiry
          BEFORE UPDATE OF expires_at ON workflow_surface_actions
          BEGIN
            SELECT RAISE(ABORT, 'injected action expiry failure');
          END`);
      } finally {
        faultDb.close();
      }

      expect(() =>
        store.commitSurfaceBindingWithActionRevocation(
          { ...originalBinding, lastError: "must roll back", updatedAt: 20 },
          20,
        ),
      ).toThrow("Durable workflow SQLite operation failed");
      expect(store.getSurfaceBinding("run-1").unwrap()).toEqual(originalBinding);
      expect(store.getSurfaceActionByTokenSha256("e".repeat(64)).unwrap()?.expiresAt).toBe(100);
    } finally {
      store.close();
      rmSync(file, { force: true });
    }
  });
  it("creates and claims queued invocations in a new database", () => {
    const file = emptyDbPath("minimal-dispatch");
    const store = new DurableWorkflowStore(file);
    try {
      const created = store.createInvocation({ revision: revision(), run: run() });
      expect(created).toMatchObject({
        status: "ok",
        value: { status: "accepted", run: { state: "queued" } },
      });
      expect(store.tryClaimRun({ runId: "run-1", claimerId: "worker-1", now: 20 })?.state).toBe(
        "running",
      );
      expect(schemaVersion(file)).toBe(WORKFLOW_SCHEMA_VERSION);
    } finally {
      store.close();
      rmSync(file, { force: true });
    }
  });
  it("atomically orphans unreachable live-parent runs while retaining reachable chains", () => {
    const file = dbPath("live-parent-orphans");
    const store = new DurableWorkflowStore(file);
    try {
      store.createRevision(revision());
      expect(store.createRun(liveParentRun("reachable", "root-parent"))).toBe(true);
      expect(store.createRun(liveParentRun("nested", "workflow-request"))).toBe(true);
      expect(store.createRun(liveParentRun("active-orphan", "missing-parent"))).toBe(true);
      expect(store.createRun(liveParentRun("terminal-orphan", "missing-parent"))).toBe(true);
      expect(
        store.tryClaimRun({ runId: "reachable", claimerId: "worker", now: 20 }),
      ).not.toBeNull();
      expect(
        store.createOperation(
          {
            ...operation("reachable", "agent-op"),
            state: "running",
            requestId: "workflow-request",
          },
          "worker",
        ),
      ).toBe(true);
      expect(
        store.transitionRun({
          runId: "terminal-orphan",
          from: "queued",
          to: "running",
          now: 21,
        }),
      ).toBe(true);
      expect(
        store.transitionRun({
          runId: "terminal-orphan",
          from: "running",
          to: "succeeded",
          now: 22,
          result: "completed without a parent",
        }),
      ).toBe(true);
      const orphaned = store.reconcileOrphanedLiveParentRuns({
        resolvableParentRequestIds: ["root-parent"],
        now: 30,
        detail: "parent request unavailable",
      });
      expect(orphaned.map((entry) => entry.run.runId)).toEqual([
        "active-orphan",
        "terminal-orphan",
      ]);
      expect(store.getRun("reachable").unwrap()?.state).toBe("running");
      expect(store.getRun("nested").unwrap()?.state).toBe("queued");
      expect(store.getRun("active-orphan").unwrap()).toMatchObject({
        state: "cancelled",
        terminalDetail: "parent request unavailable",
      });
      expect(store.getRun("terminal-orphan").unwrap()).toMatchObject({
        state: "succeeded",
        result: "completed without a parent",
      });
      expect(store.getLiveParentDeliveryState("reachable")).toBe("pending");
      expect(store.getLiveParentDeliveryState("nested")).toBe("pending");
      expect(store.getLiveParentDeliveryState("active-orphan")).toBe("orphaned");
      expect(store.getLiveParentDeliveryState("terminal-orphan")).toBe("orphaned");
      expect(
        store.reconcileOrphanedLiveParentRuns({
          resolvableParentRequestIds: ["root-parent"],
          now: 31,
          detail: "parent request unavailable",
        }),
      ).toEqual([]);
    } finally {
      store.close();
      rmSync(file, { force: true });
    }
  });
  it("atomically enforces the global active-run cap and admits after terminalization", () => {
    const file = dbPath("active-run-cap");
    const store = new DurableWorkflowStore(file);
    const rejectedRevision = {
      ...revision("revision-rejected"),
      normalizedPath: "rejected.js",
    };
    try {
      expect(
        store.createInvocation({
          revision: revision("revision-active"),
          run: run("run-active", "revision-active"),
          maxActiveRuns: 1,
        }),
      ).toMatchObject({ status: "ok", value: { status: "accepted" } });
      expect(store.countActiveRuns()).toBe(1);
      expect(
        store.createInvocation({
          revision: rejectedRevision,
          run: run("run-rejected", "revision-rejected"),
          maxActiveRuns: 1,
        }),
      ).toMatchObject({
        status: "ok",
        value: { status: "rejected_capacity", activeRuns: 1, limit: 1 },
      });
      expect(store.getRun("run-rejected").unwrap()).toBeNull();
      expect(store.getRevision("revision-rejected").unwrap()).toBeNull();
      expect(
        store.transitionRun({
          runId: "run-active",
          from: "queued",
          to: "cancelled",
          now: 20,
        }),
      ).toBe(true);
      expect(store.countActiveRuns()).toBe(0);
      expect(
        store.createInvocation({
          revision: rejectedRevision,
          run: run("run-rejected", "revision-rejected"),
          maxActiveRuns: 1,
        }),
      ).toMatchObject({
        status: "ok",
        value: { status: "accepted", run: { runId: "run-rejected" } },
      });
    } finally {
      store.close();
      rmSync(file, { force: true });
    }
  });
  it("reuses an idempotent invocation at capacity and rejects a new key without rows", () => {
    const file = dbPath("active-run-cap-idempotency");
    const store = new DurableWorkflowStore(file);
    const fingerprintSha256 = "f".repeat(64);
    try {
      const first = store.createInvocation({
        revision: revision("revision-first"),
        run: run("run-first", "revision-first"),
        idempotency: { key: "existing-key", fingerprintSha256 },
        maxActiveRuns: 1,
      });
      expect(first).toMatchObject({
        status: "ok",
        value: { status: "accepted", run: { runId: "run-first" } },
      });
      expect(
        store.createInvocation({
          revision: revision("revision-replay"),
          run: run("run-replay", "revision-replay"),
          idempotency: { key: "existing-key", fingerprintSha256 },
          maxActiveRuns: 1,
        }),
      ).toMatchObject({
        status: "ok",
        value: { status: "accepted", run: { runId: "run-first" } },
      });
      expect(
        store.createInvocation({
          revision: revision("revision-new"),
          run: run("run-new", "revision-new"),
          idempotency: { key: "new-key", fingerprintSha256: "e".repeat(64) },
          maxActiveRuns: 1,
        }),
      ).toMatchObject({
        status: "ok",
        value: { status: "rejected_capacity", activeRuns: 1, limit: 1 },
      });
      expect(store.getRun("run-replay").unwrap()).toBeNull();
      expect(store.getRun("run-new").unwrap()).toBeNull();
      expect(store.getRevision("revision-replay").unwrap()).toBeNull();
      expect(store.getRevision("revision-new").unwrap()).toBeNull();
    } finally {
      store.close();
    }
    const db = new Database(file);
    try {
      expect(
        db
          .query<
            {
              count: number;
            },
            []
          >("SELECT COUNT(*) AS count FROM workflow_invocation_receipts")
          .get()?.count,
      ).toBe(1);
    } finally {
      db.close();
      rmSync(file, { force: true });
    }
  });
  it("expires only the dispatch that the caller owns", () => {
    const file = dbPath("expire-dispatch-epoch");
    const store = new DurableWorkflowStore(file);
    const owner = { requestId: "agent-request", ownerId: "runner-1" };
    const oldEpoch = "a".repeat(32);
    const liveEpoch = "b".repeat(32);
    try {
      store.createInvocation({ revision: revision(), run: run() });
      store.tryClaimRun({ runId: "run-1", claimerId: "worker-1", now: 20 });
      store.createOperation(operation("run-1", "operation-1"), "worker-1");
      const dispatch = (dispatchEpoch: string) =>
        store.authorizeAgentDispatch({
          requestId: "agent-request",
          runId: "run-1",
          operationId: "operation-1",
          runOwnerId: "worker-1",
          sessionId: "workflow:run-1:operation-1",
          platform: "unknown",
          policy: {
            runId: "run-1",
            operationId: "operation-1",
            dispatchEpoch,
            profile: "general",
            model: null,
            reasoning: null,
            resolvedModelRequest: {
              spec: "provider/model-a",
              provider: "provider",
              modelId: "model-a",
              reasoningDisplay: "simple",
            },
            cwd: "/workspace",
            originSession: {
              requestId: "request-1",
              sessionId: "session-1",
              client: "discord",
              userId: "user-1",
            },
          },
          now: 21,
          staleOwnerBefore: 21,
        });
      expect(dispatch(oldEpoch)).not.toBeNull();
      expect(dispatch(liveEpoch)).not.toBeNull();
      expect(store.claimWorkflowRequest({ ...owner, dispatchEpoch: liveEpoch, now: 22 })).toBe(
        true,
      );

      expect(
        store.expireWorkflowRequest("agent-request", 23, {
          ownerId: "runner-1",
          dispatchEpoch: oldEpoch,
        }),
      ).toBe(false);
      expect(store.getActiveWorkflowRequestDispatchEpoch("agent-request")).toBe(liveEpoch);
      expect(
        store.expireWorkflowRequest("agent-request", 24, {
          ownerId: "runner-1",
          dispatchEpoch: liveEpoch,
        }),
      ).toBe(true);
      expect(store.getActiveWorkflowRequestDispatchEpoch("agent-request")).toBeNull();
    } finally {
      store.close();
      rmSync(file, { force: true });
    }
  });
  it("ignores fallbacks but pins every head field across dispatch epochs", () => {
    const file = dbPath("resolved-model-pinning");
    const store = new DurableWorkflowStore(file);
    try {
      store.createInvocation({ revision: revision(), run: run() });
      store.tryClaimRun({ runId: "run-1", claimerId: "worker-1", now: 20 });
      store.createOperation(operation("run-1", "operation-1"), "worker-1");
      const policy = {
        runId: "run-1",
        operationId: "operation-1",
        dispatchEpoch: "a".repeat(32),
        profile: "general" as const,
        model: null,
        reasoning: null,
        resolvedModelRequest: {
          spec: "provider/model-a",
          provider: "provider",
          modelId: "model-a",
          reasoningDisplay: "simple" as const,
          fallbacks: [
            {
              spec: "provider/fallback-a",
              provider: "provider",
              modelId: "fallback-a",
              reasoningDisplay: "simple" as const,
            },
          ],
        },
        cwd: "/workspace",
        originSession: {
          requestId: "request-1",
          sessionId: "session-1",
          client: "discord" as const,
          userId: "user-1",
        },
      };
      expect(
        store.authorizeAgentDispatch({
          requestId: "agent-request",
          runId: "run-1",
          operationId: "operation-1",
          runOwnerId: "worker-1",
          sessionId: "workflow:run-1:operation-1",
          platform: "unknown",
          policy,
          now: 21,
          staleOwnerBefore: 21,
        }),
      ).toMatchObject({ state: "dispatched" });
      expect(JSON.stringify(store.getWorkflowRequestDispatchPolicy("agent-request").unwrap())).toBe(
        JSON.stringify(policy),
      );
      const refreshedFallbackPolicy = {
        ...policy,
        dispatchEpoch: "b".repeat(32),
        resolvedModelRequest: {
          ...policy.resolvedModelRequest,
          fallbacks: [
            {
              spec: "provider/fallback-b",
              provider: "provider",
              modelId: "fallback-b",
              reasoning: "high" as const,
              reasoningDisplay: "detailed" as const,
            },
          ],
        },
      };
      expect(
        store.authorizeAgentDispatch({
          requestId: "agent-request",
          runId: "run-1",
          operationId: "operation-1",
          runOwnerId: "worker-1",
          sessionId: "workflow:run-1:operation-1",
          platform: "unknown",
          policy: refreshedFallbackPolicy,
          now: 22,
          staleOwnerBefore: 22,
        }),
      ).toMatchObject({ state: "dispatched" });
      expect(JSON.stringify(store.getWorkflowRequestDispatchPolicy("agent-request").unwrap())).toBe(
        JSON.stringify(refreshedFallbackPolicy),
      );
      expect(
        store.authorizeAgentDispatch({
          requestId: "agent-request",
          runId: "run-1",
          operationId: "operation-1",
          runOwnerId: "worker-1",
          sessionId: "workflow:run-1:operation-1",
          platform: "unknown",
          policy: {
            ...refreshedFallbackPolicy,
            dispatchEpoch: "c".repeat(32),
            resolvedModelRequest: {
              ...refreshedFallbackPolicy.resolvedModelRequest,
              spec: "provider/model-b",
              modelId: "model-b",
            },
          },
          now: 23,
          staleOwnerBefore: 23,
        }),
      ).toBeNull();
      expect(JSON.stringify(store.getWorkflowRequestDispatchPolicy("agent-request").unwrap())).toBe(
        JSON.stringify(refreshedFallbackPolicy),
      );
    } finally {
      store.close();
      rmSync(file, { force: true });
    }
  });
  it("binds stable named continuation authority to the durable completion target", () => {
    const file = dbPath("stable-named-policy");
    const store = new DurableWorkflowStore(file);
    try {
      const childSessionId = "sub:parent-session:named:generated";
      const namedRun: WorkflowRun = {
        ...run(),
        completionTarget: {
          kind: "live_parent",
          parentRequestId: "parent-request",
          parentSessionId: "parent-session",
          parentRequestClient: "discord",
          parentToolCallId: "parent-tool",
          childRequestId: "child-request",
          childSessionId,
          profile: "general",
          sessionName: "generated",
          stableNamedContinuation: true,
          depth: 1,
          reasoning: null,
          fallbackToSurface: false,
          fallbackProgressTarget: null,
          deferredDelivery: true,
        },
      };
      store.createInvocation({ revision: revision(), run: namedRun });
      store.tryClaimRun({ runId: "run-1", claimerId: "worker-1", now: 20 });
      store.createOperation(operation("run-1", "operation-1"), "worker-1");
      const policy = {
        runId: "run-1",
        operationId: "operation-1",
        dispatchEpoch: "a".repeat(32),
        profile: "general" as const,
        model: null,
        reasoning: null,
        resolvedModelRequest: {
          spec: "provider/model-a",
          provider: "provider",
          modelId: "model-a",
          reasoningDisplay: "simple" as const,
        },
        cwd: "/workspace",
        originSession: {
          requestId: namedRun.origin.requestId,
          sessionId: namedRun.origin.sessionId,
          client: namedRun.origin.client,
          userId: namedRun.origin.userId,
        },
      };
      const authorize = (stableNamedContinuation?: {
        sessionId: string;
        requestClient: "discord" | "github";
      }) =>
        store.authorizeAgentDispatch({
          requestId: "agent-request",
          runId: "run-1",
          operationId: "operation-1",
          runOwnerId: "worker-1",
          sessionId: childSessionId,
          platform: "unknown",
          policy: { ...policy, stableNamedContinuation },
          now: 21,
          staleOwnerBefore: 21,
        });
      expect(authorize()).toBeNull();
      expect(
        authorize({
          sessionId: childSessionId,
          requestClient: "github",
        }),
      ).toBeNull();
      expect(
        authorize({
          sessionId: childSessionId,
          requestClient: "discord",
        }),
      ).toMatchObject({ state: "dispatched" });
    } finally {
      store.close();
      rmSync(file, { force: true });
    }
  });
  it("decodes legacy and flat fallback model requests but rejects recursive fallbacks", () => {
    const legacy = {
      spec: "provider/model-a",
      provider: "provider",
      modelId: "model-a",
      reasoningDisplay: "simple" as const,
    };
    expect(workflowResolvedModelRequestSchema.parse(legacy)).toEqual(legacy);
    expect(
      workflowResolvedModelRequestSchema.parse({
        ...legacy,
        fallbacks: [
          {
            ...legacy,
            reasoning: "high",
            reasoningDisplay: "detailed",
          },
        ],
      }),
    ).toEqual({
      ...legacy,
      fallbacks: [{ ...legacy, reasoning: "high", reasoningDisplay: "detailed" }],
    });
    expect(
      workflowResolvedModelRequestSchema.safeParse({
        ...legacy,
        fallbacks: [{ ...legacy, fallbacks: [] }],
      }).success,
    ).toBe(false);
    expect(
      workflowResolvedModelRequestSchema.safeParse({
        ...legacy,
        openaiServerCompaction: false,
      }).success,
    ).toBe(false);
    expect(
      workflowResolvedModelRequestSchema.safeParse({
        ...legacy,
        provider: "anthropic",
        spec: "anthropic/claude-test",
        modelId: "claude-test",
        openaiServerCompaction: true,
      }).success,
    ).toBe(false);
  });
});

it("lists bounded subagent pages for only the requested parent session, including terminal runs", () => {
  const store = new DurableWorkflowStore(dbPath("subagent-pages"));
  try {
    store.createRevision(revision());
    for (let index = 0; index < 103; index++) {
      const child = liveParentRun(`child-${String(index).padStart(3, "0")}`, "parent-request");
      child.createdAt = 10 + index;
      if (index === 102) child.completionTarget = { kind: "detached" };
      if (index === 101) child.state = "succeeded";
      expect(store.createRun(child)).toBe(true);
    }
    const first = store.listSubagentRuns("session-1").unwrap();
    expect(first).toHaveLength(101);
    expect(first[0]?.runId).toBe("child-101");
    expect(first[0]?.state).toBe("succeeded");
    expect(
      store
        .listSubagentRuns("session-1", 100)
        .unwrap()
        .map((item) => item.runId),
    ).toEqual(["child-001", "child-000"]);
    expect(store.listSubagentRuns("other-session").unwrap()).toEqual([]);
  } finally {
    store.close();
  }
});

it("walks only descendants of the requested roots, including cycles and scripted delegates", () => {
  const store = new DurableWorkflowStore(":memory:");
  try {
    store.createRevision(revision());
    store.createRun({ ...run("script"), state: "running", claimedBy: "worker" });
    expect(
      store.createOperation({ ...operation("script", "step"), requestId: "scripted" }, "worker"),
    ).toBe(true);
    function child(id: string, parent: string, session: string, request = "direct") {
      const row = liveParentRun(id, request);
      if (row.completionTarget.kind !== "live_parent") throw new Error("Expected live parent");
      row.completionTarget = {
        ...row.completionTarget,
        parentSessionId: parent,
        childSessionId: session,
      };
      expect(store.createRun(row)).toBe(true);
    }
    child("child", "session-1", "a");
    child("nested", "a", "b");
    child("follow-up", "a", "b");
    child("cycle", "b", "a");
    child("agent", "other", "c", "scripted");
    child("grandchild", "c", "d");
    child("unrelated", "other", "e");
    const ids = (throughWorkflows: boolean) =>
      store
        .listSubagentRuns("session-1", 0, { throughWorkflows })
        .unwrap()
        .map((row) => row.runId);
    expect(ids(false)).toEqual(["nested", "follow-up", "cycle", "child"]);
    expect(ids(true)).toEqual(["nested", "grandchild", "follow-up", "cycle", "child", "agent"]);
    expect(store.listSubagentFollowUps("session-1", ["follow-up", "unrelated"]).unwrap()).toEqual(
      new Map([["follow-up", { firstRunId: "nested", previousRunId: "nested" }]]),
    );
  } finally {
    store.close();
  }
});

it("reports malformed completion targets when reading subagent trees", () => {
  const file = dbPath("malformed-subagent");
  const store = new DurableWorkflowStore(file);
  try {
    store.createRevision(revision());
    store.createRun(liveParentRun("child", "request"));
    store.createRun(run("other"));
    using db = new Database(file);
    db.run("UPDATE workflow_runs SET completion_target_json='{' WHERE run_id='other'");
    for (const result of [
      store.listSubagentRuns("session-1"),
      store.listSubagentFollowUps("session-1", ["child"]),
    ]) {
      expect(result.status).toBe("error");
      if (result.status === "error")
        expect(result.error._tag).toBe("DurableWorkflowSqliteDriverFailure");
    }
  } finally {
    store.close();
    rmSync(file, { force: true });
  }
});

it("maps follow-up subagent runs to the first and previous runs of their child session", () => {
  const store = new DurableWorkflowStore(dbPath("subagent-sessions"));
  try {
    store.createRevision(revision());
    const session = (id: string, childSessionId: string, createdAt: number) => {
      const child = liveParentRun(id, "parent-request");
      child.createdAt = createdAt;
      if (child.completionTarget.kind === "live_parent")
        child.completionTarget = { ...child.completionTarget, childSessionId };
      expect(store.createRun(child)).toBe(true);
    };
    session("first", "child-a", 10);
    session("other", "child-b", 11);
    session("second", "child-a", 12);
    session("third", "child-a", 13);
    expect(
      store.listSubagentFollowUps("session-1", ["first", "other", "third", "second"]).unwrap(),
    ).toEqual(
      new Map([
        ["second", { firstRunId: "first", previousRunId: "first" }],
        ["third", { firstRunId: "first", previousRunId: "second" }],
      ]),
    );
    expect(store.listSubagentFollowUps("session-1", ["first"]).unwrap()).toEqual(new Map());
  } finally {
    store.close();
  }
});

it("orders same-millisecond follow-ups by registration, not run ID", () => {
  const store = new DurableWorkflowStore(dbPath("subagent-follow-ups"));
  try {
    store.createRevision(revision());
    const sessions = [
      ["z-first", "child-a"],
      ["m-lone", "child-b"],
      ["a-second", "child-a"],
      ["b-third", "child-a"],
    ] as const;
    for (const [id, childSessionId] of sessions) {
      const child = liveParentRun(id, "parent-request");
      child.createdAt = 10;
      if (child.completionTarget.kind === "live_parent")
        child.completionTarget = { ...child.completionTarget, childSessionId };
      expect(store.createRun(child)).toBe(true);
    }
    expect(
      store
        .listSubagentFollowUps(
          "session-1",
          sessions.map(([id]) => id),
        )
        .unwrap(),
    ).toEqual(
      new Map([
        ["a-second", { firstRunId: "z-first", previousRunId: "z-first" }],
        ["b-third", { firstRunId: "z-first", previousRunId: "a-second" }],
      ]),
    );
  } finally {
    store.close();
  }
});

describe("workflow audit recovery invariants", () => {
  it("enforces the revision agent budget in the insert and sums usage past a page", () => {
    const store = new DurableWorkflowStore(":memory:");
    const rev = revision();
    rev.resources.agents.maxTotal = 1001;
    store.createInvocation({ revision: rev, run: run() }).unwrap();
    store.tryClaimRun({ runId: "run-1", claimerId: "worker", now: 20 });
    for (let index = 0; index < 1001; index++) {
      expect(
        store.createOperation(
          {
            ...operation("run-1", `op-${index}`),
            usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
          },
          "worker",
        ),
      ).toBe(true);
    }
    expect(store.createOperation(operation("run-1", "excess"), "worker")).toBe(false);
    expect(store.aggregateUsage("run-1")).toEqual({
      inputTokens: 1001,
      outputTokens: 2002,
      totalTokens: 3003,
      agentCount: 1001,
      activeAgents: 0,
    });
    store.close();
  });

  it("lets a new process take over everything that the ended one had claimed", () => {
    const file = dbPath("ended-process");
    const store = new DurableWorkflowStore(file);
    const db = new Database(file);
    try {
      store.createInvocation({ revision: revision(), run: run() }).unwrap();
      store.tryClaimRun({ runId: "run-1", claimerId: "ended", now: 60_000 });
      for (const id of ["agent", "sleep"]) store.createOperation(operation("run-1", id), "ended");
      db.run(
        `INSERT INTO workflow_request_dispatches
         (request_id, run_id, operation_id, session_id, platform, policy_json, active, created_at, updated_at, dispatch_epoch)
         VALUES ('request', 'run-1', 'agent', 'session', 'discord', '{}', 1, 20, 20, 'epoch')`,
      );
      store.createWait(
        pendingWait({
          runId: "run-1",
          operationId: "sleep",
          match: { kind: "sleep" },
          dueAt: 30,
          createdAt: 20,
        }),
        "ended",
      );
      store.createTrigger({
        triggerId: "trigger-1",
        revisionId: "revision-1",
        state: "active",
        definition: { kind: "timestamp", at: 30 },
        args: {},
        argsSha256: canonicalJsonSha256({}),
        schedulingPolicy: { skipMissed: true, overlap: "coalesce" },
        origin: run().origin,
        completionTarget: { kind: "detached" },
        progressTarget: null,
        nextFireAt: 30,
        lastFireAt: null,
        lastRunId: null,
        claimedBy: null,
        claimedAt: null,
        createdAt: 20,
        updatedAt: 20,
      });
      const now = 60_001;
      const claimedBy = (process: string) => ({
        request: store.claimWorkflowRequest({
          requestId: "request",
          dispatchEpoch: "epoch",
          ownerId: process,
          now,
        }),
        wait:
          store.tryClaimWait({
            runId: "run-1",
            operationId: "sleep",
            claimerId: process,
            runOwnerId: process,
            now,
          }) !== null,
        trigger:
          store.tryClaimDueTrigger({ triggerId: "trigger-1", claimerId: process, now }) !== null,
        resolver: store.claimWorkflowWaitResolverLease({ ownerId: process, now, staleBefore: 0 }),
      });
      const all = { request: true, wait: true, trigger: true, resolver: true };
      const takesRun = () => store.tryClaimRun({ runId: "run-1", claimerId: "new", now }) !== null;

      expect(claimedBy("ended")).toEqual(all);
      expect(takesRun()).toBe(false);
      store.releaseClaimsOfEndedProcess();
      expect(takesRun()).toBe(true);
      expect(claimedBy("new")).toEqual(all);
    } finally {
      db.close();
      store.close();
      rmSync(file, { force: true });
    }
  });

  it("rolls back the operation when journaling its wait fails", () => {
    const file = dbPath("atomic-wait");
    const store = new DurableWorkflowStore(file);
    const db = new Database(file);
    try {
      store.createInvocation({ revision: revision(), run: run() }).unwrap();
      store.tryClaimRun({ runId: "run-1", claimerId: "worker", now: 20 });
      db.run(
        "CREATE TRIGGER reject_wait BEFORE INSERT ON workflow_waits BEGIN SELECT RAISE(ABORT, 'test failure'); END",
      );
      expect(() =>
        store.createOperationAndWait(
          { ...operation("run-1", "sleep"), kind: "wait" },
          pendingWait({
            runId: "run-1",
            operationId: "sleep",
            match: { kind: "sleep" },
            dueAt: 30,
            createdAt: 20,
          }),
          "worker",
        ),
      ).toThrow();
      expect(store.getOperation("run-1", "sleep").unwrap()).toBeNull();
    } finally {
      db.close();
      store.close();
      rmSync(file, { force: true });
    }
  });
});

it("uses claim, due-time and deadline indexes for maintenance scans", () => {
  const file = dbPath("maintenance-query-plans");
  const store = new DurableWorkflowStore(file);
  const db = new Database(file);
  try {
    const claim = db
      .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN SELECT * FROM workflow_runs
      WHERE state = 'running' AND claimed_at IS NOT NULL AND claimed_at <= 100
      ORDER BY claimed_at, run_id LIMIT 1000`)
      .all()
      .map((row) => row.detail)
      .join("\n");
    expect(claim).toContain("idx_workflow_runs_claim");
    const due = db
      .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN SELECT * FROM (
      SELECT workflow_waits.* FROM workflow_waits JOIN workflow_runs ON workflow_runs.run_id = workflow_waits.run_id
      WHERE workflow_waits.state IN ('pending', 'claimed') AND workflow_runs.state = 'running' AND due_at <= 100
      UNION
      SELECT workflow_waits.* FROM workflow_waits JOIN workflow_runs ON workflow_runs.run_id = workflow_waits.run_id
      WHERE workflow_waits.state IN ('pending', 'claimed') AND workflow_runs.state = 'running' AND deadline_at <= 100
      ) ORDER BY COALESCE(due_at, deadline_at), created_at LIMIT 1000`)
      .all()
      .map((row) => row.detail)
      .join("\n");
    expect(due).toContain("idx_workflow_waits_due");
    expect(due).toContain("idx_workflow_waits_deadline");
  } finally {
    db.close();
    store.close();
    rmSync(file, { force: true });
  }
});
