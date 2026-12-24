import { createRealCoreBusFixture, requireBusOk, withBusDeadline } from "../helpers/real-core-bus";
import { migratedWorkflowDb } from "../../../../packages/workflow/tests/helpers/migrated-workflow-db";
import { lilacEventTypes, type LilacMessageForTopic } from "@stanley2058/lilac-event-bus";
import {
  normalizeWorkflowResourcePolicy,
  workflowStoreValue,
} from "../../../../packages/workflow/tests/workflow-store-test-helpers";
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { Result } from "better-result";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import {
  canonicalJsonSha256,
  WORKFLOW_RUNTIME_VERSION,
} from "@stanley2058/lilac-workflow/workflow-definition";
import {
  type WorkflowOperation,
  type WorkflowRevision,
  type WorkflowRun,
  type WorkflowSurfaceBinding,
} from "@stanley2058/lilac-workflow/workflow-domain";
import {
  applyWorkflowBlobStorageSchema26Migration,
  applyWorkflowSchemaMigrations,
  WorkflowBlobStorageMigrationRequired,
  WORKFLOW_BLOB_MIGRATION_COMMAND,
  WORKFLOW_MIGRATION_VERSIONS,
  WORKFLOW_SCHEMA_VERSION,
} from "../../../../packages/workflow/src/workflow-migrations";
import { workflowResolvedModelRequestSchema } from "@stanley2058/lilac-workflow/workflow-request-authority";
import { workflowSourceArtifactReferenceForTest } from "../../../../packages/workflow/tests/workflow-test-blob-store";
import { createMemoryBlobStore } from "@stanley2058/lilac-blob-storage";
import { createLilacBus, type RawBus } from "@stanley2058/lilac-event-bus";
import { z } from "zod";
import { WorkflowEngine } from "@stanley2058/lilac-workflow/workflow-engine";
import { WorkflowWaitResolver } from "@stanley2058/lilac-workflow/workflow-wait-resolver";
import {
  RequestDeliveryCoordinator,
  SqliteRequestDeliveryStore,
  corePreparedRequestEnvelopeSchema,
  coreRequestDeliveryCodecs,
  createCoreRequestDeliveryAdmission,
  createDurableCoreRequestBus,
  createLilacBusRequestDeliveryPublisher,
  type CorePreparedRequestEnvelope,
} from "../../src/surface/bridge/request-delivery";
function emptyDbPath(label: string): string {
  return join(tmpdir(), `lilac-workflow-${label}-${crypto.randomUUID()}.sqlite`);
}
function dbPath(label: string): string {
  return migratedWorkflowDb(emptyDbPath(label));
}
/**
 * Stopping a consumer waits for a blocking read of up to 500 ms to end. A longer read is disconnected
 * instead, so those keep their own wait.
 */
function shortenIdleReads(raw: RawBus): void {
  const subscribe = raw.subscribe.bind(raw);
  raw.subscribe = (topic, options, ...rest) => {
    const waitMs = options.batch?.maxWaitMs ?? 1_000;
    const batch = { ...options.batch, maxWaitMs: waitMs > 500 ? waitMs : 10 };
    return subscribe(topic, { ...options, batch }, ...rest);
  };
}

