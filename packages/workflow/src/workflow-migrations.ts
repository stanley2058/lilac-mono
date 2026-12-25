import type { Database } from "bun:sqlite";
import { classifyBunSqliteError, runBunSqliteTransaction } from "@stanley2058/lilac-utils";
import { Result, TaggedError, type Result as ResultType } from "better-result";

export const WORKFLOW_SCHEMA_VERSION = 29;
const WORKFLOW_BLOB_SCHEMA_VERSION = 26;
export const WORKFLOW_BLOB_MIGRATION_COMMAND =
  "check out commit f2c90667 (see MIGRATIONS.md), then bun run migrate:blob-storage -- --config /path/to/core-config.yaml --data-dir /path/to/data";

type WorkflowMigration = {
  version: number;
  name: string;
  statements: readonly string[];
};

/** The schema that migrations 1 to 26 produced, verbatim, so that every install has the same schema. */
const WORKFLOW_BASELINE_STATEMENTS: readonly string[] = [
  `CREATE TABLE workflow_revisions (
        revision_id TEXT PRIMARY KEY,
        canonical_project_id TEXT NOT NULL,
        canonical_workspace_root TEXT NOT NULL,
        scope TEXT NOT NULL CHECK (scope IN ('project', 'personal')),
        normalized_path TEXT NOT NULL,
        name TEXT NOT NULL,
        snapshot_artifact_id TEXT NOT NULL,
        source_sha256 TEXT NOT NULL,
        input_schema_sha256 TEXT NOT NULL,
        capability_sha256 TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        input_schema_json TEXT NOT NULL,
        capabilities_json TEXT NOT NULL,
        limits_json TEXT NOT NULL,
        runtime_version TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (
          canonical_project_id, canonical_workspace_root, scope, normalized_path,
          source_sha256, input_schema_sha256, capability_sha256, runtime_version
        )
      )`,
  `CREATE TABLE workflow_runs (
        run_id TEXT PRIMARY KEY,
        revision_id TEXT NOT NULL REFERENCES workflow_revisions(revision_id),
        state TEXT NOT NULL CHECK (state IN (
          'awaiting_review', 'queued', 'running', 'blocked', 'paused',
          'succeeded', 'failed', 'rejected', 'cancelled'
        )),
        input_schema_json TEXT NOT NULL,
        args_json TEXT NOT NULL,
        args_sha256 TEXT NOT NULL,
        origin_request_id TEXT,
        origin_session_id TEXT,
        origin_client TEXT,
        origin_user_id TEXT,
        origin_project_cwd TEXT NOT NULL,
        completion_target_json TEXT NOT NULL,
        progress_target_json TEXT,
        terminal_detail TEXT,
        result_json TEXT,
        result_artifact_id TEXT,
        claimed_by TEXT,
        claimed_at INTEGER,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        updated_at INTEGER NOT NULL,
        terminal_at INTEGER
      )`,
  `CREATE INDEX idx_workflow_runs_state_updated
        ON workflow_runs(state, updated_at, run_id)`,
  `CREATE INDEX idx_workflow_runs_revision_created
        ON workflow_runs(revision_id, created_at DESC)`,
  `CREATE INDEX idx_workflow_runs_origin_session
        ON workflow_runs(origin_client, origin_session_id, created_at DESC)`,
  `CREATE TABLE workflow_operations (
        run_id TEXT NOT NULL REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL,
        call_site_id TEXT NOT NULL,
        parent_operation_id TEXT,
        phase TEXT,
        label TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('agent', 'parallel', 'pipeline', 'phase', 'wait')),
        input_json TEXT NOT NULL,
        input_sha256 TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN (
          'queued', 'dispatched', 'running', 'blocked', 'succeeded',
          'failed', 'cancelled', 'timed_out'
        )),
        attempt INTEGER NOT NULL,
        request_id TEXT,
        output_json TEXT,
        result_artifact_id TEXT,
        error TEXT,
        usage_json TEXT,
        claimed_by TEXT,
        claimed_at INTEGER,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        updated_at INTEGER NOT NULL,
        terminal_at INTEGER,
        PRIMARY KEY (run_id, operation_id),
        UNIQUE (run_id, call_site_id, operation_id)
      )`,
  `CREATE INDEX idx_workflow_operations_run_state
        ON workflow_operations(run_id, state, created_at)`,
  `CREATE INDEX idx_workflow_operations_claim
        ON workflow_operations(state, claimed_at, updated_at)`,
  `CREATE UNIQUE INDEX idx_workflow_operations_request
        ON workflow_operations(request_id) WHERE request_id IS NOT NULL`,
  `CREATE TABLE workflow_waits (
        run_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'claimed', 'resolved', 'expired', 'cancelled')),
        match_kind TEXT NOT NULL CHECK (match_kind IN ('reply', 'sleep')),
        match_key TEXT NOT NULL,
        match_json TEXT NOT NULL,
        due_at INTEGER,
        deadline_at INTEGER,
        resolver_cursor TEXT,
        result_json TEXT,
        resolved_by TEXT,
        claimed_by TEXT,
        claimed_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        resolved_at INTEGER, expiry_cutoff_cursor TEXT, expiry_barrier_id TEXT, expiry_barrier_cursor TEXT, expiry_barrier_requested_at INTEGER, expiry_barrier_processed_at INTEGER,
        PRIMARY KEY (run_id, operation_id),
        FOREIGN KEY (run_id, operation_id)
          REFERENCES workflow_operations(run_id, operation_id) ON DELETE CASCADE
      )`,
  `CREATE INDEX idx_workflow_waits_match
        ON workflow_waits(match_kind, match_key, state)`,
  `CREATE INDEX idx_workflow_waits_due
        ON workflow_waits(state, due_at, deadline_at)`,
  `CREATE TABLE workflow_triggers (
        trigger_id TEXT PRIMARY KEY,
        revision_id TEXT NOT NULL REFERENCES workflow_revisions(revision_id),
        state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'completed', 'cancelled')),
        kind TEXT NOT NULL CHECK (kind IN ('immediate', 'timestamp', 'cron', 'reply')),
        definition_json TEXT NOT NULL,
        args_json TEXT NOT NULL,
        args_sha256 TEXT NOT NULL,
        scheduling_policy_json TEXT NOT NULL,
        progress_target_json TEXT,
        next_fire_at INTEGER,
        last_fire_at INTEGER,
        last_run_id TEXT REFERENCES workflow_runs(run_id),
        claimed_by TEXT,
        claimed_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      , origin_json TEXT, completion_target_json TEXT)`,
  `CREATE INDEX idx_workflow_triggers_due
        ON workflow_triggers(state, next_fire_at, claimed_at)`,
  `CREATE INDEX idx_workflow_triggers_revision
        ON workflow_triggers(revision_id, state)`,
  `CREATE TABLE workflow_surface_actions (
        action_id TEXT PRIMARY KEY,
        token_sha256 TEXT NOT NULL UNIQUE,
        run_id TEXT NOT NULL REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('approve', 'reject', 'pause', 'resume', 'cancel')),
        expected_platform TEXT NOT NULL,
        expected_user_id TEXT NOT NULL,
        expected_message_ref_json TEXT,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        consumed_by_platform TEXT,
        consumed_by_user_id TEXT,
        created_at INTEGER NOT NULL
      )`,
  `CREATE INDEX idx_workflow_surface_actions_run_active
        ON workflow_surface_actions(run_id, expires_at)
        WHERE consumed_at IS NULL`,
  `CREATE TABLE workflow_adapter_event_suppressions (
        platform TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (platform, channel_id, message_id)
      )`,
  `CREATE INDEX idx_workflow_adapter_event_suppressions_expiry
        ON workflow_adapter_event_suppressions(expires_at)`,
  `CREATE TABLE workflow_invocation_receipts (
        idempotency_key TEXT PRIMARY KEY,
        run_id TEXT NOT NULL UNIQUE REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
        fingerprint_sha256 TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
  `CREATE TABLE workflow_quarantine (
        record_kind TEXT NOT NULL,
        record_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        quarantined_at INTEGER NOT NULL,
        PRIMARY KEY (record_kind, record_id)
      )`,
  `CREATE TABLE workflow_trigger_runs (
        trigger_id TEXT NOT NULL REFERENCES workflow_triggers(trigger_id) ON DELETE CASCADE,
        run_id TEXT NOT NULL UNIQUE REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (trigger_id, run_id)
      )`,
  `CREATE INDEX idx_workflow_trigger_runs_trigger_created
        ON workflow_trigger_runs(trigger_id, created_at DESC)`,
  `CREATE TABLE workflow_trigger_invocation_receipts (
        idempotency_key TEXT PRIMARY KEY,
        trigger_id TEXT NOT NULL UNIQUE REFERENCES workflow_triggers(trigger_id) ON DELETE CASCADE,
        fingerprint_sha256 TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
  `CREATE TABLE workflow_request_terminal_receipts (
        request_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        dispatch_epoch TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('resolved', 'failed', 'cancelled')),
        detail TEXT,
        created_at INTEGER NOT NULL
      , output_json TEXT, result_artifact_id TEXT, usage_json TEXT)`,
  `CREATE TABLE workflow_adapter_stream_watermarks (
        topic TEXT PRIMARY KEY,
        processed_cursor TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
  `CREATE INDEX idx_workflow_waits_expiry_barrier
         ON workflow_waits(expiry_barrier_id)
         WHERE expiry_barrier_id IS NOT NULL`,
  `CREATE TABLE workflow_wait_resolver_lease (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        owner_id TEXT NOT NULL,
        heartbeat_at INTEGER NOT NULL
      )`,
  `CREATE TABLE workflow_request_terminal_receipt_quarantine (
        request_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        dispatch_epoch TEXT NOT NULL,
        state TEXT NOT NULL,
        detail TEXT,
        created_at INTEGER NOT NULL,
        quarantine_reason TEXT NOT NULL,
        quarantined_at INTEGER NOT NULL
      )`,
  `CREATE TABLE workflow_wait_resolver_checkpoints (
        topic TEXT PRIMARY KEY,
        processed_cursor TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
  `CREATE TABLE workflow_legacy_audit_records (
        record_kind TEXT NOT NULL,
        record_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        archived_at INTEGER NOT NULL,
        PRIMARY KEY (record_kind, record_id)
      )`,
  `CREATE TABLE "workflow_surface_bindings" (
         run_id TEXT PRIMARY KEY REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
         target_json TEXT NOT NULL,
         message_ref_json TEXT,
         last_rendered_sha256 TEXT,
         last_error TEXT,
         retry_count INTEGER NOT NULL,
         next_attempt_at INTEGER,
         created_at INTEGER NOT NULL,
         updated_at INTEGER NOT NULL
       , permanent_failure_json TEXT)`,
  `CREATE INDEX idx_workflow_surface_bindings_retry
       ON workflow_surface_bindings(next_attempt_at)
       WHERE next_attempt_at IS NOT NULL`,
  `CREATE TABLE "workflow_action_outbox" (
         outbox_id TEXT PRIMARY KEY,
         action_id TEXT NOT NULL,
         run_id TEXT NOT NULL REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
         event_type TEXT NOT NULL,
         payload_json TEXT NOT NULL,
         published_at INTEGER,
         projected_at INTEGER,
         attempt_count INTEGER NOT NULL DEFAULT 0,
         next_attempt_at INTEGER,
         last_error TEXT,
         created_at INTEGER NOT NULL,
         updated_at INTEGER NOT NULL
       )`,
  `CREATE INDEX idx_workflow_action_outbox_publish
       ON workflow_action_outbox(published_at, next_attempt_at, created_at)`,
  `CREATE INDEX idx_workflow_action_outbox_project
        ON workflow_action_outbox(projected_at, event_type, created_at)`,
  `CREATE TABLE "workflow_request_dispatches" (
         request_id TEXT PRIMARY KEY,
         run_id TEXT NOT NULL,
         operation_id TEXT NOT NULL,
         session_id TEXT NOT NULL,
         platform TEXT NOT NULL,
         policy_json TEXT NOT NULL,
         owner_id TEXT,
         owner_heartbeat_at INTEGER,
         active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
         created_at INTEGER NOT NULL,
         updated_at INTEGER NOT NULL,
         prompt_published_at INTEGER,
         dispatch_epoch TEXT NOT NULL,
         UNIQUE (run_id, operation_id),
         FOREIGN KEY (run_id, operation_id)
           REFERENCES workflow_operations(run_id, operation_id) ON DELETE CASCADE
       )`,
  `CREATE INDEX idx_workflow_request_dispatches_active
        ON workflow_request_dispatches(active, owner_heartbeat_at)`,
  `CREATE TABLE "workflow_completion_deliveries" (
        run_id TEXT PRIMARY KEY REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
        parent_request_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'delivered', 'fallback', 'orphaned')),
        delivered_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        materialization_attempt_count INTEGER NOT NULL DEFAULT 0,
        materialization_error TEXT
      )`,
  `CREATE INDEX idx_workflow_completion_deliveries_parent_state
        ON workflow_completion_deliveries(parent_request_id, state, created_at, run_id)`,
  `CREATE TRIGGER workflow_completion_delivery_after_run_insert
        AFTER INSERT ON workflow_runs
        WHEN json_extract(NEW.completion_target_json, '$.kind') = 'live_parent'
        BEGIN
          INSERT INTO workflow_completion_deliveries (
            run_id, parent_request_id, state, delivered_at, created_at, updated_at
          ) VALUES (
            NEW.run_id,
            json_extract(NEW.completion_target_json, '$.parentRequestId'),
            'pending',
            NULL,
            NEW.created_at,
            NEW.created_at
          );
        END`,
  `CREATE TABLE workflow_artifacts (
        artifact_id TEXT PRIMARY KEY,
        blob_ref_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
  `CREATE TRIGGER workflow_revision_artifact_reference_insert
       BEFORE INSERT ON workflow_revisions
       WHEN NOT EXISTS (
         SELECT 1 FROM workflow_artifacts artifact
         WHERE artifact.artifact_id = json_extract(NEW.snapshot_artifact_id, '$.artifactId')
           AND json(artifact.blob_ref_json) = json_extract(NEW.snapshot_artifact_id, '$.blobRef')
       )
       BEGIN SELECT RAISE(ABORT, 'invalid workflow snapshot artifact reference'); END`,
  `CREATE TRIGGER workflow_revision_artifact_reference_update
       BEFORE UPDATE OF snapshot_artifact_id ON workflow_revisions
       WHEN NOT EXISTS (
         SELECT 1 FROM workflow_artifacts artifact
         WHERE artifact.artifact_id = json_extract(NEW.snapshot_artifact_id, '$.artifactId')
           AND json(artifact.blob_ref_json) = json_extract(NEW.snapshot_artifact_id, '$.blobRef')
       )
       BEGIN SELECT RAISE(ABORT, 'invalid workflow snapshot artifact reference'); END`,
  `CREATE TRIGGER workflow_run_artifact_reference_insert
       BEFORE INSERT ON workflow_runs
       WHEN NEW.result_artifact_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM workflow_artifacts artifact
         WHERE artifact.artifact_id = json_extract(NEW.result_artifact_id, '$.artifactId')
           AND json(artifact.blob_ref_json) = json_extract(NEW.result_artifact_id, '$.blobRef')
       )
       BEGIN SELECT RAISE(ABORT, 'invalid workflow run artifact reference'); END`,
  `CREATE TRIGGER workflow_run_artifact_reference_update
       BEFORE UPDATE OF result_artifact_id ON workflow_runs
       WHEN NEW.result_artifact_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM workflow_artifacts artifact
         WHERE artifact.artifact_id = json_extract(NEW.result_artifact_id, '$.artifactId')
           AND json(artifact.blob_ref_json) = json_extract(NEW.result_artifact_id, '$.blobRef')
       )
       BEGIN SELECT RAISE(ABORT, 'invalid workflow run artifact reference'); END`,
  `CREATE TRIGGER workflow_operation_artifact_reference_insert
       BEFORE INSERT ON workflow_operations
       WHEN NEW.result_artifact_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM workflow_artifacts artifact
         WHERE artifact.artifact_id = json_extract(NEW.result_artifact_id, '$.artifactId')
           AND json(artifact.blob_ref_json) = json_extract(NEW.result_artifact_id, '$.blobRef')
       )
       BEGIN SELECT RAISE(ABORT, 'invalid workflow operation artifact reference'); END`,
  `CREATE TRIGGER workflow_operation_artifact_reference_update
       BEFORE UPDATE OF result_artifact_id ON workflow_operations
       WHEN NEW.result_artifact_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM workflow_artifacts artifact
         WHERE artifact.artifact_id = json_extract(NEW.result_artifact_id, '$.artifactId')
           AND json(artifact.blob_ref_json) = json_extract(NEW.result_artifact_id, '$.blobRef')
       )
       BEGIN SELECT RAISE(ABORT, 'invalid workflow operation artifact reference'); END`,
  `CREATE TRIGGER workflow_receipt_artifact_reference_insert
       BEFORE INSERT ON workflow_request_terminal_receipts
       WHEN NEW.result_artifact_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM workflow_artifacts artifact
         WHERE artifact.artifact_id = json_extract(NEW.result_artifact_id, '$.artifactId')
           AND json(artifact.blob_ref_json) = json_extract(NEW.result_artifact_id, '$.blobRef')
       )
       BEGIN SELECT RAISE(ABORT, 'invalid workflow receipt artifact reference'); END`,
  `CREATE TRIGGER workflow_receipt_artifact_reference_update
       BEFORE UPDATE OF result_artifact_id ON workflow_request_terminal_receipts
       WHEN NEW.result_artifact_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM workflow_artifacts artifact
         WHERE artifact.artifact_id = json_extract(NEW.result_artifact_id, '$.artifactId')
           AND json(artifact.blob_ref_json) = json_extract(NEW.result_artifact_id, '$.blobRef')
       )
       BEGIN SELECT RAISE(ABORT, 'invalid workflow receipt artifact reference'); END`,
];

const WORKFLOW_BASELINE_MIGRATION_NAMES: readonly string[] = [
  "initial durable workflow schema",
  "durable waits and trigger invocation context",
  "durable live-parent completion delivery",
  "workflow authority and incremental hardening",
  "scheduled run admission tracking",
  "round 2 trigger and delivery durability",
  "round 4 request and adapter stream linearization",
  "round 5 terminal adoption and durable workflow actions",
  "round 6 recoverable streams and fenced projection",
  "round 7 blocking legacy receipt quarantine",
  "round 8 projection repair marker",
  "round 9 generational projection repair",
  "round 12 incremental projection discovery",
  "round 15 canonical manual reconciliation state",
  "backfill workflow dispatch origin principal",
  "bounded missing surface binding reconciliation",
  "durable isolated editing outputs",
  "maximum-envelope capability contract",
  "complete envelope retirement and shared editor leases",
  "profile-native trusted auto-run clean break",
  "minimal durable dispatch contract",
  "durable live-parent materialization retries",
  "unbounded workflow v4 contract",
  "durable orphaned live-parent delivery",
  "durable workflow progress permanent failure gate",
  "unified durable workflow artifact references",
];

const WORKFLOW_MIGRATIONS: readonly WorkflowMigration[] = [
  ...WORKFLOW_BASELINE_MIGRATION_NAMES.map((name, index) => ({
    version: index + 1,
    name,
    statements: index + 1 === WORKFLOW_BLOB_SCHEMA_VERSION ? WORKFLOW_BASELINE_STATEMENTS : [],
  })),
  {
    version: 27,
    name: "recoverable workflow artifact publications",
    statements: [
      `CREATE TABLE workflow_artifact_publications (
        object_id TEXT PRIMARY KEY NOT NULL,
        artifact_id TEXT NOT NULL,
        blob_ref_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        CHECK (object_id = json_extract(blob_ref_json, '$.objectId'))
      )`,
      `CREATE INDEX idx_workflow_artifact_publications_created
       ON workflow_artifact_publications (created_at, object_id)`,
    ],
  },
  {
    version: 28,
    name: "workflow cancellation outbox and atomic wait journaling",
    statements: [
      `CREATE INDEX idx_workflow_runs_claim ON workflow_runs(state, claimed_at, run_id)`,
      `CREATE INDEX idx_workflow_waits_deadline ON workflow_waits(state, deadline_at)`,
      `CREATE TABLE workflow_cancellation_outbox (
        request_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, delivery_id TEXT NOT NULL UNIQUE
      )`,
      `CREATE TRIGGER workflow_operation_cancellation_intent
       AFTER UPDATE OF state ON workflow_operations
       WHEN NEW.state = 'cancelled' AND OLD.state <> 'cancelled'
       BEGIN
         INSERT OR IGNORE INTO workflow_cancellation_outbox(request_id, session_id, delivery_id)
         SELECT request_id, session_id, 'workflow-cancel:' || request_id || ':' || dispatch_epoch
         FROM workflow_request_dispatches
         WHERE run_id = NEW.run_id AND operation_id = NEW.operation_id AND active = 1;
       END`,
    ],
  },
  {
    version: 29,
    name: "workflow runs by origin user",
    statements: [
      `CREATE INDEX idx_workflow_runs_origin_user
       ON workflow_runs(origin_client, origin_user_id, created_at DESC, run_id DESC)`,
    ],
  },
];

export const WORKFLOW_MIGRATION_VERSIONS: readonly number[] = WORKFLOW_MIGRATIONS.map(
  (migration) => migration.version,
);

export class WorkflowMigrationUnsupportedVersion extends TaggedError(
  "WorkflowMigrationUnsupportedVersion",
)<{
  readonly version: number;
  readonly message: string;
}> {}

export class WorkflowMigrationNameMismatch extends TaggedError("WorkflowMigrationNameMismatch")<{
  readonly version: number;
  readonly expectedName: string;
  readonly storedName: string;
  readonly message: string;
}> {}

export class WorkflowMigrationSqliteDriverFailure extends TaggedError(
  "WorkflowMigrationSqliteDriverFailure",
)<{
  readonly operation: string;
  readonly code: string;
  readonly message: string;
}> {}

export class WorkflowMigrationInvalidTimestamp extends TaggedError(
  "WorkflowMigrationInvalidTimestamp",
)<{
  readonly message: string;
}> {}

export class WorkflowBlobStorageMigrationRequired extends TaggedError(
  "WorkflowBlobStorageMigrationRequired",
)<{
  readonly version: number;
  readonly command: string;
  readonly message: string;
}> {}

export type WorkflowMigrationError =
  | WorkflowMigrationUnsupportedVersion
  | WorkflowMigrationNameMismatch
  | WorkflowMigrationInvalidTimestamp
  | WorkflowBlobStorageMigrationRequired
  | WorkflowMigrationSqliteDriverFailure;

function captureWorkflowMigrationTimestamp(
  now: () => number,
): ResultType<number, WorkflowMigrationInvalidTimestamp> {
  const timestamp = now();
  if (!Number.isInteger(timestamp) || timestamp < 0) {
    return Result.err(
      new WorkflowMigrationInvalidTimestamp({
        message: "Workflow migration timestamp must be a non-negative integer",
      }),
    );
  }
  return Result.ok(timestamp);
}

function classifyMigrationDriverFailure(
  operation: string,
  cause: Error,
): WorkflowMigrationSqliteDriverFailure | undefined {
  const sqliteError = classifyBunSqliteError(cause);
  if (sqliteError === undefined) return undefined;
  return new WorkflowMigrationSqliteDriverFailure({
    operation,
    code: sqliteError.code,
    message: "Workflow schema migration SQLite operation failed",
  });
}

export function applyWorkflowSchemaMigrations(
  db: Database,
  now: () => number = Date.now,
  throughVersion: number = WORKFLOW_SCHEMA_VERSION,
): ResultType<void, WorkflowMigrationError> {
  if (!WORKFLOW_MIGRATION_VERSIONS.includes(throughVersion)) {
    return Result.err(
      new WorkflowMigrationUnsupportedVersion({
        version: throughVersion,
        message: `Workflow migration prefix v${throughVersion} is not supported`,
      }),
    );
  }
  const capturedTimestamp = captureWorkflowMigrationTimestamp(now);
  const apply = capturedTimestamp.match<() => ResultType<void, WorkflowMigrationError>>({
    err: (error) => () => Result.err(error),
    ok: (timestamp) => () => {
      const inspected = runBunSqliteTransaction(
        db,
        () => {
          const migrationTableExists =
            db
              .query<{ count: number }, []>(
                `SELECT COUNT(*) AS count FROM sqlite_master
                 WHERE type = 'table' AND name = 'workflow_schema_migrations'`,
              )
              .get()?.count === 1;
          db.run(`CREATE TABLE IF NOT EXISTS workflow_schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      )`);

          return Result.ok({
            migrationTableExists,
            rows: db
              .query<{ version: number; name: string }, []>(
                "SELECT version, name FROM workflow_schema_migrations ORDER BY version",
              )
              .all(),
          });
        },
        (cause) => classifyMigrationDriverFailure("inspect", cause),
      );
      if (inspected.isErr()) return Result.err(inspected.error);
      const { migrationTableExists, rows } = inspected.value;
      const applied = new Map(rows.map((row) => [row.version, row.name]));
      const knownVersions = new Set(WORKFLOW_MIGRATION_VERSIONS);
      for (const version of applied.keys()) {
        if (!knownVersions.has(version)) {
          return Result.err(
            new WorkflowMigrationUnsupportedVersion({
              version,
              message: `Workflow database migration ${version} is newer than this runtime`,
            }),
          );
        }
      }
      if (
        throughVersion >= WORKFLOW_BLOB_SCHEMA_VERSION &&
        migrationTableExists &&
        !applied.has(WORKFLOW_BLOB_SCHEMA_VERSION)
      ) {
        const legacyVersion = Math.max(0, ...applied.keys());
        return Result.err(
          new WorkflowBlobStorageMigrationRequired({
            version: legacyVersion,
            command: WORKFLOW_BLOB_MIGRATION_COMMAND,
            message:
              `Workflow database schema ${legacyVersion} requires offline blob migration. ` +
              `Run: ${WORKFLOW_BLOB_MIGRATION_COMMAND}`,
          }),
        );
      }

      const applyMigration = (index: number): ResultType<void, WorkflowMigrationError> => {
        const migration = WORKFLOW_MIGRATIONS[index];
        if (!migration || migration.version > throughVersion) return Result.ok(undefined);
        const appliedName = applied.get(migration.version);
        if (appliedName !== undefined) {
          if (appliedName !== migration.name) {
            return Result.err(
              new WorkflowMigrationNameMismatch({
                version: migration.version,
                expectedName: migration.name,
                storedName: appliedName,
                message: `Workflow migration ${migration.version} name mismatch`,
              }),
            );
          }
          return applyMigration(index + 1);
        }

        const migrated = runBunSqliteTransaction(
          db,
          () => {
            for (const statement of migration.statements) db.run(statement);
            db.run(
              "INSERT INTO workflow_schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
              [migration.version, migration.name, timestamp],
            );
            return Result.ok(undefined);
          },
          (cause) => classifyMigrationDriverFailure(`apply-v${migration.version}`, cause),
        );
        if (migrated.isErr()) return Result.err(migrated.error);
        return applyMigration(index + 1);
      };
      return applyMigration(0);
    },
  });
  return apply();
}