function revision(id = "revision-1"): WorkflowRevision {
  const resources = normalizeWorkflowResourcePolicy({
    agents: { maxConcurrent: 2, maxTotal: 8 },
    maxNestingDepth: 4,
    operationIdleTimeoutMs: 10000,
    waits: ["reply", "sleep"],
  });
  const limits = {
    maxSourceBytes: 10000,
    maxInputBytes: 10000,
    maxOperationOutputBytes: 10000,
    maxResultBytes: 10000,
  };
  return {
    revisionId: id,
    canonicalProjectId: "project-1",
    canonicalWorkspaceRoot: "/workspace",
    scope: "project",
    normalizedPath: "audit.js",
    name: "audit",
    snapshotArtifact: workflowSourceArtifactReferenceForTest(`artifact-${id}`),
    sourceSha256: "a".repeat(64),
    inputSchemaSha256: "b".repeat(64),
    resourcePolicySha256: canonicalJsonSha256({ resources, limits }),
    metadata: { name: "audit", description: "Audit the project" },
    inputSchema: { type: "object", additionalProperties: false },
    resources,
    limits,
    runtimeVersion: WORKFLOW_RUNTIME_VERSION,
    createdAt: 10,
  };
}
function run(id = "run-1", revisionId = "revision-1"): WorkflowRun {
  return {
    runId: id,
    revisionId,
    state: "queued",
    inputSchemaSnapshot: { type: "object", additionalProperties: false },
    args: {},
    argsSha256: canonicalJsonSha256({}),
    origin: {
      requestId: "request-1",
      sessionId: "session-1",
      client: "discord",
      userId: "user-1",
      projectCwd: "/workspace",
    },
    completionTarget: { kind: "detached" },
    progressTarget: null,
    terminalDetail: null,
    result: null,
    resultArtifact: null,
    claimedBy: null,
    claimedAt: null,
    createdAt: 10,
    startedAt: null,
    updatedAt: 10,
    terminalAt: null,
  };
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
function operation(runId: string, operationId: string): WorkflowOperation {
  const input = { prompt: "inspect", options: { profile: "general", cwd: "/workspace" } };
  return {
    runId,
    operationId,
    callSiteId: `call-${operationId}`,
    parentOperationId: null,
    phase: null,
    label: null,
    kind: "agent",
    input,
    inputSha256: canonicalJsonSha256(input),
    state: "queued",
    attempt: 0,
    requestId: null,
    output: null,
    resultArtifact: null,
    error: null,
    usage: null,
    claimedBy: null,
    claimedAt: null,
    createdAt: 11,
    startedAt: null,
    updatedAt: 11,
    terminalAt: null,
  };
}
const schemaSnapshots = new Map<number, Uint8Array>();
/**
 * Each prefix extends the one before it, so the suite applies every historical migration once
 * instead of once per later version. v26 starts empty, because it refuses to migrate an older
 * database online.
 */
function databaseBefore(version: number): Database {
  const previous = WORKFLOW_MIGRATION_VERSIONS.filter((candidate) => candidate < version).at(-1);
  if (previous === undefined || version === 26) return new Database(":memory:");
  let snapshot = schemaSnapshots.get(previous);
  if (!snapshot) {
    const db = databaseBefore(previous);
    const applied = applyWorkflowSchemaMigrations(db, () => previous, previous);
    if (applied.isErr()) throw applied.error;
    snapshot = db.serialize();
    db.close();
    schemaSnapshots.set(previous, snapshot);
  }
  return Database.deserialize(snapshot);
}
function downgradeSchemaToV24(db: Database): void {
  db.run("ALTER TABLE workflow_surface_bindings DROP COLUMN permanent_failure_json");
  db.run("DELETE FROM workflow_schema_migrations WHERE version = 25");
}
describe("durable workflow store minimal dispatch schema", () => {
  it("keeps the reported schema version aligned with the latest migration", () => {
    const latestMigrationVersion = Math.max(...WORKFLOW_MIGRATION_VERSIONS);
    expect(WORKFLOW_SCHEMA_VERSION).toBe(latestMigrationVersion);
  });
  it("upgrades populated schema 26 online without rewriting workflow data", () => {
    const file = dbPath("v26-publication-upgrade");
    const original = new DurableWorkflowStore(file);
    const saved = workflowStoreValue(
      original.createInvocation({ revision: revision(), run: run() }),
    );
    expect(saved.status).toBe("accepted");
    const originalRun = workflowStoreValue(original.getRun("run-1"));
    const originalRevision = workflowStoreValue(original.getRevision("revision-1"));
    const originalArtifact = workflowStoreValue(
      original.getWorkflowArtifact(revision().snapshotArtifact.artifactId),
    );
    original.close();
    const previous = new Database(file);
    previous.run("DROP TABLE workflow_artifact_publications");
    previous.run("DELETE FROM workflow_schema_migrations WHERE version = 27");
    previous.close();
    const upgraded = new DurableWorkflowStore(file);
    try {
      expect(workflowStoreValue(upgraded.getRun("run-1"))).toEqual(originalRun);
      expect(workflowStoreValue(upgraded.getRevision("revision-1"))).toEqual(originalRevision);
      expect(
        workflowStoreValue(upgraded.getWorkflowArtifact(revision().snapshotArtifact.artifactId)),
      ).toEqual(originalArtifact);
      expect(workflowStoreValue(upgraded.listWorkflowArtifactPublications())).toEqual([]);
      expect(upgraded.listMigrations().at(-1)?.version).toBe(WORKFLOW_SCHEMA_VERSION);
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
      expect(workflowStoreValue(resumed.listWorkflowArtifactPublications(1))).toEqual([
        firstReference,
      ]);
      expect(
        workflowStoreValue(concurrent.completeWorkflowArtifactPublication(secondReference, 20)),
      ).toEqual(secondReference);
      expect(
        workflowStoreValue(resumed.completeWorkflowArtifactPublication(firstReference, 10)),
      ).toEqual(secondReference);
      expect(workflowStoreValue(resumed.listWorkflowArtifactPublications())).toEqual([
        firstReference,
      ]);
      expect(workflowStoreValue(resumed.getWorkflowArtifact(firstReference.artifactId))).toEqual(
        secondReference,
      );
      expect(resumed.removeWorkflowArtifactPublication(firstReference).status).toBe("ok");
      expect(resumed.removeWorkflowArtifactPublication(firstReference).status).toBe("ok");
      expect(workflowStoreValue(concurrent.listWorkflowArtifactPublications())).toEqual([]);
      expect(
        workflowStoreValue(concurrent.completeWorkflowArtifactPublication(secondReference, 30)),
      ).toEqual(secondReference);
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
      expect(workflowStoreValue(store.getWorkflowArtifact(reference.artifactId))).toBeNull();
      expect(store.beginWorkflowArtifactPublication(reference, 10).status).toBe("ok");
      expect(store.beginWorkflowArtifactPublication(mismatch, 20).status).toBe("error");
      expect(store.completeWorkflowArtifactPublication(mismatch, 20).status).toBe("error");
      expect(store.removeWorkflowArtifactPublication(mismatch).status).toBe("error");
      expect(workflowStoreValue(store.listWorkflowArtifactPublications())).toEqual([reference]);
      expect(workflowStoreValue(store.completeWorkflowArtifactPublication(reference, 10))).toEqual(
        reference,
      );
      expect(workflowStoreValue(store.listWorkflowArtifactPublications())).toEqual([]);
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
      expect(workflowStoreValue(store.getWorkflowArtifact(reference.artifactId))).toBeNull();
      expect(workflowStoreValue(store.listWorkflowArtifactPublications())).toEqual([reference]);
      raw.run("DROP TRIGGER reject_publication_removal");
      expect(workflowStoreValue(store.completeWorkflowArtifactPublication(reference, 10))).toEqual(
        reference,
      );
      expect(workflowStoreValue(store.listWorkflowArtifactPublications())).toEqual([]);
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
      expect(workflowStoreValue(store.getWorkflowArtifact(reference.artifactId))).toBeNull();
      expect(
        raw.query("SELECT COUNT(*) AS count FROM workflow_artifact_publications").get(),
      ).toEqual({ count: 1 });
    } finally {
      raw.close();
      store.close();
      rmSync(file, { force: true });
    }
  });

  it("requires the offline command for schema 25 and atomically installs artifact references", () => {
    const db = new Database(":memory:");
    try {
      const legacy = applyWorkflowSchemaMigrations(db, () => 25, 25);
      expect(legacy.status).toBe("ok");
      const reference = workflowSourceArtifactReferenceForTest("legacy workflow source");
      db.run(
        `INSERT INTO workflow_revisions (
           revision_id, canonical_project_id, canonical_workspace_root, scope,
           normalized_path, name, snapshot_artifact_id, source_sha256,
           input_schema_sha256, capability_sha256, metadata_json, input_schema_json,
           capabilities_json, limits_json, runtime_version, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          "legacy-revision",
          "legacy-project",
          "/legacy",
          "project",
          "legacy.ts",
          "legacy",
          reference.artifactId,
          "a".repeat(64),
          "b".repeat(64),
          "c".repeat(64),
          '{"name":"legacy","description":"Legacy workflow"}',
          "{}",
          '{"agents":{"maxConcurrent":1,"maxTotal":1},"maxNestingDepth":1,"operationIdleTimeoutMs":1000,"waits":[]}',
          '{"maxSourceBytes":100,"maxInputBytes":100,"maxOperationOutputBytes":100,"maxResultBytes":100}',
          WORKFLOW_RUNTIME_VERSION,
          10,
        ],
      );

      const runtimeOpen = applyWorkflowSchemaMigrations(db, () => 26);
      expect(runtimeOpen.status).toBe("error");
      if (runtimeOpen.status === "error") {
        expect(runtimeOpen.error).toBeInstanceOf(WorkflowBlobStorageMigrationRequired);
        expect(runtimeOpen.error.message).toContain(WORKFLOW_BLOB_MIGRATION_COMMAND);
      }
      expect(
        db
          .query<{ count: number }, []>(
            "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'workflow_artifacts'",
          )
          .get()?.count,
      ).toBe(0);

      const migrated = applyWorkflowBlobStorageSchema26Migration(
        db,
        [{ reference, createdAt: 10 }],
        () => 26,
      );
      expect(migrated.status).toBe("ok");
      expect(
        db
          .query<{ version: number }, []>(
            "SELECT version FROM workflow_schema_migrations ORDER BY version DESC LIMIT 1",
          )
          .get()?.version,
      ).toBe(26);
      const migratedRevision = db
        .query<{ snapshot_artifact_id: string }, []>(
          "SELECT snapshot_artifact_id FROM workflow_revisions WHERE revision_id = 'legacy-revision'",
        )
        .get();
      expect(JSON.parse(migratedRevision?.snapshot_artifact_id ?? "null")).toEqual(reference);
      const artifact = db
        .query<{ blob_ref_json: string }, [string]>(
          "SELECT blob_ref_json FROM workflow_artifacts WHERE artifact_id = ?",
        )
        .get(reference.artifactId);
      expect(JSON.parse(artifact?.blob_ref_json ?? "null")).toEqual(reference.blobRef);
    } finally {
      db.close();
    }
  });
  for (const historicalVersion of WORKFLOW_MIGRATION_VERSIONS) {
    it(`opens v${historicalVersion} online only after the blob migration baseline`, () => {
      const db = databaseBefore(historicalVersion);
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
  it("upgrades a populated on-disk v24 binding through v25 without changing its data", () => {
    const file = dbPath("populated-v24-binding");
    const target = {
      platform: "discord" as const,
      channelId: "channel-1",
      replyToMessageId: "origin-1",
    };
    const binding = {
      runId: "run-1",
      target,
      messageRef: { platform: "discord" as const, channelId: "channel-1", messageId: "card-1" },
      lastRenderedSha256: "f".repeat(64),
      lastError: "legacy retry",
      retryCount: 2,
      nextAttemptAt: 50,
      permanentFailure: null,
      createdAt: 10,
      updatedAt: 20,
    };
    let store = new DurableWorkflowStore(file);
    store.createInvocation({
      revision: revision(),
      run: { ...run(), progressTarget: target },
    });
    store.upsertSurfaceBinding(binding);
    store.close();

    const v24 = new Database(file);
    try {
      downgradeSchemaToV24(v24);
      const upgraded = applyWorkflowSchemaMigrations(v24, () => 30);
      expect(upgraded.status).toBe("ok");
      expect(
        v24
          .query<{ permanent_failure_json: string | null }, []>(
            "SELECT permanent_failure_json FROM workflow_surface_bindings WHERE run_id = 'run-1'",
          )
          .get(),
      ).toEqual({ permanent_failure_json: null });
    } finally {
      v24.close();
    }

    store = new DurableWorkflowStore(file);
    try {
      expect(workflowStoreValue(store.getSurfaceBinding("run-1"))).toEqual(binding);
    } finally {
      store.close();
      rmSync(file, { force: true });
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
          _tag: "WorkflowMigrationUnsupportedVersion",
          version: futureVersion,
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

      expect(workflowStoreValue(store.getRun("run-1"))?.terminalDetail).toBe("x".repeat(16_384));
      expect(workflowStoreValue(store.listRuns())).toHaveLength(1);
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
        workflowStoreValue(store.listRunsNeedingProjectionReconciliation({ limit: 1 })).map(
          (item) => item.runId,
        ),
      ).toEqual(["active-a"]);
      expect(
        workflowStoreValue(store.listRunsNeedingProjectionReconciliation()).map(
          (item) => item.runId,
        ),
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
        return workflowStoreValue(store.listRunsNeedingProjectionReconciliation()).map(
          (item) => item.runId,
        );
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
      expect(workflowStoreValue(store.getSurfaceBinding("run-1"))).toEqual(originalBinding);
      expect(workflowStoreValue(store.getSurfaceAction("action-1"))?.expiresAt).toBe(100);
    } finally {
      store.close();
      rmSync(file, { force: true });
    }
  });
  it("creates and claims queued invocations without approval or safety semantics", () => {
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
      expect(store.listMigrations().at(-1)).toMatchObject({
        version: WORKFLOW_SCHEMA_VERSION,
        name: "workflow runs by origin user",
      });
    } finally {
      store.close();
    }
    const db = new Database(file);
    try {
      const tables = db
        .query<
          {
            name: string;
          },
          []
        >("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row.name);
      expect(tables).not.toContain("workflow_approvals");
      expect(tables).not.toContain("workflow_worktree_outputs");
      expect(tables).not.toContain("workflow_surface_projection_claims");
      expect(tables).not.toContain("workflow_surface_projection_orphans");
      expect(tables).not.toContain("workflow_missing_surface_bindings");
      expect(tables).not.toContain("workflow_projection_reconciliation_state");
      const runColumns = db
        .query<
          {
            name: string;
          },
          []
        >("PRAGMA table_info(workflow_runs)")
        .all()
        .map((row) => row.name);
      expect(runColumns).not.toContain("approval_id");
      expect(runColumns).not.toContain("origin_safety_mode");
      const dispatchColumns = db
        .query<
          {
            name: string;
          },
          []
        >("PRAGMA table_info(workflow_request_dispatches)")
        .all()
        .map((row) => row.name);
      expect(dispatchColumns).not.toContain("token_sha256");
      expect(dispatchColumns).not.toContain("canonical_cwd");
      expect(
        db
          .query<
            {
              name: string;
            },
            []
          >("PRAGMA table_info(workflow_surface_bindings)")
          .all()
          .map((row) => row.name),
      ).toEqual([
        "run_id",
        "target_json",
        "message_ref_json",
        "last_rendered_sha256",
        "last_error",
        "retry_count",
        "next_attempt_at",
        "created_at",
        "updated_at",
        "permanent_failure_json",
      ]);
      expect(
        db
          .query<
            {
              name: string;
            },
            []
          >("PRAGMA table_info(workflow_action_outbox)")
          .all()
          .map((row) => row.name),
      ).toEqual([
        "outbox_id",
        "action_id",
        "run_id",
        "event_type",
        "payload_json",
        "published_at",
        "projected_at",
        "attempt_count",
        "next_attempt_at",
        "last_error",
        "created_at",
        "updated_at",
      ]);
    } finally {
      db.close();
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
      expect(workflowStoreValue(store.getRun("reachable"))?.state).toBe("running");
      expect(workflowStoreValue(store.getRun("nested"))?.state).toBe("queued");
      expect(workflowStoreValue(store.getRun("active-orphan"))).toMatchObject({
        state: "cancelled",
        terminalDetail: "parent request unavailable",
      });
      expect(workflowStoreValue(store.getRun("terminal-orphan"))).toMatchObject({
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
      expect(workflowStoreValue(store.getRun("run-rejected"))).toBeNull();
      expect(workflowStoreValue(store.getRevision("revision-rejected"))).toBeNull();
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
      expect(workflowStoreValue(store.getRun("run-replay"))).toBeNull();
      expect(workflowStoreValue(store.getRun("run-new"))).toBeNull();
      expect(workflowStoreValue(store.getRevision("revision-replay"))).toBeNull();
      expect(workflowStoreValue(store.getRevision("revision-new"))).toBeNull();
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
      expect(
        JSON.stringify(workflowStoreValue(store.getWorkflowRequestDispatchPolicy("agent-request"))),
      ).toBe(JSON.stringify(policy));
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
      expect(
        JSON.stringify(workflowStoreValue(store.getWorkflowRequestDispatchPolicy("agent-request"))),
      ).toBe(JSON.stringify(refreshedFallbackPolicy));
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
      expect(
        JSON.stringify(workflowStoreValue(store.getWorkflowRequestDispatchPolicy("agent-request"))),
      ).toBe(JSON.stringify(refreshedFallbackPolicy));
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
    const first = workflowStoreValue(store.listSubagentRuns("session-1"));
    expect(first).toHaveLength(101);
    expect(first[0]?.runId).toBe("child-101");
    expect(first[0]?.state).toBe("succeeded");
    expect(
      workflowStoreValue(store.listSubagentRuns("session-1", 100)).map((item) => item.runId),
    ).toEqual(["child-001", "child-000"]);
    expect(workflowStoreValue(store.listSubagentRuns("other-session"))).toEqual([]);
  } finally {
    store.close();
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
      workflowStoreValue(
        store.listSubagentFollowUps("session-1", ["first", "other", "third", "second"]),
      ),
    ).toEqual(
      new Map([
        ["second", { firstRunId: "first", previousRunId: "first" }],
        ["third", { firstRunId: "first", previousRunId: "second" }],
      ]),
    );
    expect(workflowStoreValue(store.listSubagentFollowUps("session-1", ["first"]))).toEqual(
      new Map(),
    );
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
      workflowStoreValue(
        store.listSubagentFollowUps(
          "session-1",
          sessions.map(([id]) => id),
        ),
      ),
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
    workflowStoreValue(store.createInvocation({ revision: rev, run: run() }));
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
      workflowStoreValue(store.createInvocation({ revision: revision(), run: run() }));
      store.tryClaimRun({ runId: "run-1", claimerId: "ended", now: 60_000 });
      for (const id of ["agent", "sleep"]) store.createOperation(operation("run-1", id), "ended");
      db.run(
        `INSERT INTO workflow_request_dispatches
         (request_id, run_id, operation_id, session_id, platform, policy_json, active, created_at, updated_at, dispatch_epoch)
         VALUES ('request', 'run-1', 'agent', 'session', 'discord', '{}', 1, 20, 20, 'epoch')`,
      );
      store.createWait(
        {
          runId: "run-1",
          operationId: "sleep",
          state: "pending",
          match: { kind: "sleep" },
          matchKey: "sleep:30",
          dueAt: 30,
          deadlineAt: null,
          resolverCursor: null,
          result: null,
          resolvedBy: null,
          claimedBy: null,
          claimedAt: null,
          createdAt: 20,
          updatedAt: 20,
          resolvedAt: null,
        },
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
      workflowStoreValue(store.createInvocation({ revision: revision(), run: run() }));
      store.tryClaimRun({ runId: "run-1", claimerId: "worker", now: 20 });
      db.run(
        "CREATE TRIGGER reject_wait BEFORE INSERT ON workflow_waits BEGIN SELECT RAISE(ABORT, 'test failure'); END",
      );
      expect(() =>
        store.createOperationAndWait(
          { ...operation("run-1", "sleep"), kind: "wait" },
          {
            runId: "run-1",
            operationId: "sleep",
            state: "pending",
            match: { kind: "sleep" },
            matchKey: "sleep:30",
            dueAt: 30,
            deadlineAt: null,
            resolverCursor: null,
            result: null,
            resolvedBy: null,
            claimedBy: null,
            claimedAt: null,
            createdAt: 20,
            updatedAt: 20,
            resolvedAt: null,
          },
          "worker",
        ),
      ).toThrow();
      expect(workflowStoreValue(store.getOperation("run-1", "sleep"))).toBeNull();
    } finally {
      db.close();
      store.close();
      rmSync(file, { force: true });
    }
  });
});

function cancellationDeliveryFixture(requestIds = ["request-a"]) {
  const directory = mkdtempSync(join(tmpdir(), "workflow-cancellation-delivery-"));
  const workflowPath = migratedWorkflowDb(join(directory, "workflow.sqlite"));
  const deliveryPath = join(directory, "delivery.sqlite");
  const seed = new DurableWorkflowStore(workflowPath);
  const db = new Database(workflowPath);
  workflowStoreValue(seed.createInvocation({ revision: revision(), run: run() }));
  seed.tryClaimRun({ runId: "run-1", claimerId: "worker", now: 20 });
  for (const requestId of requestIds) {
    seed.createOperation(operation("run-1", requestId), "worker");
    db.run(
      `INSERT INTO workflow_request_dispatches
       (request_id, run_id, operation_id, session_id, platform, policy_json, active, created_at, updated_at, dispatch_epoch)
       VALUES (?, 'run-1', ?, 'session', 'discord', '{}', 1, 20, 20, 'epoch')`,
      [requestId, requestId],
    );
  }
  expect(
    seed.terminalizeRun({
      runId: "run-1",
      from: "running",
      to: "failed",
      ownerId: "worker",
      now: 30,
      detail: "synthetic failure",
      result: null,
      resultArtifact: null,
    }),
  ).toBe(true);
  db.close();
  seed.close();

  const publications: CorePreparedRequestEnvelope[] = [];
  const claims: string[] = [];
  const failedRequests = new Set<string>();
  let failAt: "claim" | "publish" | "confirm" | undefined;
  const fail = (stage: typeof failAt) => {
    if (failAt === undefined || failAt !== stage) return;
    failAt = undefined;
    throw new Error(`Synthetic ${stage} transport failure`);
  };
  const raw: RawBus = {
    publish: async () => {
      throw new Error("Unexpected ordinary publication");
    },
    async acquireRequestPublicationClaim(requestDeliveryId) {
      claims.push(requestDeliveryId);
      fail("claim");
      return { status: "acquired", claim: { requestDeliveryId, token: crypto.randomUUID() } };
    },
    async publishClaimedRequest(message, options) {
      fail("publish");
      if (failedRequests.has(options.headers?.request_id ?? ""))
        throw new Error("Synthetic request failure");
      publications.push(
        corePreparedRequestEnvelopeSchema.parse({ headers: options.headers, data: message.data }),
      );
      const id = `${publications.length}-0`;
      return { status: "published", receipt: { id, cursor: id } };
    },
    async confirmRequestPublication() {
      fail("confirm");
      return "confirmed";
    },
    async abandonRequestPublicationClaim() {
      return "abandoned";
    },
    async subscribe() {
      const done = Promise.withResolvers<Result<void, never>>();
      return Result.ok({
        done: done.promise,
        stop: async () => {
          done.resolve(Result.ok(undefined));
          return Result.ok(undefined);
        },
      });
    },
    watermark: async () => null,
    fetch: async () => ({ messages: [] }),
    close: async () => {},
  };
  return {
    publications,
    claims,
    failedRequests,
    failOnce: (stage: typeof failAt) => {
      failAt = stage;
    },
    pending() {
      const store = new DurableWorkflowStore(workflowPath);
      try {
        return store.pendingCancellations();
      } finally {
        store.close();
      }
    },
    insertIntent(requestId: string, deliveryId: string) {
      const db = new Database(workflowPath);
      try {
        db.run("INSERT INTO workflow_cancellation_outbox VALUES (?, 'session', ?)", [
          requestId,
          deliveryId,
        ]);
      } finally {
        db.close();
      }
    },
    record(requestDeliveryId: string) {
      const store = new SqliteRequestDeliveryStore({
        dbPath: deliveryPath,
        codecs: coreRequestDeliveryCodecs,
      });
      try {
        return workflowStoreValue(store.load(requestDeliveryId));
      } finally {
        store.close();
      }
    },
    async drain() {
      const store = new DurableWorkflowStore(workflowPath);
      const delivery = new SqliteRequestDeliveryStore({
        dbPath: deliveryPath,
        codecs: coreRequestDeliveryCodecs,
      });
      const blobs = workflowStoreValue(await createMemoryBlobStore());
      const coordinator = new RequestDeliveryCoordinator({
        store: delivery,
        blobStore: blobs,
        admission: createCoreRequestDeliveryAdmission(blobs),
      });
      const transportBus = createLilacBus(raw);
      const bus = createDurableCoreRequestBus({
        transportBus,
        coordinator,
        publisher: createLilacBusRequestDeliveryPublisher(transportBus),
      });
      const engine = new WorkflowEngine({
        bus,
        store,
        blobStore: blobs,
        dataDir: directory,
        subscriptionId: "cancellation-test",
        pollMs: 60_000,
        now: () => 100,
      });
      try {
        await engine.start();
      } finally {
        await engine.stop();
        store.close();
        delivery.close();
        await blobs.close({ deadlineAtMs: Date.now() + 1_000 });
      }
    },
    close: () => rmSync(directory, { recursive: true, force: true }),
  };
}

describe("workflow cancellation durable delivery", () => {
  it("publishes an already-persisted trigger intent through the engine and deletes the original key", async () => {
    const f = cancellationDeliveryFixture();
    try {
      expect(f.pending()).toEqual([
        {
          requestId: "request-a",
          sessionId: "session",
          deliveryId: "workflow-cancel:request-a:epoch",
        },
      ]);
      await f.drain();
      expect(f.publications).toHaveLength(1);
      const envelope = f.publications[0]!;
      expect(z.uuid().safeParse(envelope.data.requestDeliveryId).success).toBe(true);
      expect(envelope.data.requestDeliveryId).toBe("a12dc6ce-c5c6-8e38-95b5-d4ffe3555dd3");
      expect(envelope.data).toEqual({
        requestDeliveryId: envelope.data.requestDeliveryId,
        queue: "interrupt",
        messages: [],
        raw: { cancel: true, cancelQueued: true },
      });
      expect(envelope.headers).toEqual({
        request_id: "request-a",
        session_id: "session",
        request_client: "unknown",
      });
      expect(f.pending()).toEqual([]);
      expect(f.record(envelope.data.requestDeliveryId).publication?.streamId).toBe("1-0");
    } finally {
      f.close();
    }
  });

  it("keeps distinct intents separate and completes only the successful original key", async () => {
    const f = cancellationDeliveryFixture(["request-a", "request-b"]);
    f.failedRequests.add("request-b");
    try {
      await f.drain();
      expect(f.publications).toHaveLength(1);
      expect(f.publications[0]?.headers.request_id).toBe("request-a");
      expect(new Set(f.claims).size).toBe(2);
      expect(f.pending()).toEqual([
        {
          requestId: "request-b",
          sessionId: "session",
          deliveryId: "workflow-cancel:request-b:epoch",
        },
      ]);
    } finally {
      f.close();
    }
  });

  it.each(["claim", "publish", "confirm"] as const)(
    "retains the intent after %s failure and resumes stably after engine/store restart",
    async (stage) => {
      const f = cancellationDeliveryFixture();
      f.failOnce(stage);
      try {
        await f.drain();
        expect(f.pending()).toHaveLength(1);
        const id = f.claims[0]!;
        expect(z.uuid().safeParse(id).success).toBe(true);
        expect(f.record(id).state).toBe("prepared");
        expect(f.publications).toHaveLength(stage === "confirm" ? 1 : 0);
        await f.drain();
        expect(f.claims).toEqual([id, id]);
        expect(f.pending()).toEqual([]);
        expect(f.publications).toHaveLength(1);
        expect(f.record(id).publication?.streamId).toBe("1-0");
      } finally {
        f.close();
      }
    },
  );

  it("preserves an existing UUID and distinguishes later epochs for the same request", async () => {
    const f = cancellationDeliveryFixture();
    const existingId = "00000000-0000-4000-8000-000000000001";
    try {
      f.insertIntent("existing-request", existingId);
      await f.drain();
      expect(
        f.publications.find((entry) => entry.headers.request_id === "existing-request")?.data
          .requestDeliveryId,
      ).toBe(existingId);
      const firstId = f.publications.find((entry) => entry.headers.request_id === "request-a")?.data
        .requestDeliveryId;
      expect(f.pending()).toEqual([]);
      expect(firstId).toBeDefined();
      f.insertIntent("request-a", "workflow-cancel:request-a:next-epoch");
      await f.drain();
      expect(f.publications).toHaveLength(3);
      expect(f.publications[2]?.data.requestDeliveryId).not.toBe(firstId);
      expect(f.pending()).toEqual([]);
    } finally {
      f.close();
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

it.concurrent("delivers persisted cancellation intents through Redis and deduplicates replay after store reopen", async () => {
  const f = await createRealCoreBusFixture();
  shortenIdleReads(f.raw);
  const workflowPath = migratedWorkflowDb(join(f.directory, "workflow.sqlite"));
  let store = new DurableWorkflowStore(workflowPath);
  const legacyId = "workflow-cancel:request-a:epoch";
  const existingId = crypto.randomUUID();
  const insert = () => {
    const db = new Database(workflowPath);
    try {
      db.run("INSERT INTO workflow_cancellation_outbox VALUES (?, 'session', ?)", [
        "request-a",
        legacyId,
      ]);
      db.run("INSERT INTO workflow_cancellation_outbox VALUES (?, 'session', ?)", [
        "request-b",
        existingId,
      ]);
    } finally {
      db.close();
    }
  };
  const messages: LilacMessageForTopic<"cmd.request">[] = [];
  const received = Promise.withResolvers<void>();
  const subscription = requireBusOk(
    await f.bus.subscribeTopic(
      "cmd.request",
      { mode: "fanout", subscriptionId: "workflow-cancellations" },
      async (message) => {
        messages.push(message);
        if (messages.length === 2) received.resolve();
        return Result.ok(undefined);
      },
      () => "commit",
    ),
  );
  const drain = async () => {
    const engine = new WorkflowEngine({
      bus: f.bus,
      store,
      blobStore: f.blobs,
      dataDir: f.directory,
      subscriptionId: "cancellation-real-bus",
      pollMs: 60_000,
    });
    try {
      await engine.start();
    } finally {
      await engine.stop();
    }
  };
  try {
    insert();
    await drain();
    await withBusDeadline(received.promise, "workflow cancellation delivery");
    expect(store.pendingCancellations()).toEqual([]);
    expect(messages.map((message) => message.type)).toEqual([
      lilacEventTypes.CmdRequestMessage,
      lilacEventTypes.CmdRequestMessage,
    ]);
    const first = messages.find((message) => message.headers?.request_id === "request-a")!;
    const second = messages.find((message) => message.headers?.request_id === "request-b")!;
    expect(first.data).toMatchObject({
      queue: "interrupt",
      messages: [],
      raw: { cancel: true, cancelQueued: true },
    });
    expect(z.uuid().safeParse(first.data.requestDeliveryId).success).toBe(true);
    expect(second.data.requestDeliveryId).toBe(existingId);
    expect(first.headers).toMatchObject({ session_id: "session", request_client: "unknown" });
    expect(requireBusOk(f.store.load(first.data.requestDeliveryId)).publication?.streamId).toBe(
      first.id,
    );
    const watermark = await f.raw.watermark!("cmd.request");
    store.close();
    store = new DurableWorkflowStore(workflowPath);
    insert();
    await drain();
    expect(store.pendingCancellations()).toEqual([]);
    expect(await f.raw.watermark!("cmd.request")).toBe(watermark);
    expect(requireBusOk(f.store.load(first.data.requestDeliveryId)).publication?.streamId).toBe(
      first.id,
    );
    expect(requireBusOk(f.store.load(second.data.requestDeliveryId)).publication?.streamId).toBe(
      second.id,
    );
  } finally {
    requireBusOk(await subscription.stop());
    store.close();
    await f.close();
  }
}, 15_000);

for (const historicalVersion of [26, 27]) {
  it.concurrent(`recovers retained waits and active requests after workflow schema ${historicalVersion} upgrade`, async () => {
    const f = await createRealCoreBusFixture();
    shortenIdleReads(f.raw);
    const file = migratedWorkflowDb(join(f.directory, "old-workflow.sqlite"));
    let store = new DurableWorkflowStore(file);
    let resolver: WorkflowWaitResolver | undefined;
    let engine: WorkflowEngine | undefined;
    const db = new Database(file);
    try {
      workflowStoreValue(store.createInvocation({ revision: revision(), run: run() }));
      store.tryClaimRun({ runId: "run-1", claimerId: "older-worker", now: 20 });
      expect(store.createOperation(operation("run-1", "agent"), "older-worker")).toBe(true);
      expect(
        store.createOperationAndWait(
          { ...operation("run-1", "sleep"), kind: "wait" },
          {
            runId: "run-1",
            operationId: "sleep",
            state: "pending",
            match: { kind: "sleep" },
            matchKey: "sleep:30",
            dueAt: 30,
            deadlineAt: null,
            resolverCursor: null,
            result: null,
            resolvedBy: null,
            claimedBy: null,
            claimedAt: null,
            createdAt: 20,
            updatedAt: 20,
            resolvedAt: null,
          },
          "older-worker",
        ),
      ).toBe(true);
      db.run(`INSERT INTO workflow_request_dispatches
        (request_id, run_id, operation_id, session_id, platform, policy_json, active, created_at, updated_at, dispatch_epoch)
        VALUES ('retained-request', 'run-1', 'agent', 'retained-session', 'discord', '{}', 1, 20, 20, 'retained-epoch')`);
      const previousRun = workflowStoreValue(store.getRun("run-1"));
      const previousWait = workflowStoreValue(store.getWait("run-1", "sleep"));
      store.close();
      // Remove exactly the additive migrations after the supported blob baseline.
      db.run(`DROP INDEX idx_workflow_runs_origin_user;
        DELETE FROM workflow_schema_migrations WHERE version = 29;
        DROP TRIGGER workflow_operation_cancellation_intent;
        DROP TABLE workflow_cancellation_outbox;
        DROP INDEX idx_workflow_runs_claim;
        DROP INDEX idx_workflow_waits_deadline;
        DELETE FROM workflow_schema_migrations WHERE version = 28;`);
      if (historicalVersion === 26) {
        db.run(`DROP TABLE workflow_artifact_publications;
          DELETE FROM workflow_schema_migrations WHERE version = 27;`);
      }
      expect(
        db
          .query<{ version: number }, []>(
            "SELECT MAX(version) AS version FROM workflow_schema_migrations",
          )
          .get()?.version,
      ).toBe(historicalVersion);
      store = new DurableWorkflowStore(file);
      expect(store.listMigrations().at(-1)?.version).toBe(29);
      expect(workflowStoreValue(store.getRun("run-1"))).toEqual(previousRun);
      expect(workflowStoreValue(store.getWait("run-1", "sleep"))).toEqual(previousWait);
      const wakeup = Promise.withResolvers<void>();
      requireBusOk(
        await f.bus.subscribeTopic(
          "evt.workflow",
          {
            mode: "fanout",
            subscriptionId: "upgraded-wait-progress",
          },
          async (message) => {
            if (
              message.type === lilacEventTypes.EvtWorkflowProgressRequested &&
              message.data.runId === "run-1"
            )
              wakeup.resolve();
            return Result.ok(undefined);
          },
          () => "stop",
        ),
      );
      resolver = new WorkflowWaitResolver({
        bus: f.bus,
        store,
        subscriptionId: "upgraded-wait",
        now: () => 30,
        pollMs: 60_000,
      });
      await resolver.start();
      await resolver.reconcileTimers();
      await withBusDeadline(wakeup.promise, "retained workflow wait wakeup");
      expect(workflowStoreValue(store.getWait("run-1", "sleep"))?.state).toBe("resolved");
      await resolver.stop();
      resolver = undefined;
      const cancellation = Promise.withResolvers<LilacMessageForTopic<"cmd.request">>();
      requireBusOk(
        await f.bus.subscribeTopic(
          "cmd.request",
          {
            mode: "fanout",
            subscriptionId: "upgraded-cancellation",
          },
          async (message) => {
            cancellation.resolve(message);
            return Result.ok(undefined);
          },
          () => "stop",
        ),
      );
      expect(
        store.terminalizeRun({
          runId: "run-1",
          from: "running",
          to: "failed",
          ownerId: "older-worker",
          now: 31,
          detail: "cancel retained active request",
          result: null,
          resultArtifact: null,
        }),
      ).toBe(true);
      expect(store.pendingCancellations()).toEqual([
        {
          requestId: "retained-request",
          sessionId: "retained-session",
          deliveryId: "workflow-cancel:retained-request:retained-epoch",
        },
      ]);
      engine = new WorkflowEngine({
        bus: f.bus,
        store,
        blobStore: f.blobs,
        dataDir: f.directory,
        subscriptionId: "upgraded-engine",
        now: () => 32,
        pollMs: 60_000,
      });
      await engine.start();
      const interrupt = await withBusDeadline(
        cancellation.promise,
        "upgraded cancellation delivery",
      );
      await f.waitForCommit(interrupt.id, "cmd.request");
      expect(interrupt.headers).toMatchObject({
        request_id: "retained-request",
        session_id: "retained-session",
      });
      expect(interrupt.data).toMatchObject({
        queue: "interrupt",
        raw: { cancel: true, cancelQueued: true },
      });
      expect(z.uuid().safeParse(interrupt.data.requestDeliveryId).success).toBe(true);
      expect(store.pendingCancellations()).toEqual([]);
      expect(
        requireBusOk(f.store.load(interrupt.data.requestDeliveryId)).publication?.streamId,
      ).toBe(interrupt.id);
    } finally {
      await engine?.stop();
      await resolver?.stop();
      store.close();
      db.close();
      await f.close();
    }
  }, 15_000);
}
