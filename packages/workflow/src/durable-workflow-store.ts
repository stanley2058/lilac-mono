import {
  decodeWorkflowRevisionRow,
  decodeWorkflowRunRow,
  decodeWorkflowOperationRow,
  decodeWorkflowWaitRow,
  decodeWorkflowTriggerRow,
  decodeWorkflowSurfaceBindingRow,
  decodeWorkflowSurfaceActionRow,
  decodeWorkflowRequestDispatchRow,
  decodeWorkflowRequestTerminalReceiptRow,
  decodeWorkflowActionOutboxRow,
  decodeWorkflowArtifactRow,
  type WorkflowRowDecoder,
} from "./workflow-store-rows";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import path from "node:path";
import { z } from "zod";
import {
  classifyBunSqliteError,
  env,
  isTemporarySqliteFailure,
  runBunSqliteTransaction,
  type PersistedDataError,
} from "@stanley2058/lilac-utils";
import { Result, TaggedError, type Result as ResultType } from "better-result";
import type { EvtAdapterMessageCreatedData } from "@stanley2058/lilac-event-bus";
import { deriveRequestDeliveryId } from "@stanley2058/lilac-event-bus/request-delivery-id";

import {
  captureRuntimeError,
  projectCapturedRuntimeError,
} from "@stanley2058/lilac-utils/runtime-error-format";
import { configureSqliteConnection } from "@stanley2058/lilac-utils/sqlite";
import {
  adaptToolResultToHost,
  captureToolOperation,
  preserveToolPanic,
} from "@stanley2058/lilac-utils/tool-result-adapters";
import {
  boundWorkflowText,
  canTransitionWorkflowOperation,
  canTransitionWorkflowRun,
  canTransitionWorkflowTrigger,
  canTransitionWorkflowWait,
  sameWorkflowProgressTarget,
  workflowOperationKindSchema,
  workflowOperationStateSchema,
  WORKFLOW_MANUAL_RECONCILIATION_DETAIL,
  type JsonValue,
  type WorkflowArtifactReference,
  type WorkflowOperation,
  type WorkflowOperationState,
  type WorkflowRevision,
  type WorkflowRevisionIdentity,
  type WorkflowRun,
  type WorkflowRunState,
  type WorkflowSurfaceAction,
  type WorkflowSurfaceBinding,
  type WorkflowTrigger,
  type WorkflowTriggerState,
  type WorkflowWait,
  type WorkflowWaitState,
} from "./workflow-domain";
import {
  applyWorkflowSchemaMigrations,
  WORKFLOW_SCHEMA_VERSION,
  type WorkflowMigrationError,
} from "./workflow-migrations";
import {
  type DecodedWorkflowActionOutboxEntry,
  type DecodedWorkflowRequestDispatch,
  type DecodedWorkflowRequestTerminalReceipt,
  type WorkflowPersistedRow,
  type WorkflowPersistenceDiagnostic,
} from "./workflow-persistence-codec";
import {
  workflowRequestPolicyIdentityProjection,
  type AuthorizedWorkflowRequest,
  type WorkflowRequestPolicy,
} from "./workflow-request-authority";
import { canonicalJson } from "./workflow-definition";
import { encodeWorkflowArtifactReference } from "./workflow-artifact-persistence-codec";
import { matchWorkflowReplyWait, workflowReplyMatchKey } from "./workflow-waits";
import { resolvedWorkflowAgentInputSchema } from "./workflow-operation-policy";

function resolveWorkflowDbPath(): string {
  return path.resolve(env.sqliteUrl);
}

const liveParentDeliverySnapshotRowSchema = z.object({
  pending_completion_count: z.number(),
  outstanding_run_count: z.number(),
});

const materializationAttemptRowSchema = z.object({
  materialization_attempt_count: z.number(),
});

export class DurableWorkflowSqliteDriverFailure extends TaggedError(
  "DurableWorkflowSqliteDriverFailure",
)<{
  readonly code: string;
  readonly message: string;
}> {}

export class DurableWorkflowInvariantViolation extends TaggedError(
  "DurableWorkflowInvariantViolation",
)<{
  readonly message: string;
}> {}

export type DurableWorkflowReadError = PersistedDataError | DurableWorkflowSqliteDriverFailure;

export function isTemporaryWorkflowStoreFailure(error: Error): boolean {
  const failure =
    error instanceof DurableWorkflowSqliteDriverFailure ? error : classifyBunSqliteError(error);
  return failure !== undefined && isTemporarySqliteFailure(failure);
}

/** Turns a temporary failure into a result. Handlers and timers use it, because what they throw ends Core. */
export async function captureTemporaryStoreFailure<T>(
  run: () => Promise<T>,
): Promise<ResultType<T, DurableWorkflowSqliteDriverFailure>> {
  const [settled] = await Promise.allSettled([(async () => await run())()]);
  if (settled.status === "fulfilled") return Result.ok(settled.value);
  const cause = projectCapturedRuntimeError(
    captureRuntimeError(settled.reason),
    "Opaque durable workflow failure",
  );
  if (!isTemporaryWorkflowStoreFailure(cause)) return adaptToolResultToHost(Result.err(cause));
  if (cause instanceof DurableWorkflowSqliteDriverFailure) return Result.err(cause);
  return Result.err(classifyWorkflowSqliteDriverFailure(cause)!);
}

/** A claim that the database cannot refresh now is not lost. */
function keepsClaim(refresh: () => boolean): boolean {
  const refreshed = captureToolOperation<boolean, Error>({
    run: refresh,
    fallback: "Opaque workflow claim failure",
    mapError: (cause) => cause,
  });
  return adaptToolResultToHost(
    refreshed.tryRecover((error) =>
      isTemporaryWorkflowStoreFailure(error) ? Result.ok(true) : Result.err(error),
    ),
  );
}

function classifyWorkflowSqliteDriverFailure(
  cause: Error,
): DurableWorkflowSqliteDriverFailure | undefined {
  const sqliteError = classifyBunSqliteError(cause);
  if (sqliteError === undefined) return undefined;
  return new DurableWorkflowSqliteDriverFailure({
    code: sqliteError.code,
    message: "Durable workflow SQLite operation failed",
  });
}

/**
 * Keep the seed separate so a session without children never builds the lookup. Materializing
 * the recursive join key lets SQLite index it instead of parsing every run for each descendant.
 */
const SUBAGENT_DESCENDANTS_SQL = `WITH RECURSIVE parents(run_row, parent_session_id) AS MATERIALIZED (
   SELECT rowid,json_extract(completion_target_json,'$.parentSessionId') FROM workflow_runs
   WHERE json_extract(completion_target_json,'$.kind')='live_parent'
 ), descendants(run_id, child_session_id) AS (
   SELECT run_id,json_extract(completion_target_json,'$.childSessionId') FROM workflow_runs
   WHERE json_extract(completion_target_json,'$.kind')='live_parent'
     AND (json_extract(completion_target_json,'$.parentSessionId')=?
       OR (?=1 AND json_extract(completion_target_json,'$.parentRequestId') IN (
         SELECT o.request_id FROM workflow_operations o
         JOIN workflow_runs w ON w.run_id=o.run_id
         WHERE w.origin_session_id=? AND o.request_id IS NOT NULL
           AND json_extract(w.completion_target_json,'$.kind')<>'live_parent')))
   UNION
   SELECT r.run_id,json_extract(r.completion_target_json,'$.childSessionId') FROM parents p
   JOIN descendants d ON p.parent_session_id=d.child_session_id
   JOIN workflow_runs r ON r.rowid=p.run_row
 )`;

const REFUSED_RETRY_MS = 1_000;

async function repeatWhileRefused<T>(run: () => T, retryMs: number): Promise<T> {
  for (;;) {
    const attempted = await captureTemporaryStoreFailure(async () => ({ value: run() }));
    const answered = attempted.unwrapOr(null);
    if (answered) return answered.value;
    await Bun.sleep(retryMs);
  }
}

export type WorkflowRequestTake = {
  readonly requestId: string;
  readonly sessionId: string;
  readonly platform: string;
  readonly runId: string;
  readonly operationId: string;
  readonly dispatchEpoch: string;
  readonly ownerId: string;
};

export type WorkflowRequestEnd = {
  readonly requestId: string;
  readonly runId: string;
  readonly operationId: string;
  readonly dispatchEpoch: string;
  readonly ownerId: string;
  readonly state: "resolved" | "failed" | "cancelled";
  readonly detail?: string;
  readonly output?: WorkflowOperation["output"];
  readonly resultArtifact?: WorkflowArtifactReference | null;
  readonly usage?: WorkflowOperation["usage"];
  readonly now: number;
};

export type SubagentFollowUp = { readonly firstRunId: string; readonly previousRunId: string };

function subagentDescendantBindings(parentSessionId: string, throughWorkflows = false) {
  return [parentSessionId, throughWorkflows ? 1 : 0, parentSessionId];
}

function captureWorkflowRead<T>(
  read: () => ResultType<T, PersistedDataError>,
): ResultType<T, DurableWorkflowReadError> {
  const captured = Result.try({
    try: read,
    catch: captureRuntimeError,
  });
  if (captured.isErr()) {
    const cause = preserveToolPanic(
      projectCapturedRuntimeError(captured.error, "Opaque durable workflow read failure"),
    );
    const failure = classifyWorkflowSqliteDriverFailure(cause);
    if (failure === undefined) return adaptToolResultToHost(Result.err(cause));
    return Result.err(failure);
  }
  return captured.value;
}

function adaptWorkflowTransactionResultToStoreHost<T, TError extends Error>(
  result: ResultType<T, TError | DurableWorkflowSqliteDriverFailure>,
): T {
  return adaptToolResultToHost(result);
}

function runWorkflowResultTransactionForStoreHost<T, TError extends Error>(
  db: Database,
  callback: () => ResultType<T, TError>,
): T {
  return adaptWorkflowTransactionResultToStoreHost(runWorkflowTransaction(db, callback));
}

function runWorkflowTransaction<T, TError extends Error>(
  db: Database,
  callback: () => ResultType<T, TError>,
): ResultType<T, TError | DurableWorkflowSqliteDriverFailure> {
  return runBunSqliteTransaction(db, callback, (cause) =>
    classifyWorkflowSqliteDriverFailure(cause),
  );
}

function runWorkflowTransactionForStoreHost<T>(db: Database, callback: () => T): T {
  return adaptWorkflowTransactionResultToStoreHost(
    runWorkflowTransaction(db, () => Result.ok(callback())),
  );
}

function adaptWorkflowMigrationResultToStartupHost(
  result: ResultType<void, WorkflowMigrationError>,
): void {
  adaptToolResultToHost(result);
}

function boundedLimit(limit: number | undefined): number {
  return Math.max(1, Math.min(1_000, limit ?? 100));
}

export type RunListPage = {
  readonly before?: { readonly createdAt: number; readonly runId: string };
  readonly terminal?: boolean;
};

const TERMINAL_RUN_STATE_SQL = "('succeeded','failed','cancelled')";

function runPageClauses(alias: string, page: RunListPage) {
  let sql = "";
  const bindings: (string | number)[] = [];
  if (page.terminal !== undefined)
    sql += ` AND ${alias}.state ${page.terminal ? "IN" : "NOT IN"} ${TERMINAL_RUN_STATE_SQL}`;
  if (page.before) {
    // A row value lets SQLite seek the (created_at, run_id) index columns to the cursor.
    sql += ` AND (${alias}.created_at, ${alias}.run_id) < (?, ?)`;
    bindings.push(page.before.createdAt, page.before.runId);
  }
  return { sql, bindings };
}

const workflowOperationProgressSummarySchema = z.object({
  phase: z.string().nullable(),
  kind: workflowOperationKindSchema,
  state: workflowOperationStateSchema,
  count: z.number().int().nonnegative(),
  startedCount: z.number().int().nonnegative(),
});

export type WorkflowOperationProgressSummary = z.infer<
  typeof workflowOperationProgressSummarySchema
>;

function revisionIdentityValues(identity: WorkflowRevisionIdentity): readonly string[] {
  return [
    identity.canonicalProjectId,
    identity.canonicalWorkspaceRoot,
    identity.scope,
    identity.normalizedPath,
    identity.sourceSha256,
    identity.inputSchemaSha256,
    identity.resourcePolicySha256,
    identity.runtimeVersion,
  ];
}

function encodeNullableWorkflowArtifactReference(
  reference: WorkflowArtifactReference | null,
): string | null {
  return reference === null ? null : encodeWorkflowArtifactReference(reference);
}

export type CreateWorkflowInvocationResult =
  | {
      status: "accepted";
      revision: WorkflowRevision;
      run: WorkflowRun;
      revisionCreated: boolean;
    }
  | {
      status: "rejected_capacity";
      activeRuns: number;
      limit: number;
    };

export class WorkflowInvocationInvalid extends TaggedError("WorkflowInvocationInvalid")<{
  readonly message: string;
}> {}

export class WorkflowInvocationConflict extends TaggedError("WorkflowInvocationConflict")<{
  readonly message: string;
}> {}

export type CreateWorkflowInvocationError =
  | PersistedDataError
  | DurableWorkflowSqliteDriverFailure
  | WorkflowInvocationInvalid
  | WorkflowInvocationConflict;

export const DEFAULT_MAX_ACTIVE_WORKFLOW_RUNS = 64;

export type ApplyWorkflowSurfaceActionResult =
  | {
      status: "applied";
      action: WorkflowSurfaceAction;
      runIds: string[];
    }
  | { status: "not_found" | "unauthorized" | "expired" | "consumed" | "stale" };

export class WorkflowSurfaceActionAtomicityConflict extends TaggedError(
  "WorkflowSurfaceActionAtomicityConflict",
)<{
  readonly stage: "consume" | "load-updated-run" | "insert-run-event" | "insert-progress-event";
  readonly message: string;
}> {}

export type ApplyWorkflowSurfaceActionError =
  | PersistedDataError
  | DurableWorkflowSqliteDriverFailure
  | WorkflowSurfaceActionAtomicityConflict;

export type WorkflowRequestTerminalReceipt = DecodedWorkflowRequestTerminalReceipt;

export type WorkflowRequestDispatchHandoff =
  /** The run was paused or ended, also by somebody who does not wait for the engine. */
  | { status: "stopped" }
  | { status: "receipt"; receipt: WorkflowRequestTerminalReceipt }
  | { status: "live"; dispatchEpoch: string; policy: WorkflowRequestPolicy }
  /** The prompt was sent, or may have been, and no runner works on the request at the moment. */
  | { status: "sent"; dispatchEpoch: string; policy: WorkflowRequestPolicy }
  /** The prompt was never sent, or an earlier request of the operation has it. */
  | { status: "stale"; dispatchEpoch: string; policy: WorkflowRequestPolicy }
  | { status: "fresh" };

/** Sent again after a crash, the prompt of a dispatch must stay the same delivery. */
export function workflowPromptDeliveryId(requestId: string, dispatchEpoch: string): string {
  return deriveRequestDeliveryId("workflow-prompt", requestId, dispatchEpoch);
}

export type WorkflowActionOutboxEntry = DecodedWorkflowActionOutboxEntry;

export type PendingWorkflowCancellation = {
  readonly requestId: string;
  readonly sessionId: string;
  readonly deliveryId: string;
  /** Null when the delivery ID does not name it. */
  readonly dispatchEpoch: string | null;
};

export type OrphanedLiveParentRun = {
  run: WorkflowRun;
  previousState: WorkflowRunState;
  cancelled: boolean;
};

/** Outlasts a Core outage, because Core reads the messages it did not acknowledge again at start. */
const ADAPTER_REPLY_DECISION_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

/** Stands for the run and the operation of a message that no wait consumed. */
const ROUTED_ADAPTER_EVENT_ID = "";

export type AdapterReplyDecision = {
  readonly consumedBy: { readonly runId: string; readonly operationId: string } | null;
  /** The waits that this call resolved. Empty when an earlier call decided. */
  readonly resolvedWaits: readonly WorkflowWait[];
};

export type DurableWorkflowStoreOptions = {
  readonly onPersistenceDiagnostic?: (diagnostic: WorkflowPersistenceDiagnostic) => void;
  readonly testHooks?: {
    readonly afterSurfaceActionStateChange?: () => void;
  };
};

const HAS_RECEIPT_SQL = `EXISTS (
  SELECT 1 FROM workflow_request_terminal_receipts receipt
  WHERE receipt.request_id = workflow_operations.request_id
)`;
const IS_DISPATCHED_SQL = `EXISTS (
  SELECT 1 FROM workflow_request_dispatches dispatch
  WHERE dispatch.request_id = workflow_operations.request_id AND dispatch.active = 1
)`;

function currentDispatchStatus(
  dispatch: Pick<DecodedWorkflowRequestDispatch, "ownerId" | "promptPublishedAt">,
): "live" | "sent" | "stale" {
  if (dispatch.ownerId !== null) return "live";
  return dispatch.promptPublishedAt === null ? "stale" : "sent";
}

export class DurableWorkflowStore {
  private readonly changeListeners = new Set<() => void>();

  subscribeChanges(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private notifyChanges(): void {
    for (const listener of this.changeListeners) listener();
  }

  private readonly db: Database;
  private readonly options: DurableWorkflowStoreOptions;
  private readonly pendingPersistenceDiagnostics: WorkflowPersistenceDiagnostic[] = [];
  private persistenceDiagnosticFlushQueued = false;

  constructor(dbPath?: string, options: DurableWorkflowStoreOptions = {}) {
    this.options = options;
    this.db = new Database(dbPath ?? resolveWorkflowDbPath());
    configureSqliteConnection(this.db);
    this.db.run("PRAGMA foreign_keys = ON");
    adaptWorkflowMigrationResultToStartupHost(applyWorkflowSchemaMigrations(this.db));
  }

  /**
   * Only one Core at a time uses a data directory, so every claim found at start belongs to a process
   * that has ended. Without this, the new process waits until each claim looks abandoned.
   */
  releaseClaimsOfEndedProcess(): void {
    runWorkflowTransactionForStoreHost(this.db, () => {
      this.db.run(`UPDATE workflow_runs SET claimed_at = 0 WHERE state = 'running'`);
      this.db.run(`UPDATE workflow_waits SET claimed_at = 0 WHERE state = 'claimed'`);
      this.db.run(
        `UPDATE workflow_triggers SET claimed_by = NULL, claimed_at = NULL
         WHERE claimed_at IS NOT NULL`,
      );
      this.db.run(
        `UPDATE workflow_request_dispatches SET owner_id = NULL, owner_heartbeat_at = NULL
         WHERE active = 1 AND owner_id IS NOT NULL`,
      );
      this.db.run("DELETE FROM workflow_wait_resolver_lease");
    });
  }

  close(): void {
    this.db.close();
  }

  private persistedRows(sql: string) {
    return this.db.query<WorkflowPersistedRow, SQLQueryBindings[]>(sql);
  }

  private queuePersistenceDiagnostic(error: PersistedDataError): void {
    this.pendingPersistenceDiagnostics.push({
      table: error.table,
      field: error.field,
      version: error.version,
      issueCode: error.issueCode,
      recordId: error.recordId.slice(0, 256),
    });
    if (this.persistenceDiagnosticFlushQueued) return;
    this.persistenceDiagnosticFlushQueued = true;
    queueMicrotask(() => {
      this.persistenceDiagnosticFlushQueued = false;
      for (const diagnostic of this.pendingPersistenceDiagnostics.splice(0)) {
        this.options.onPersistenceDiagnostic?.(diagnostic);
      }
    });
  }

  private decodeRow<T>(
    row: WorkflowPersistedRow,
    decoder: WorkflowRowDecoder<T>,
  ): ResultType<T, PersistedDataError> {
    const decoded = decoder({ row, schemaVersion: WORKFLOW_SCHEMA_VERSION });
    return decoded
      .map((value) => value.value)
      .mapError((error) => {
        this.queuePersistenceDiagnostic(error);
        return error;
      });
  }

  private decodeRows<T>(
    rows: readonly WorkflowPersistedRow[],
    decoder: WorkflowRowDecoder<T>,
  ): ResultType<T[], PersistedDataError> {
    return Result.gen(function* (this: DurableWorkflowStore) {
      const values: T[] = [];
      for (const row of rows) values.push(yield* this.decodeRow(row, decoder));
      return Result.ok(values);
    }, this);
  }

  getWorkflowArtifact(
    artifactId: string,
  ): ResultType<WorkflowArtifactReference | null, DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const row = this.persistedRows(
        "SELECT artifact_id, blob_ref_json, created_at FROM workflow_artifacts WHERE artifact_id = ?",
      ).get(artifactId);
      return row === null ? Result.ok(null) : this.decodeRow(row, decodeWorkflowArtifactRow);
    });
  }

  private ensureWorkflowArtifactReference(
    reference: WorkflowArtifactReference,
    createdAt: number,
  ): void {
    this.db
      .query(
        `INSERT INTO workflow_artifacts (artifact_id, blob_ref_json, created_at)
         VALUES (?, ?, ?) ON CONFLICT(artifact_id) DO NOTHING`,
      )
      .run(reference.artifactId, canonicalJson(reference.blobRef), createdAt);
    const stored = adaptToolResultToHost(this.getWorkflowArtifact(reference.artifactId));
    if (
      stored === null ||
      encodeWorkflowArtifactReference(stored) !== encodeWorkflowArtifactReference(reference)
    ) {
      adaptToolResultToHost(
        Result.err(
          new DurableWorkflowInvariantViolation({
            message: `Workflow artifact identity conflict: ${reference.artifactId}`,
          }),
        ),
      );
    }
  }

  registerWorkflowArtifact(
    reference: WorkflowArtifactReference,
    createdAt: number,
  ): ResultType<
    WorkflowArtifactReference,
    DurableWorkflowReadError | DurableWorkflowInvariantViolation
  > {
    return runWorkflowTransaction(this.db, () => {
      this.db
        .query(
          `INSERT INTO workflow_artifacts (artifact_id, blob_ref_json, created_at)
           VALUES (?, ?, ?) ON CONFLICT(artifact_id) DO NOTHING`,
        )
        .run(reference.artifactId, canonicalJson(reference.blobRef), createdAt);
      return this.getWorkflowArtifact(reference.artifactId).andThen((stored) => {
        if (stored === null) {
          return Result.err(
            new DurableWorkflowInvariantViolation({
              message: `Workflow artifact registration disappeared: ${reference.artifactId}`,
            }),
          );
        }
        return Result.ok(stored);
      });
    });
  }

  private getWorkflowArtifactPublication(
    objectId: string,
  ): ResultType<WorkflowArtifactReference | null, DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const row = this.persistedRows(
        `SELECT artifact_id, blob_ref_json, created_at
         FROM workflow_artifact_publications WHERE object_id = ?`,
      ).get(objectId);
      return row === null ? Result.ok(null) : this.decodeRow(row, decodeWorkflowArtifactRow);
    });
  }

  beginWorkflowArtifactPublication(
    reference: WorkflowArtifactReference,
    createdAt: number,
  ): ResultType<void, DurableWorkflowReadError | DurableWorkflowInvariantViolation> {
    return runWorkflowTransaction(this.db, () => {
      this.db.run(
        `INSERT INTO workflow_artifact_publications (object_id, artifact_id, blob_ref_json, created_at)
         VALUES (?, ?, ?, ?) ON CONFLICT(object_id) DO NOTHING`,
        [
          reference.blobRef.objectId,
          reference.artifactId,
          canonicalJson(reference.blobRef),
          createdAt,
        ],
      );
      return this.getWorkflowArtifactPublication(reference.blobRef.objectId).andThen((stored) => {
        if (
          stored === null ||
          encodeWorkflowArtifactReference(stored) !== encodeWorkflowArtifactReference(reference)
        ) {
          return Result.err(
            new DurableWorkflowInvariantViolation({
              message: `Workflow artifact publication identity conflict: ${reference.blobRef.objectId}`,
            }),
          );
        }
        return Result.ok(undefined);
      });
    });
  }

  listWorkflowArtifactPublications(
    limit = 100,
  ): ResultType<WorkflowArtifactReference[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const rows = this.persistedRows(
        `SELECT artifact_id, blob_ref_json, created_at FROM workflow_artifact_publications
         ORDER BY created_at, object_id LIMIT ?`,
      ).all(boundedLimit(limit));
      return this.decodeRows(rows, decodeWorkflowArtifactRow);
    });
  }

  completeWorkflowArtifactPublication(
    reference: WorkflowArtifactReference,
    createdAt: number,
  ): ResultType<
    WorkflowArtifactReference,
    DurableWorkflowReadError | DurableWorkflowInvariantViolation
  > {
    return runWorkflowTransaction(this.db, () => {
      const publication = this.getWorkflowArtifactPublication(reference.blobRef.objectId);
      if (publication.isErr()) return Result.err(publication.error);
      const expected = encodeWorkflowArtifactReference(reference);
      if (publication.value === null) {
        return this.getWorkflowArtifact(reference.artifactId).andThen((canonical) => {
          if (canonical !== null && encodeWorkflowArtifactReference(canonical) === expected) {
            return Result.ok(canonical);
          }
          return Result.err(
            new DurableWorkflowInvariantViolation({
              message: `Workflow artifact publication is not retained: ${reference.blobRef.objectId}`,
            }),
          );
        });
      }
      if (encodeWorkflowArtifactReference(publication.value) !== expected) {
        return Result.err(
          new DurableWorkflowInvariantViolation({
            message: `Workflow artifact publication identity conflict: ${reference.blobRef.objectId}`,
          }),
        );
      }
      const registered = this.registerWorkflowArtifact(reference, createdAt);
      if (registered.isErr()) return Result.err(registered.error);
      if (encodeWorkflowArtifactReference(registered.value) === expected) {
        this.db.run("DELETE FROM workflow_artifact_publications WHERE object_id = ?", [
          reference.blobRef.objectId,
        ]);
      }
      return Result.ok(registered.value);
    });
  }

  removeWorkflowArtifactPublication(
    reference: WorkflowArtifactReference,
  ): ResultType<void, DurableWorkflowReadError | DurableWorkflowInvariantViolation> {
    return runWorkflowTransaction(
      this.db,
      (): ResultType<void, DurableWorkflowReadError | DurableWorkflowInvariantViolation> => {
        const publication = this.getWorkflowArtifactPublication(reference.blobRef.objectId);
        if (publication.isErr()) return Result.err(publication.error);
        if (publication.value === null) return Result.ok(undefined);
        if (
          encodeWorkflowArtifactReference(publication.value) !==
          encodeWorkflowArtifactReference(reference)
        ) {
          return Result.err(
            new DurableWorkflowInvariantViolation({
              message: `Workflow artifact publication identity conflict: ${reference.blobRef.objectId}`,
            }),
          );
        }
        this.db.run("DELETE FROM workflow_artifact_publications WHERE object_id = ?", [
          reference.blobRef.objectId,
        ]);
        return Result.ok(undefined);
      },
    );
  }

  createRevision(revisionInput: WorkflowRevision): boolean {
    const revision = revisionInput;
    this.ensureWorkflowArtifactReference(revision.snapshotArtifact, revision.createdAt);
    const result = this.db
      .query(
        `INSERT INTO workflow_revisions (
          revision_id, canonical_project_id, canonical_workspace_root, scope,
          normalized_path, name, snapshot_artifact_id, source_sha256,
          input_schema_sha256, capability_sha256, metadata_json, input_schema_json,
          capabilities_json, limits_json, runtime_version, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT DO NOTHING`,
      )
      .run(
        revision.revisionId,
        revision.canonicalProjectId,
        revision.canonicalWorkspaceRoot,
        revision.scope,
        revision.normalizedPath,
        revision.name,
        encodeWorkflowArtifactReference(revision.snapshotArtifact),
        revision.sourceSha256,
        revision.inputSchemaSha256,
        revision.resourcePolicySha256,
        JSON.stringify(revision.metadata),
        JSON.stringify(revision.inputSchema),
        JSON.stringify(revision.resources),
        JSON.stringify(revision.limits),
        revision.runtimeVersion,
        revision.createdAt,
      );
    return result.changes === 1;
  }

  getRevision(revisionId: string): ResultType<WorkflowRevision | null, DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const row = this.persistedRows("SELECT * FROM workflow_revisions WHERE revision_id = ?").get(
        revisionId,
      );
      return row === null ? Result.ok(null) : this.decodeRow(row, decodeWorkflowRevisionRow);
    });
  }

  findRevisionByIdentity(
    identityInput: WorkflowRevisionIdentity,
  ): ResultType<WorkflowRevision | null, DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const row = this.persistedRows(
        `SELECT * FROM workflow_revisions WHERE
          canonical_project_id = ? AND canonical_workspace_root = ? AND scope = ? AND
          normalized_path = ? AND source_sha256 = ? AND input_schema_sha256 = ? AND
          capability_sha256 = ? AND runtime_version = ?`,
      ).get(...revisionIdentityValues(identityInput));
      return row === null ? Result.ok(null) : this.decodeRow(row, decodeWorkflowRevisionRow);
    });
  }

  createRun(runInput: WorkflowRun): boolean {
    const run = runInput;
    if (run.resultArtifact) {
      this.ensureWorkflowArtifactReference(run.resultArtifact, run.createdAt);
    }
    const result = this.db
      .query(
        `INSERT INTO workflow_runs (
          run_id, revision_id, state, input_schema_json, args_json,
          args_sha256, origin_request_id, origin_session_id, origin_client,
          origin_user_id, origin_project_cwd,
          completion_target_json, progress_target_json, terminal_detail, result_json,
          result_artifact_id, claimed_by, claimed_at, created_at, started_at,
          updated_at, terminal_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO NOTHING`,
      )
      .run(
        run.runId,
        run.revisionId,
        run.state,
        JSON.stringify(run.inputSchemaSnapshot),
        JSON.stringify(run.args),
        run.argsSha256,
        run.origin.requestId,
        run.origin.sessionId,
        run.origin.client,
        run.origin.userId,
        run.origin.projectCwd,
        JSON.stringify(run.completionTarget),
        run.progressTarget === null ? null : JSON.stringify(run.progressTarget),
        run.terminalDetail,
        run.result === null ? null : JSON.stringify(run.result),
        run.resultArtifact === null ? null : encodeWorkflowArtifactReference(run.resultArtifact),
        run.claimedBy,
        run.claimedAt,
        run.createdAt,
        run.startedAt,
        run.updatedAt,
        run.terminalAt,
      );
    // SQLite includes the live-parent delivery trigger in the statement change count.
    return result.changes >= 1;
  }

  getRun(runId: string): ResultType<WorkflowRun | null, DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const row = this.persistedRows("SELECT * FROM workflow_runs WHERE run_id = ?").get(runId);
      return row === null ? Result.ok(null) : this.decodeRow(row, decodeWorkflowRunRow);
    });
  }

  listRuns(options?: {
    state?: WorkflowRunState;
    canonicalProjectId?: string;
    limit?: number;
  }): ResultType<WorkflowRun[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const clauses: string[] = [];
      const bindings: string[] = [];
      if (options?.state) {
        clauses.push("workflow_runs.state = ?");
        bindings.push(options.state);
      }
      if (options?.canonicalProjectId) {
        clauses.push("workflow_revisions.canonical_project_id = ?");
        bindings.push(options.canonicalProjectId);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = this.persistedRows(
        `SELECT workflow_runs.* FROM workflow_runs
         JOIN workflow_revisions ON workflow_revisions.revision_id = workflow_runs.revision_id
         ${where} ORDER BY workflow_runs.created_at DESC LIMIT ?`,
      ).all(...bindings, boundedLimit(options?.limit));
      return this.decodeRows(rows, decodeWorkflowRunRow);
    });
  }

  /** Subagent runs belong to their parent's panel, so this leaves them out. */
  listTopLevelRuns(options: {
    states: readonly WorkflowRunState[];
    before?: { createdAt: number; runId: string };
    nativeOnly?: boolean;
    /** Case-insensitive substring of the workflow name. */
    nameQuery?: string;
    limit: number;
  }): ResultType<WorkflowRun[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const clauses = [
        `json_extract(completion_target_json, '$.kind') <> 'live_parent'`,
        `state IN (${options.states.map(() => "?").join(",")})`,
      ];
      const bindings: (string | number)[] = [...options.states];
      if (options.nativeOnly)
        clauses.push(`json_extract(progress_target_json, '$.platform') = 'native'`);
      if (options.nameQuery) {
        clauses.push(
          "revision_id IN (SELECT revision_id FROM workflow_revisions WHERE instr(lower(name), lower(?)) > 0)",
        );
        bindings.push(options.nameQuery);
      }
      if (options.before) {
        clauses.push("(created_at < ? OR (created_at = ? AND run_id < ?))");
        bindings.push(options.before.createdAt, options.before.createdAt, options.before.runId);
      }
      const rows = this.persistedRows(
        `SELECT * FROM workflow_runs WHERE ${clauses.join(" AND ")}
         ORDER BY created_at DESC, run_id DESC LIMIT ?`,
      ).all(...bindings, boundedLimit(options.limit));
      return this.decodeRows(rows, decodeWorkflowRunRow);
    });
  }

  listRunsWithExpiredClaims(input: {
    staleBefore: number;
    limit?: number;
  }): ResultType<WorkflowRun[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const rows = this.persistedRows(
        `SELECT * FROM workflow_runs
         WHERE state = 'running' AND claimed_at IS NOT NULL AND claimed_at <= ?
         ORDER BY claimed_at, run_id LIMIT ?`,
      ).all(input.staleBefore, boundedLimit(input.limit));
      return this.decodeRows(rows, decodeWorkflowRunRow);
    });
  }

  countActiveRuns(): number {
    const row = this.db
      .query<{ count: number }, []>(
        `SELECT COUNT(*) AS count FROM workflow_runs
         WHERE state NOT IN ('succeeded', 'failed', 'cancelled')`,
      )
      .get();
    return row?.count ?? 0;
  }

  listRunsNeedingProjectionReconciliation(options?: {
    readonly limit?: number;
    readonly after?: { readonly updatedAt: number; readonly runId: string };
  }): ResultType<WorkflowRun[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const cursorClause = options?.after
        ? `AND (
             workflow_runs.updated_at > ?
             OR (workflow_runs.updated_at = ? AND workflow_runs.run_id > ?)
           )`
        : "";
      const cursorBindings = options?.after
        ? [options.after.updatedAt, options.after.updatedAt, options.after.runId]
        : [];
      const rows = this.persistedRows(
        `SELECT workflow_runs.* FROM workflow_runs
         LEFT JOIN workflow_surface_bindings
           ON workflow_surface_bindings.run_id = workflow_runs.run_id
         WHERE workflow_runs.progress_target_json IS NOT NULL
           AND (
             workflow_runs.state NOT IN ('succeeded', 'failed', 'rejected', 'cancelled')
             OR workflow_surface_bindings.run_id IS NULL
             OR workflow_surface_bindings.next_attempt_at = 0
             OR workflow_surface_bindings.permanent_failure_json IS NOT NULL
           )
           ${cursorClause}
          ORDER BY workflow_runs.updated_at, workflow_runs.run_id LIMIT ?`,
      ).all(...cursorBindings, boundedLimit(options?.limit));
      return this.decodeRows(rows, decodeWorkflowRunRow);
    });
  }

  createInvocation(input: {
    revision: WorkflowRevision;
    run: WorkflowRun;
    idempotency?: { key: string; fingerprintSha256: string };
    maxActiveRuns?: number;
  }): ResultType<CreateWorkflowInvocationResult, CreateWorkflowInvocationError> {
    const revision = input.revision;
    const requestedRun = input.run;
    if (requestedRun.revisionId !== revision.revisionId) {
      return Result.err(
        new WorkflowInvocationInvalid({
          message: "Run revisionId must match the requested revision",
        }),
      );
    }
    if (requestedRun.state !== "queued" && requestedRun.state !== "failed") {
      return Result.err(
        new WorkflowInvocationInvalid({ message: "Workflow invocations must be queued or failed" }),
      );
    }
    const maxActiveRuns = input.maxActiveRuns ?? DEFAULT_MAX_ACTIVE_WORKFLOW_RUNS;
    if (!Number.isInteger(maxActiveRuns) || maxActiveRuns <= 0) {
      return Result.err(
        new WorkflowInvocationInvalid({ message: "Maximum active workflow runs must be positive" }),
      );
    }

    return runBunSqliteTransaction(
      this.db,
      (): ResultType<CreateWorkflowInvocationResult, CreateWorkflowInvocationError> => {
        const acceptNewInvocation = (): ResultType<
          CreateWorkflowInvocationResult,
          CreateWorkflowInvocationError
        > => {
          const activeRuns = this.countActiveRuns();
          if (activeRuns >= maxActiveRuns) {
            return Result.ok<CreateWorkflowInvocationResult>({
              status: "rejected_capacity",
              activeRuns,
              limit: maxActiveRuns,
            });
          }
          const revisionCreated = this.createRevision(revision);
          const storedRevisionRow = this.persistedRows(
            `SELECT * FROM workflow_revisions WHERE
              canonical_project_id = ? AND canonical_workspace_root = ? AND scope = ? AND
              normalized_path = ? AND source_sha256 = ? AND input_schema_sha256 = ? AND
              capability_sha256 = ? AND runtime_version = ?`,
          ).get(...revisionIdentityValues(revision));
          if (storedRevisionRow === null) {
            return Result.err(
              new WorkflowInvocationConflict({
                message: "Workflow revision was not persisted",
              }),
            );
          }
          const storedRevisionResult = this.decodeRow(storedRevisionRow, decodeWorkflowRevisionRow);
          if (storedRevisionResult.isErr()) return Result.err(storedRevisionResult.error);
          const storedRevision = storedRevisionResult.value;
          if (storedRevision.revisionId !== revision.revisionId) {
            return Result.err(
              new WorkflowInvocationConflict({
                message: "Workflow revision identity already belongs to another revision",
              }),
            );
          }
          const run = requestedRun;
          if (!this.createRun(run)) {
            return Result.err(
              new WorkflowInvocationConflict({
                message: "Workflow run already exists",
              }),
            );
          }
          if (input.idempotency) {
            this.db.run(
              `INSERT INTO workflow_invocation_receipts (
             idempotency_key, run_id, fingerprint_sha256, created_at
           ) VALUES (?, ?, ?, ?)`,
              [
                input.idempotency.key,
                run.runId,
                input.idempotency.fingerprintSha256,
                run.createdAt,
              ],
            );
          }
          return Result.ok<CreateWorkflowInvocationResult>({
            status: "accepted",
            revision: storedRevision,
            run,
            revisionCreated,
          });
        };

        if (!input.idempotency) return acceptNewInvocation();
        const idempotency = input.idempotency;
        const receipt = this.db
          .query<{ run_id: string; fingerprint_sha256: string }, [string]>(
            "SELECT run_id, fingerprint_sha256 FROM workflow_invocation_receipts WHERE idempotency_key = ?",
          )
          .get(idempotency.key);
        if (!receipt) return acceptNewInvocation();
        if (receipt.fingerprint_sha256 !== idempotency.fingerprintSha256) {
          return Result.err(
            new WorkflowInvocationConflict({
              message: "Workflow idempotency key was reused with different invocation input",
            }),
          );
        }
        const existingRunRow = this.persistedRows(
          "SELECT * FROM workflow_runs WHERE run_id = ?",
        ).get(receipt.run_id);
        if (existingRunRow === null) {
          return Result.err(
            new WorkflowInvocationConflict({
              message: "Workflow invocation receipt references missing durable records",
            }),
          );
        }
        const existingRunResult = this.decodeRow(existingRunRow, decodeWorkflowRunRow);
        if (existingRunResult.isErr()) return Result.err(existingRunResult.error);
        const existingRun = existingRunResult.value;
        const existingRevisionRow = this.persistedRows(
          "SELECT * FROM workflow_revisions WHERE revision_id = ?",
        ).get(existingRun.revisionId);
        if (existingRevisionRow === null) {
          return Result.err(
            new WorkflowInvocationConflict({
              message: "Workflow invocation receipt references missing durable records",
            }),
          );
        }
        const existingRevision = this.decodeRow(existingRevisionRow, decodeWorkflowRevisionRow);
        if (existingRevision.isErr()) return Result.err(existingRevision.error);
        return Result.ok<CreateWorkflowInvocationResult>({
          status: "accepted",
          run: existingRun,
          revision: existingRevision.value,
          revisionCreated: false,
        });
      },
      classifyWorkflowSqliteDriverFailure,
    );
  }

  getInvocationRunId(idempotencyKey: string): ResultType<string | null, DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const receipt = this.db
        .query<{ run_id: string }, [string]>(
          "SELECT run_id FROM workflow_invocation_receipts WHERE idempotency_key = ?",
        )
        .get(idempotencyKey);
      return Result.ok(receipt?.run_id ?? null);
    });
  }

  /**
   * Pages hold 100 runs plus one that signals another page. `terminal` keeps only ended (true) or
   * unended (false) runs. `throughWorkflows` also follows subagents that agent steps of scripted
   * workflows started from the session delegated.
   */
  listSubagentRuns(
    parentSessionId: string,
    offset = 0,
    options: RunListPage & { readonly throughWorkflows?: boolean } = {},
  ): ResultType<WorkflowRun[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const page = runPageClauses("r", options);
      const rows = this.persistedRows(
        `${SUBAGENT_DESCENDANTS_SQL} SELECT r.* FROM workflow_runs r JOIN descendants d ON d.run_id=r.run_id
         WHERE 1=1${page.sql}
         ORDER BY r.created_at DESC,r.run_id DESC LIMIT 101 OFFSET ?`,
      ).all(
        ...subagentDescendantBindings(parentSessionId, options.throughWorkflows),
        ...page.bindings,
        offset,
      );
      return this.decodeRows(rows, decodeWorkflowRunRow);
    });
  }

  /**
   * Runs that start their child session are left out. Insert order breaks timestamp ties, since run
   * IDs are random.
   */
  listSubagentFollowUps(
    parentSessionId: string,
    runIds: readonly string[],
  ): ResultType<Map<string, SubagentFollowUp>, DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      if (runIds.length === 0) return Result.ok(new Map());
      const rows = this.db
        .query<
          { run_id: string; first_run_id: string; previous_run_id: string },
          SQLQueryBindings[]
        >(
          `${SUBAGENT_DESCENDANTS_SQL} SELECT run_id,first_run_id,previous_run_id FROM (
             SELECT r.run_id,
               FIRST_VALUE(r.run_id) OVER session AS first_run_id,
               LAG(r.run_id) OVER session AS previous_run_id
             FROM workflow_runs r JOIN descendants d ON d.run_id=r.run_id
             WINDOW session AS (PARTITION BY d.child_session_id ORDER BY r.created_at,r.rowid)
           ) WHERE previous_run_id IS NOT NULL AND run_id IN (SELECT value FROM json_each(?))`,
        )
        .all(...subagentDescendantBindings(parentSessionId), JSON.stringify(runIds));
      return Result.ok(
        new Map(
          rows.map((row) => [
            row.run_id,
            { firstRunId: row.first_run_id, previousRunId: row.previous_run_id },
          ]),
        ),
      );
    });
  }

  listRunsByOriginUser(
    input: {
      client: string;
      userIds: readonly string[];
      kind: "subagent" | "workflow";
      canonicalProjectId?: string;
      limit: number;
    } & RunListPage,
  ): ResultType<WorkflowRun[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      if (input.userIds.length === 0) return Result.ok([]);
      const page = runPageClauses("r", input);
      const kind =
        input.kind === "subagent"
          ? ` AND json_extract(r.completion_target_json,'$.kind')='live_parent'`
          : ` AND json_extract(r.completion_target_json,'$.kind')<>'live_parent'`;
      const project = input.canonicalProjectId
        ? ` AND r.revision_id IN (SELECT revision_id FROM workflow_revisions WHERE canonical_project_id = ?)`
        : "";
      const rows = this.persistedRows(
        `SELECT r.* FROM workflow_runs r
         WHERE r.origin_client = ? AND r.origin_user_id IN (${input.userIds.map(() => "?").join(",")})
         ${kind}${project}${page.sql}
         ORDER BY r.created_at DESC, r.run_id DESC LIMIT ?`,
      ).all(
        input.client,
        ...input.userIds,
        ...(input.canonicalProjectId ? [input.canonicalProjectId] : []),
        ...page.bindings,
        boundedLimit(input.limit),
      );
      return this.decodeRows(rows, decodeWorkflowRunRow);
    });
  }

  listActiveLiveParentRuns(
    parentRequestId: string,
    limit = 1_000,
  ): ResultType<WorkflowRun[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const rows = this.persistedRows(
        `SELECT workflow_runs.* FROM workflow_runs
         JOIN workflow_completion_deliveries
           ON workflow_completion_deliveries.run_id = workflow_runs.run_id
         WHERE workflow_completion_deliveries.parent_request_id = ?
           AND workflow_completion_deliveries.state = 'pending'
            AND workflow_runs.state NOT IN ('succeeded', 'failed', 'cancelled')
         ORDER BY workflow_runs.created_at, workflow_runs.run_id LIMIT ?`,
      ).all(parentRequestId, boundedLimit(limit));
      return this.decodeRows(rows, decodeWorkflowRunRow);
    });
  }

  getLiveParentDeliverySnapshot(parentRequestId: string): {
    pendingCompletionCount: number;
    outstandingRunCount: number;
  } {
    const raw = this.db
      .query(
        `SELECT
           COALESCE(SUM(CASE
             WHEN workflow_runs.state IN ('succeeded', 'failed', 'cancelled')
              AND COALESCE(
                json_extract(workflow_runs.completion_target_json, '$.deferredDelivery'), 1
              ) = 1
             THEN 1 ELSE 0 END), 0) AS pending_completion_count,
           COALESCE(SUM(CASE
             WHEN workflow_runs.state NOT IN ('succeeded', 'failed', 'cancelled')
             THEN 1 ELSE 0 END), 0) AS outstanding_run_count
         FROM workflow_runs
         JOIN workflow_completion_deliveries
           ON workflow_completion_deliveries.run_id = workflow_runs.run_id
         WHERE workflow_completion_deliveries.parent_request_id = ?
           AND workflow_completion_deliveries.state = 'pending'`,
      )
      .get(parentRequestId);
    const row = liveParentDeliverySnapshotRowSchema.parse(raw);
    return {
      pendingCompletionCount: row.pending_completion_count,
      outstandingRunCount: row.outstanding_run_count,
    };
  }

  listPendingLiveParentCompletions(
    parentRequestId: string,
    limit = 1_000,
    includeSynchronous = false,
  ): ResultType<WorkflowRun[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const rows = this.persistedRows(
        `SELECT workflow_runs.* FROM workflow_runs
         JOIN workflow_completion_deliveries
           ON workflow_completion_deliveries.run_id = workflow_runs.run_id
          WHERE workflow_completion_deliveries.parent_request_id = ?
            AND workflow_completion_deliveries.state = 'pending'
            AND (? = 1 OR COALESCE(
              json_extract(workflow_runs.completion_target_json, '$.deferredDelivery'), 1
            ) = 1)
             AND workflow_runs.state IN ('succeeded', 'failed', 'cancelled')
         ORDER BY workflow_runs.terminal_at, workflow_runs.created_at, workflow_runs.run_id LIMIT ?`,
      ).all(parentRequestId, includeSynchronous ? 1 : 0, boundedLimit(limit));
      return this.decodeRows(rows, decodeWorkflowRunRow);
    });
  }

  getLiveParentDeliveryState(
    runId: string,
  ): "pending" | "delivered" | "fallback" | "orphaned" | null {
    const row = this.db
      .query<{ state: string }, [string]>(
        "SELECT state FROM workflow_completion_deliveries WHERE run_id = ?",
      )
      .get(runId);
    if (!row) return null;
    return z.enum(["pending", "delivered", "fallback", "orphaned"]).parse(row.state);
  }

  reconcileOrphanedLiveParentRuns(input: {
    resolvableParentRequestIds: readonly string[];
    now: number;
    detail: string;
  }): OrphanedLiveParentRun[] {
    return runWorkflowResultTransactionForStoreHost<
      OrphanedLiveParentRun[],
      DurableWorkflowReadError | DurableWorkflowInvariantViolation
    >(this.db, () => {
      const pendingRows = this.persistedRows(
        `SELECT workflow_runs.* FROM workflow_runs
           JOIN workflow_completion_deliveries
             ON workflow_completion_deliveries.run_id = workflow_runs.run_id
           WHERE workflow_completion_deliveries.state = 'pending'
           ORDER BY workflow_runs.created_at, workflow_runs.run_id`,
      ).all();
      const pendingRunsResult = this.decodeRows(pendingRows, decodeWorkflowRunRow);
      if (pendingRunsResult.isErr()) return Result.err(pendingRunsResult.error);
      const pendingRuns = pendingRunsResult.value;
      const resolvableRequestIds = new Set(input.resolvableParentRequestIds);
      const retainedRunIds = new Set<string>();

      const durableRootRequestRows = this.db
        .query<{ request_id: string }, []>(
          `SELECT workflow_operations.request_id FROM workflow_operations
           JOIN workflow_runs ON workflow_runs.run_id = workflow_operations.run_id
           WHERE workflow_operations.kind = 'agent'
             AND workflow_operations.request_id IS NOT NULL
             AND workflow_operations.state NOT IN ('succeeded', 'failed', 'cancelled', 'timed_out')
             AND workflow_runs.state NOT IN ('succeeded', 'failed', 'cancelled')
             AND json_extract(workflow_runs.completion_target_json, '$.kind') <> 'live_parent'`,
        )
        .all();
      for (const row of durableRootRequestRows) resolvableRequestIds.add(row.request_id);
      const liveParentRequestRows = this.db
        .query<{ run_id: string; request_id: string }, []>(
          `SELECT workflow_operations.run_id, workflow_operations.request_id
           FROM workflow_operations
           JOIN workflow_completion_deliveries
             ON workflow_completion_deliveries.run_id = workflow_operations.run_id
           WHERE workflow_completion_deliveries.state = 'pending'
             AND workflow_operations.kind = 'agent'
             AND workflow_operations.request_id IS NOT NULL
             AND workflow_operations.state NOT IN ('succeeded', 'failed', 'cancelled', 'timed_out')`,
        )
        .all();
      const activeRequestIdsByRun = new Map<string, string[]>();
      for (const row of liveParentRequestRows) {
        const requestIds = activeRequestIdsByRun.get(row.run_id) ?? [];
        requestIds.push(row.request_id);
        activeRequestIdsByRun.set(row.run_id, requestIds);
      }

      let changed = true;
      while (changed) {
        changed = false;
        for (const run of pendingRuns) {
          if (
            retainedRunIds.has(run.runId) ||
            run.completionTarget.kind !== "live_parent" ||
            !resolvableRequestIds.has(run.completionTarget.parentRequestId)
          ) {
            continue;
          }
          retainedRunIds.add(run.runId);
          changed = true;
          if (["succeeded", "failed", "cancelled"].includes(run.state)) continue;
          for (const requestId of activeRequestIdsByRun.get(run.runId) ?? []) {
            resolvableRequestIds.add(requestId);
          }
        }
      }

      const orphaned: OrphanedLiveParentRun[] = [];
      for (const run of pendingRuns) {
        if (retainedRunIds.has(run.runId)) continue;
        const terminal = ["succeeded", "failed", "cancelled"].includes(run.state);
        if (!terminal) {
          this.db.run(
            `UPDATE workflow_operations SET state = 'cancelled', error = ?, terminal_at = ?,
             claimed_by = NULL, claimed_at = NULL, updated_at = ?
             WHERE run_id = ? AND state IN ('queued', 'dispatched', 'running', 'blocked')`,
            [input.detail, input.now, input.now, run.runId],
          );
          this.db.run(
            `UPDATE workflow_waits SET state = 'cancelled', claimed_by = NULL, claimed_at = NULL,
             resolved_at = ?, updated_at = ?
             WHERE run_id = ? AND state IN ('pending', 'claimed')`,
            [input.now, input.now, run.runId],
          );
          this.db.run(
            `UPDATE workflow_request_dispatches SET active = 0, owner_id = NULL,
             owner_heartbeat_at = NULL, updated_at = ?
             WHERE run_id = ? AND active = 1`,
            [input.now, run.runId],
          );
          this.db.run(
            `UPDATE workflow_runs SET state = 'cancelled', terminal_detail = ?, terminal_at = ?,
             claimed_by = NULL, claimed_at = NULL, updated_at = ?
             WHERE run_id = ? AND state = ?`,
            [input.detail, input.now, input.now, run.runId, run.state],
          );
        }
        const delivery = this.db
          .query(
            `UPDATE workflow_completion_deliveries
             SET state = 'orphaned', delivered_at = ?, updated_at = ?
             WHERE run_id = ? AND state = 'pending'`,
          )
          .run(input.now, input.now, run.runId);
        if (delivery.changes !== 1) continue;
        const updatedRow = this.persistedRows("SELECT * FROM workflow_runs WHERE run_id = ?").get(
          run.runId,
        );
        if (updatedRow === null) {
          return Result.err(
            new DurableWorkflowInvariantViolation({
              message: `Orphaned workflow run disappeared: ${run.runId}`,
            }),
          );
        }
        const updatedResult = this.decodeRow(updatedRow, decodeWorkflowRunRow);
        if (updatedResult.isErr()) return Result.err(updatedResult.error);
        orphaned.push({
          run: updatedResult.value,
          previousState: run.state,
          cancelled: !terminal,
        });
      }
      return Result.ok(orphaned);
    });
  }

  markLiveParentCompletionDelivered(runId: string, now: number): boolean {
    return (
      this.db
        .query(
          `UPDATE workflow_completion_deliveries
           SET state = 'delivered', delivered_at = ?, updated_at = ?
           WHERE run_id = ? AND state = 'pending'`,
        )
        .run(now, now, runId).changes === 1
    );
  }

  recordLiveParentCompletionMaterializationFailure(input: {
    runId: string;
    error: string;
    now: number;
  }): number | null {
    return runWorkflowTransactionForStoreHost(this.db, () => {
      const updated = this.db
        .query(
          `UPDATE workflow_completion_deliveries
           SET materialization_attempt_count = materialization_attempt_count + 1,
               materialization_error = ?, updated_at = ?
           WHERE run_id = ? AND state = 'pending'`,
        )
        .run(input.error.slice(0, 2_000), input.now, input.runId);
      if (updated.changes !== 1) return null;
      const raw = this.db
        .query(
          `SELECT materialization_attempt_count
           FROM workflow_completion_deliveries WHERE run_id = ?`,
        )
        .get(input.runId);
      return materializationAttemptRowSchema.parse(raw).materialization_attempt_count;
    });
  }

  clearLiveParentCompletionMaterializationFailure(runId: string, now: number): boolean {
    return (
      this.db
        .query(
          `UPDATE workflow_completion_deliveries
           SET materialization_attempt_count = 0, materialization_error = NULL, updated_at = ?
           WHERE run_id = ? AND state = 'pending'
             AND (materialization_attempt_count <> 0 OR materialization_error IS NOT NULL)`,
        )
        .run(now, runId).changes === 1
    );
  }

  transitionRun(input: {
    runId: string;
    from: WorkflowRunState;
    to: WorkflowRunState;
    now: number;
    detail?: string | null;
    result?: WorkflowRun["result"];
    resultArtifact?: WorkflowArtifactReference | null;
  }): boolean {
    if (!canTransitionWorkflowRun(input.from, input.to)) {
      return false;
    }
    const current = adaptToolResultToHost(this.getRun(input.runId));
    if (!current) return false;
    if (current.state === input.to) return true;
    if (current.state !== input.from) return false;
    if (input.resultArtifact) {
      this.ensureWorkflowArtifactReference(input.resultArtifact, input.now);
    }
    if (input.from === "paused" && input.to === "queued") {
      return runWorkflowTransactionForStoreHost(this.db, () => {
        const paused = adaptToolResultToHost(this.getRun(input.runId));
        if (!paused || paused.state !== "paused") return false;
        if (!this.preparePausedOperationsForResume(input.runId, input.now)) return false;
        return (
          this.db
            .query(
              `UPDATE workflow_runs SET state = 'queued', terminal_detail = ?, updated_at = ?
               WHERE run_id = ? AND state = 'paused'`,
            )
            .run(input.detail ?? paused.terminalDetail, input.now, input.runId).changes === 1
        );
      });
    }
    const terminal = ["succeeded", "failed", "rejected", "cancelled"].includes(input.to);
    let resultJson: string | null;
    if (input.result === undefined) {
      resultJson = current.result === null ? null : JSON.stringify(current.result);
    } else if (input.result === null) {
      resultJson = null;
    } else {
      resultJson = JSON.stringify(input.result);
    }
    const result = this.db
      .query(
        `UPDATE workflow_runs SET state = ?, terminal_detail = ?, result_json = ?,
          result_artifact_id = ?, started_at = CASE WHEN ? = 'running' THEN COALESCE(started_at, ?) ELSE started_at END,
          terminal_at = CASE WHEN ? THEN ? ELSE terminal_at END, updated_at = ?
         WHERE run_id = ? AND state = ?`,
      )
      .run(
        input.to,
        input.detail ?? current.terminalDetail,
        resultJson,
        input.resultArtifact === undefined
          ? encodeNullableWorkflowArtifactReference(current.resultArtifact)
          : encodeNullableWorkflowArtifactReference(input.resultArtifact),
        input.to,
        input.now,
        terminal,
        input.now,
        input.now,
        input.runId,
        input.from,
      );
    return result.changes === 1;
  }

  terminalizeRun(input: {
    runId: string;
    from: "running";
    to: "succeeded" | "failed";
    ownerId: string;
    now: number;
    detail: string;
    result: WorkflowRun["result"];
    resultArtifact: WorkflowArtifactReference | null;
  }): boolean {
    return runWorkflowTransactionForStoreHost(this.db, () => {
      if (input.resultArtifact) {
        this.ensureWorkflowArtifactReference(input.resultArtifact, input.now);
      }
      const run = adaptToolResultToHost(this.getRun(input.runId));
      if (!run || run.state !== input.from || run.claimedBy !== input.ownerId) return false;
      const detail = boundWorkflowText(input.detail);
      const activeCount = this.db
        .query<{ count: number }, [string]>(
          `SELECT COUNT(*) AS count FROM workflow_operations
           WHERE run_id = ? AND state IN ('queued', 'dispatched', 'running', 'blocked')`,
        )
        .get(input.runId)?.count;
      if (input.to === "succeeded" && activeCount !== 0) return false;
      if (input.to === "failed") {
        this.db.run(
          `UPDATE workflow_operations SET state = 'cancelled', error = ?, terminal_at = ?,
           updated_at = ? WHERE run_id = ? AND state IN ('queued', 'dispatched', 'running', 'blocked')`,
          [detail, input.now, input.now, input.runId],
        );
      }
      this.db.run(
        `UPDATE workflow_waits SET state = 'cancelled', claimed_by = NULL, claimed_at = NULL,
         resolved_at = ?, updated_at = ?
         WHERE run_id = ? AND state IN ('pending', 'claimed')`,
        [input.now, input.now, input.runId],
      );
      this.db.run(
        `UPDATE workflow_request_dispatches SET active = 0, updated_at = ?
         WHERE run_id = ? AND active = 1`,
        [input.now, input.runId],
      );
      const result = this.db
        .query(
          `UPDATE workflow_runs SET state = ?, terminal_detail = ?, result_json = ?,
           result_artifact_id = ?, terminal_at = ?, updated_at = ?
           WHERE run_id = ? AND state = 'running' AND claimed_by = ?`,
        )
        .run(
          input.to,
          detail,
          input.result === null ? null : JSON.stringify(input.result),
          input.resultArtifact === null
            ? null
            : encodeWorkflowArtifactReference(input.resultArtifact),
          input.now,
          input.now,
          input.runId,
          input.ownerId,
        );
      return result.changes === 1;
    });
  }

  cancelRunAndChildren(input: { runId: string; now: number; detail: string }): WorkflowRun | null {
    return runWorkflowTransactionForStoreHost(this.db, () =>
      this.cancelRunAndChildrenInTransaction(input),
    );
  }

  cancelLiveParentRunsAndSuppress(input: {
    parentRequestId: string;
    now: number;
    detail: string;
  }): OrphanedLiveParentRun[] {
    return runWorkflowTransactionForStoreHost(this.db, () => {
      const rows = this.persistedRows(
        `SELECT workflow_runs.* FROM workflow_runs
           JOIN workflow_completion_deliveries
             ON workflow_completion_deliveries.run_id = workflow_runs.run_id
           WHERE workflow_completion_deliveries.parent_request_id = ?
             AND workflow_completion_deliveries.state = 'pending'
             AND workflow_runs.state NOT IN ('succeeded', 'failed', 'cancelled')
           ORDER BY workflow_runs.created_at, workflow_runs.run_id`,
      ).all(input.parentRequestId);
      const runs = adaptToolResultToHost(this.decodeRows(rows, decodeWorkflowRunRow));
      const cancelled: OrphanedLiveParentRun[] = [];
      for (const run of runs) {
        const updated = this.cancelRunAndChildrenInTransaction({
          runId: run.runId,
          now: input.now,
          detail: input.detail,
        });
        if (updated?.state === "cancelled") {
          cancelled.push({ run: updated, previousState: run.state, cancelled: true });
        }
      }
      this.db.run(
        `UPDATE workflow_completion_deliveries
         SET state = 'delivered', delivered_at = ?, updated_at = ?
         WHERE parent_request_id = ? AND state = 'pending'`,
        [input.now, input.now, input.parentRequestId],
      );
      return cancelled;
    });
  }

  private cancelRunAndChildrenInTransaction(input: {
    runId: string;
    now: number;
    detail: string;
  }): WorkflowRun | null {
    const run = adaptToolResultToHost(this.getRun(input.runId));
    if (!run || ["succeeded", "failed", "cancelled"].includes(run.state)) return run;
    const detail = boundWorkflowText(input.detail);
    this.db.run(
      `UPDATE workflow_operations SET state = 'cancelled', error = ?, terminal_at = ?,
       claimed_by = NULL, claimed_at = NULL, updated_at = ?
       WHERE run_id = ? AND state IN ('queued', 'dispatched', 'running', 'blocked')`,
      [detail, input.now, input.now, input.runId],
    );
    this.db.run(
      `UPDATE workflow_waits SET state = 'cancelled', claimed_by = NULL, claimed_at = NULL,
       resolved_at = ?, updated_at = ?
       WHERE run_id = ? AND state IN ('pending', 'claimed')`,
      [input.now, input.now, input.runId],
    );
    this.db.run(
      `UPDATE workflow_request_dispatches SET active = 0, owner_id = NULL,
       owner_heartbeat_at = NULL, updated_at = ? WHERE run_id = ? AND active = 1`,
      [input.now, input.runId],
    );
    const changed = this.db
      .query(
        `UPDATE workflow_runs SET state = 'cancelled', terminal_detail = ?, terminal_at = ?,
         claimed_by = NULL, claimed_at = NULL, updated_at = ?
         WHERE run_id = ? AND state = ?`,
      )
      .run(detail, input.now, input.now, input.runId, run.state);
    if (changed.changes !== 1) return null;
    return adaptToolResultToHost(this.getRun(input.runId));
  }

  pauseRunAndChildren(input: { runId: string; now: number; detail: string }): WorkflowRun | null {
    return runWorkflowTransactionForStoreHost(this.db, () => {
      const run = adaptToolResultToHost(this.getRun(input.runId));
      if (!run || !["queued", "running", "blocked"].includes(run.state)) return run;
      this.prepareOperationsForPause(input.runId, input.now, input.detail);
      const changed = this.db
        .query(
          `UPDATE workflow_runs SET state = 'paused', terminal_detail = ?, claimed_by = NULL,
           claimed_at = NULL, updated_at = ? WHERE run_id = ? AND state = ?`,
        )
        .run(input.detail, input.now, input.runId, run.state);
      if (changed.changes !== 1) return null;
      this.cancelDispatchesForPause(input.runId);
      return adaptToolResultToHost(this.getRun(input.runId));
    });
  }

  /** A trigger does the same for each operation of a cancelled run. */
  private cancelDispatchesForPause(runId: string): void {
    this.db.run(
      `INSERT OR IGNORE INTO workflow_cancellation_outbox(request_id, session_id, delivery_id)
       SELECT request_id, session_id, 'workflow-cancel:' || request_id || ':' || dispatch_epoch
       FROM workflow_request_dispatches WHERE run_id = ? AND active = 1`,
      [runId],
    );
  }

  /** An agent that has ended, or can still end during the pause, keeps its request. */
  private prepareOperationsForPause(runId: string, now: number, detail: string): void {
    this.db.run(
      `UPDATE workflow_operations SET error = ?, claimed_by = NULL, claimed_at = NULL,
       terminal_at = NULL, updated_at = ?
       WHERE run_id = ? AND state IN ('queued', 'dispatched', 'running', 'blocked')`,
      [detail, now, runId],
    );
    this.requeueOperations(
      runId,
      now,
      `request_id IS NULL OR NOT (${HAS_RECEIPT_SQL} OR ${IS_DISPATCHED_SQL})`,
    );
  }

  /** An agent that the pause stopped starts again with a new request. One that has ended keeps its receipt. */
  private preparePausedOperationsForResume(runId: string, now: number): boolean {
    if (this.readManualReconciliationDetail(runId)) return false;
    this.cancelDispatchesForPause(runId);
    this.requeueOperations(
      runId,
      now,
      `request_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM workflow_request_terminal_receipts receipt
         WHERE receipt.request_id = workflow_operations.request_id AND receipt.state <> 'cancelled'
       )`,
    );
    this.db.run(
      `UPDATE workflow_request_dispatches SET active = 0, updated_at = ?
       WHERE run_id = ? AND active = 1`,
      [now, runId],
    );
    return true;
  }

  /** The attempt counts the requests that an operation has had. */
  private requeueOperations(runId: string, now: number, condition: string): void {
    this.db.run(
      `UPDATE workflow_operations SET state = 'queued',
       attempt = attempt + (request_id IS NOT NULL), request_id = NULL,
       claimed_by = NULL, claimed_at = NULL, started_at = NULL, terminal_at = NULL, updated_at = ?
       WHERE run_id = ? AND state IN ('queued', 'dispatched', 'running', 'blocked')
         AND (${condition})`,
      [now, runId],
    );
  }

  blockAmbiguousTerminalLifecycleOperation(input: {
    runId: string;
    operationId: string;
    requestId: string;
    runOwnerId: string;
    now: number;
  }): boolean {
    return runWorkflowTransactionForStoreHost(this.db, () => {
      const changed = this.db
        .query(
          `UPDATE workflow_operations SET state = 'blocked', error = ?,
           claimed_by = NULL, claimed_at = NULL, updated_at = ?
           WHERE run_id = ? AND operation_id = ? AND request_id = ?
             AND state IN ('queued', 'dispatched', 'running', 'blocked')
             AND EXISTS (
               SELECT 1 FROM workflow_runs run
               WHERE run.run_id = workflow_operations.run_id
                 AND run.state = 'running' AND run.claimed_by = ?
             )`,
        )
        .run(
          WORKFLOW_MANUAL_RECONCILIATION_DETAIL,
          input.now,
          input.runId,
          input.operationId,
          input.requestId,
          input.runOwnerId,
        );
      if (changed.changes !== 1) return false;
      const paused = this.db
        .query(
          `UPDATE workflow_runs SET state = 'paused', terminal_detail = ?, claimed_by = NULL,
           claimed_at = NULL, updated_at = ?
           WHERE run_id = ? AND state = 'running' AND claimed_by = ?`,
        )
        .run(WORKFLOW_MANUAL_RECONCILIATION_DETAIL, input.now, input.runId, input.runOwnerId);
      this.cancelDispatchesForPause(input.runId);
      return paused.changes === 1;
    });
  }

  /** The operations of agents that an earlier launch has started and whose end it did not see. */
  listDispatchedAgents(runId: string): string[] {
    return this.db
      .query<{ operation_id: string }, [string]>(
        `SELECT operation_id FROM workflow_operations
         WHERE run_id = ? AND kind = 'agent' AND state IN ('dispatched', 'running')`,
      )
      .all(runId)
      .map((row) => row.operation_id);
  }

  getManualReconciliationDetail(
    runId: string,
  ): ResultType<string | null, DurableWorkflowReadError> {
    return captureWorkflowRead(() => Result.ok(this.readManualReconciliationDetail(runId)));
  }

  private readManualReconciliationDetail(runId: string): string | null {
    const run = this.db
      .query<{ terminal_detail: string }, [string, string]>(
        `SELECT terminal_detail FROM workflow_runs
         WHERE run_id = ? AND terminal_detail = ?`,
      )
      .get(runId, WORKFLOW_MANUAL_RECONCILIATION_DETAIL);
    if (run) return run.terminal_detail;
    const operation = this.db
      .query<{ error: string }, [string, string]>(
        `SELECT error FROM workflow_operations
         WHERE run_id = ? AND state = 'blocked' AND request_id IS NOT NULL AND error = ?
         LIMIT 1`,
      )
      .get(runId, WORKFLOW_MANUAL_RECONCILIATION_DETAIL);
    return operation?.error ?? null;
  }

  tryClaimRun(input: {
    runId: string;
    claimerId: string;
    now: number;
    staleAfterMs?: number;
  }): WorkflowRun | null {
    const staleBefore = input.now - (input.staleAfterMs ?? 60_000);
    const result = this.db
      .query(
        `UPDATE workflow_runs SET state = 'running', claimed_by = ?, claimed_at = ?,
          started_at = COALESCE(started_at, ?), updated_at = ?
         WHERE run_id = ? AND (
           state = 'queued' OR (state = 'running' AND claimed_at IS NOT NULL AND claimed_at <= ?)
         )`,
      )
      .run(input.claimerId, input.now, input.now, input.now, input.runId, staleBefore);
    if (result.changes !== 1) return null;
    return adaptToolResultToHost(this.getRun(input.runId));
  }

  refreshRunClaim(runId: string, claimerId: string, now: number): boolean {
    return keepsClaim(
      () =>
        this.db
          .query(
            `UPDATE workflow_runs SET claimed_at = ?, updated_at = ?
             WHERE run_id = ? AND state = 'running' AND claimed_by = ?`,
          )
          .run(now, now, runId, claimerId).changes === 1,
    );
  }

  /** Lets the engine start the program of an open run again at once, whatever its clock says. */
  releaseRunClaim(runId: string, claimerId: string): void {
    this.db
      .query(
        `UPDATE workflow_runs SET claimed_at = 0
         WHERE run_id = ? AND state = 'running' AND claimed_by = ?`,
      )
      .run(runId, claimerId);
  }

  createOperation(operationInput: WorkflowOperation, runOwnerId: string): boolean {
    const operation = operationInput;
    const result = this.db
      .query(
        `INSERT INTO workflow_operations (
          run_id, operation_id, call_site_id, parent_operation_id, phase, label,
          kind, input_json, input_sha256, state, attempt, request_id, output_json,
          result_artifact_id, error, usage_json, claimed_by, claimed_at, created_at,
          started_at, updated_at, terminal_at
        ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (
            SELECT 1 FROM workflow_runs
            WHERE run_id = ? AND state = 'running' AND claimed_by = ?
          ) AND (? <> 'agent' OR (SELECT COUNT(*) FROM workflow_operations WHERE run_id = ? AND kind = 'agent') <
            (SELECT json_extract(capabilities_json, '$.agents.maxTotal') FROM workflow_revisions
             JOIN workflow_runs USING (revision_id) WHERE run_id = ?))
        ON CONFLICT(run_id, operation_id) DO NOTHING`,
      )
      .run(
        operation.runId,
        operation.operationId,
        operation.callSiteId,
        operation.parentOperationId,
        operation.phase,
        operation.label,
        operation.kind,
        JSON.stringify(operation.input),
        operation.inputSha256,
        operation.state,
        operation.attempt,
        operation.requestId,
        operation.output === null ? null : JSON.stringify(operation.output),
        operation.resultArtifact === null
          ? null
          : encodeWorkflowArtifactReference(operation.resultArtifact),
        operation.error,
        operation.usage === null ? null : JSON.stringify(operation.usage),
        operation.claimedBy,
        operation.claimedAt,
        operation.createdAt,
        operation.startedAt,
        operation.updatedAt,
        operation.terminalAt,
        operation.runId,
        runOwnerId,
        operation.kind,
        operation.runId,
        operation.runId,
      );
    return result.changes === 1;
  }

  createOperationAndWait(
    operation: WorkflowOperation,
    wait: WorkflowWait,
    ownerId: string,
  ): boolean {
    return runWorkflowTransactionForStoreHost(this.db, () => {
      const existing = adaptToolResultToHost(
        this.getOperation(operation.runId, operation.operationId),
      );
      if (!existing && !this.createOperation(operation, ownerId)) return false;
      return this.createWait(wait, ownerId);
    });
  }

  aggregateUsage(runId: string): {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    agentCount: number;
    activeAgents: number;
  } {
    return this.db
      .query<
        {
          inputTokens: number;
          outputTokens: number;
          totalTokens: number;
          agentCount: number;
          activeAgents: number;
        },
        [string]
      >(`
      SELECT COALESCE(SUM(json_extract(usage_json, '$.inputTokens')), 0) AS inputTokens,
        COALESCE(SUM(json_extract(usage_json, '$.outputTokens')), 0) AS outputTokens,
        COALESCE(SUM(json_extract(usage_json, '$.totalTokens')), 0) AS totalTokens,
        COALESCE(SUM(kind = 'agent'), 0) AS agentCount,
        COALESCE(SUM(kind = 'agent' AND state IN ('dispatched', 'running')), 0) AS activeAgents
      FROM workflow_operations WHERE run_id = ?`)
      .get(runId)!;
  }

  pendingCancellations(): PendingWorkflowCancellation[] {
    return this.db
      .query<PendingWorkflowCancellation, []>(
        `SELECT request_id AS requestId, session_id AS sessionId, delivery_id AS deliveryId,
         CASE WHEN instr(delivery_id, 'workflow-cancel:' || request_id || ':') = 1
           THEN substr(delivery_id, length('workflow-cancel:' || request_id || ':') + 1)
         END AS dispatchEpoch
         FROM workflow_cancellation_outbox LIMIT 1000`,
      )
      .all();
  }

  completeCancellation(deliveryId: string): void {
    this.db.run("DELETE FROM workflow_cancellation_outbox WHERE delivery_id = ?", [deliveryId]);
  }

  getOperation(
    runId: string,
    operationId: string,
  ): ResultType<WorkflowOperation | null, DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const row = this.persistedRows(
        "SELECT * FROM workflow_operations WHERE run_id = ? AND operation_id = ?",
      ).get(runId, operationId);
      return row === null ? Result.ok(null) : this.decodeRow(row, decodeWorkflowOperationRow);
    });
  }

  getOperationByRequestId(
    requestId: string,
  ): ResultType<WorkflowOperation | null, DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const row = this.persistedRows("SELECT * FROM workflow_operations WHERE request_id = ?").get(
        requestId,
      );
      return row === null ? Result.ok(null) : this.decodeRow(row, decodeWorkflowOperationRow);
    });
  }

  private matchesWorkflowRequestPolicyIdentity(input: {
    policy: WorkflowRequestPolicy;
    run: WorkflowRun | null;
    operation: WorkflowOperation | null;
  }): boolean {
    const { policy, run, operation } = input;
    if (!run || !operation) return false;
    const operationInput = resolvedWorkflowAgentInputSchema.safeParse(operation.input);
    if (!operationInput.success) return false;
    const options = operationInput.data.options;
    const expectedStableNamedContinuation =
      run.completionTarget.kind === "live_parent" &&
      run.completionTarget.stableNamedContinuation === true
        ? {
            sessionId: run.completionTarget.childSessionId,
            requestClient: run.completionTarget.parentRequestClient,
          }
        : undefined;
    const stableNamedContinuationMatches =
      expectedStableNamedContinuation === undefined
        ? policy.stableNamedContinuation === undefined
        : policy.stableNamedContinuation?.sessionId === expectedStableNamedContinuation.sessionId &&
          policy.stableNamedContinuation.requestClient ===
            expectedStableNamedContinuation.requestClient;
    return (
      policy.runId === run.runId &&
      policy.operationId === operation.operationId &&
      policy.profile === options.profile &&
      policy.model === (options.model ?? null) &&
      policy.reasoning === (options.reasoning ?? null) &&
      policy.cwd === options.cwd &&
      policy.originSession.requestId === run.origin.requestId &&
      policy.originSession.sessionId === run.origin.sessionId &&
      policy.originSession.client === run.origin.client &&
      policy.originSession.userId === run.origin.userId &&
      stableNamedContinuationMatches
    );
  }

  authorizeAgentDispatch(input: {
    requestId: string;
    runId: string;
    operationId: string;
    runOwnerId: string;
    sessionId: string;
    platform: string;
    policy: WorkflowRequestPolicy;
    now: number;
  }): WorkflowOperation | null {
    const policy = input.policy;
    if (
      policy.runId !== input.runId ||
      policy.operationId !== input.operationId ||
      policy.cwd === ""
    ) {
      return null;
    }
    return runWorkflowTransactionForStoreHost(this.db, () => {
      const terminalReceipt = this.db
        .query(
          `SELECT 1 FROM workflow_request_terminal_receipts
           WHERE request_id = ? OR (
             run_id = ? AND operation_id = ? AND dispatch_epoch = ?
           ) LIMIT 1`,
        )
        .get(input.requestId, input.runId, input.operationId, policy.dispatchEpoch);
      if (terminalReceipt) return null;
      const run = adaptToolResultToHost(this.getRun(input.runId));
      const operation = adaptToolResultToHost(this.getOperation(input.runId, input.operationId));
      if (
        !run ||
        !operation ||
        run.state !== "running" ||
        run.claimedBy !== input.runOwnerId ||
        !this.matchesWorkflowRequestPolicyIdentity({
          policy,
          run,
          operation,
        }) ||
        !["queued", "dispatched", "running"].includes(operation.state)
      ) {
        return null;
      }
      const existingRow = this.persistedRows(
        "SELECT * FROM workflow_request_dispatches WHERE request_id = ?",
      ).get(input.requestId);
      const existing =
        existingRow &&
        adaptToolResultToHost(this.decodeRow(existingRow, decodeWorkflowRequestDispatchRow));
      if (existing?.active && existing.ownerId !== null) return null;
      if (existing) {
        if (
          canonicalJson(
            workflowRequestPolicyIdentityProjection(existing.policy).resolvedModelRequest,
          ) !== canonicalJson(workflowRequestPolicyIdentityProjection(policy).resolvedModelRequest)
        ) {
          return null;
        }
      }
      if (operation.state === "queued") {
        const changed = this.db
          .query(
            `UPDATE workflow_operations SET state = 'dispatched', request_id = ?, updated_at = ?
             WHERE run_id = ? AND operation_id = ? AND state = 'queued'`,
          )
          .run(input.requestId, input.now, input.runId, input.operationId);
        if (changed.changes !== 1) return null;
      } else if (operation.requestId !== input.requestId) {
        return null;
      }
      this.db.run("DELETE FROM workflow_request_dispatches WHERE run_id = ? AND operation_id = ?", [
        input.runId,
        input.operationId,
      ]);
      this.db.run(
        `INSERT INTO workflow_request_dispatches (
            request_id, run_id, operation_id, dispatch_epoch, session_id, platform,
            policy_json, owner_id, owner_heartbeat_at,
            active, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 1, ?, ?)`,
        [
          input.requestId,
          input.runId,
          input.operationId,
          policy.dispatchEpoch,
          input.sessionId,
          input.platform,
          JSON.stringify(policy),
          input.now,
          input.now,
        ],
      );
      return adaptToolResultToHost(this.getOperation(input.runId, input.operationId));
    });
  }

  authorizeWorkflowRequest(input: {
    requestId: string;
    sessionId: string;
    platform: string;
  }): AuthorizedWorkflowRequest | null {
    return runWorkflowTransactionForStoreHost(this.db, (): AuthorizedWorkflowRequest | null => {
      const raw = this.persistedRows(
        `SELECT * FROM workflow_request_dispatches
          WHERE request_id = ? AND session_id = ? AND platform = ?
             AND active = 1
            AND NOT EXISTS (
              SELECT 1 FROM workflow_request_terminal_receipts receipt
              WHERE receipt.request_id = workflow_request_dispatches.request_id OR (
                receipt.run_id = workflow_request_dispatches.run_id
                AND receipt.operation_id = workflow_request_dispatches.operation_id
                AND receipt.dispatch_epoch = workflow_request_dispatches.dispatch_epoch
              )
            )`,
      ).get(input.requestId, input.sessionId, input.platform);
      if (!raw) return null;
      const row = adaptToolResultToHost(this.decodeRow(raw, decodeWorkflowRequestDispatchRow));
      const run = adaptToolResultToHost(this.getRun(row.runId));
      if (!run) return null;
      const policy = row.policy;
      const operation = adaptToolResultToHost(this.getOperation(row.runId, row.operationId));
      if (
        !operation ||
        run.state !== "running" ||
        operation.requestId !== input.requestId ||
        !["dispatched", "running"].includes(operation.state) ||
        row.dispatchEpoch !== policy.dispatchEpoch ||
        !this.matchesWorkflowRequestPolicyIdentity({
          policy,
          run,
          operation,
        })
      ) {
        return null;
      }
      return {
        requestId: row.requestId,
        sessionId: row.sessionId,
        platform: row.platform,
        policy,
      };
    });
  }

  /** Claims the request of an agent for its runner. Null if the runner may not run it. */
  takeWorkflowRequest(
    input: WorkflowRequestTake,
    retryMs = REFUSED_RETRY_MS,
  ): Promise<AuthorizedWorkflowRequest | null> {
    return repeatWhileRefused(() => {
      const authorized = this.authorizeWorkflowRequest(input);
      const claimed =
        authorized?.policy.runId === input.runId &&
        authorized.policy.operationId === input.operationId &&
        authorized.policy.dispatchEpoch === input.dispatchEpoch &&
        this.claimWorkflowRequest({ ...input, now: Date.now() });
      return claimed ? authorized : null;
    }, retryMs);
  }

  /**
   * Repeats the write while the database refuses it. Without the receipt, the engine could not know what became of the
   * agent, and nobody else would write it later.
   */
  recordWorkflowRequestEnd(
    input: WorkflowRequestEnd,
    retryMs = REFUSED_RETRY_MS,
  ): Promise<boolean> {
    return repeatWhileRefused(() => this.recordWorkflowRequestTerminal(input), retryMs);
  }

  recordWorkflowRequestTerminal(input: WorkflowRequestEnd): boolean {
    const output = input.output ?? null;
    const usage = input.usage ?? null;
    if (input.state === "resolved" && output === null && !input.resultArtifact) return false;
    const changed = runWorkflowResultTransactionForStoreHost<
      boolean,
      DurableWorkflowInvariantViolation
    >(this.db, () => {
      if (input.resultArtifact) {
        this.ensureWorkflowArtifactReference(input.resultArtifact, input.now);
      }
      const inserted = this.db
        .query(
          `INSERT INTO workflow_request_terminal_receipts (
             request_id, run_id, operation_id, dispatch_epoch, state, detail, output_json,
             result_artifact_id, usage_json, created_at
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (
              SELECT 1 FROM workflow_request_dispatches
              WHERE request_id = ? AND run_id = ? AND operation_id = ?
                AND dispatch_epoch = ? AND owner_id = ? AND active = 1
                AND prompt_published_at IS NOT NULL
            )
           ON CONFLICT(request_id) DO NOTHING`,
        )
        .run(
          input.requestId,
          input.runId,
          input.operationId,
          input.dispatchEpoch,
          input.state,
          input.detail ?? null,
          output === null ? null : JSON.stringify(output),
          input.resultArtifact === undefined || input.resultArtifact === null
            ? null
            : encodeWorkflowArtifactReference(input.resultArtifact),
          usage === null ? null : JSON.stringify(usage),
          input.now,
          input.requestId,
          input.runId,
          input.operationId,
          input.dispatchEpoch,
          input.ownerId,
        );
      if (inserted.changes !== 1) return Result.ok(false);
      const deactivated = this.db
        .query(
          `UPDATE workflow_request_dispatches
           SET active = 0, updated_at = ?
           WHERE request_id = ? AND run_id = ? AND operation_id = ?
             AND dispatch_epoch = ? AND owner_id = ? AND active = 1
             AND prompt_published_at IS NOT NULL`,
        )
        .run(
          input.now,
          input.requestId,
          input.runId,
          input.operationId,
          input.dispatchEpoch,
          input.ownerId,
        );
      if (deactivated.changes !== 1) {
        return Result.err(
          new DurableWorkflowInvariantViolation({
            message: `Workflow terminal receipt lost its exact dispatch: ${input.requestId}`,
          }),
        );
      }
      return Result.ok(true);
    });
    if (changed) this.notifyChanges();
    return changed;
  }

  getWorkflowRequestTerminalReceipt(
    requestId: string,
  ): ResultType<WorkflowRequestTerminalReceipt | null, DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const row = this.persistedRows(
        "SELECT * FROM workflow_request_terminal_receipts WHERE request_id = ?",
      ).get(requestId);
      return row === null
        ? Result.ok(null)
        : this.decodeRow(row, decodeWorkflowRequestTerminalReceiptRow);
    });
  }

  getWorkflowRequestDispatchPolicy(
    requestId: string,
  ): ResultType<WorkflowRequestPolicy | null, DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const row = this.persistedRows(
        "SELECT * FROM workflow_request_dispatches WHERE request_id = ?",
      ).get(requestId);
      if (!row) return Result.ok(null);
      return this.decodeRow(row, decodeWorkflowRequestDispatchRow).map((value) => value.policy);
    });
  }

  /** The dispatch whose prompt came with this delivery. Its IDs are enough when the stored request is damaged. */
  getWorkflowRequestDispatchOfPrompt(input: {
    requestId: string;
    requestDeliveryId: string;
  }): ResultType<DecodedWorkflowRequestDispatch | null, DurableWorkflowReadError> {
    const { requestId, requestDeliveryId } = input;
    return captureWorkflowRead(() => {
      const row = this.persistedRows(
        "SELECT * FROM workflow_request_dispatches WHERE request_id = ?",
      ).get(requestId);
      if (!row) return Result.ok(null);
      return this.decodeRow(row, decodeWorkflowRequestDispatchRow).map((dispatch) =>
        workflowPromptDeliveryId(requestId, dispatch.dispatchEpoch) === requestDeliveryId
          ? dispatch
          : null,
      );
    });
  }

  /**
   * Whether the agent of an operation has its prompt. The start of a process releases the owners of the
   * one before, so an owner is a runner that works on the request, however old its heartbeat is.
   */
  getWorkflowRequestDispatchHandoff(input: {
    requestId: string;
    runId: string;
    operationId: string;
  }): WorkflowRequestDispatchHandoff {
    return runWorkflowResultTransactionForStoreHost<
      WorkflowRequestDispatchHandoff,
      DurableWorkflowReadError | DurableWorkflowInvariantViolation
    >(this.db, () => {
      const loadedRun = this.getRun(input.runId);
      if (loadedRun.isErr()) return Result.err(loadedRun.error);
      const run = loadedRun.value;
      if (run?.state !== "running")
        return Result.ok<WorkflowRequestDispatchHandoff>({ status: "stopped" });
      const loadedReceipt = this.getWorkflowRequestTerminalReceipt(input.requestId);
      if (loadedReceipt.isErr()) return Result.err(loadedReceipt.error);
      const receipt = loadedReceipt.value;
      if (receipt) return Result.ok<WorkflowRequestDispatchHandoff>({ status: "receipt", receipt });
      const dispatchRow = this.persistedRows(
        "SELECT * FROM workflow_request_dispatches WHERE run_id = ? AND operation_id = ?",
      ).get(input.runId, input.operationId);
      if (!dispatchRow) return Result.ok<WorkflowRequestDispatchHandoff>({ status: "fresh" });
      const decodedDispatch = this.decodeRow(dispatchRow, decodeWorkflowRequestDispatchRow);
      if (decodedDispatch.isErr()) return Result.err(decodedDispatch.error);
      const dispatch = decodedDispatch.value;
      const { dispatchEpoch, policy } = dispatch;
      const loadedOperation = this.getOperation(input.runId, input.operationId);
      if (loadedOperation.isErr()) return Result.err(loadedOperation.error);
      const operation = loadedOperation.value;
      const isCurrent = dispatch.active && dispatch.requestId === input.requestId;
      if (
        dispatchEpoch !== policy.dispatchEpoch ||
        !operation ||
        (isCurrent && !["dispatched", "running"].includes(operation.state)) ||
        !this.matchesWorkflowRequestPolicyIdentity({ policy, run, operation })
      ) {
        return Result.err(
          new DurableWorkflowInvariantViolation({
            message: "Live workflow dispatch has an invalid durable policy identity",
          }),
        );
      }
      const status = isCurrent ? currentDispatchStatus(dispatch) : "stale";
      return Result.ok<WorkflowRequestDispatchHandoff>({ status, dispatchEpoch, policy });
    });
  }

  claimWorkflowRequestPromptPublication(input: {
    requestId: string;
    runId: string;
    operationId: string;
    runOwnerId: string;
    now: number;
  }): boolean {
    const result = this.db
      .query(
        `UPDATE workflow_request_dispatches SET prompt_published_at = ?, updated_at = ?
         WHERE request_id = ? AND run_id = ? AND operation_id = ? AND active = 1
           AND prompt_published_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM workflow_request_terminal_receipts
              WHERE workflow_request_terminal_receipts.request_id = workflow_request_dispatches.request_id
            )
           AND EXISTS (
             SELECT 1 FROM workflow_runs
             WHERE workflow_runs.run_id = workflow_request_dispatches.run_id
               AND workflow_runs.state = 'running' AND workflow_runs.claimed_by = ?
           )`,
      )
      .run(input.now, input.now, input.requestId, input.runId, input.operationId, input.runOwnerId);
    return result.changes === 1;
  }

  claimWorkflowRequest(input: {
    requestId: string;
    dispatchEpoch: string;
    ownerId: string;
    now: number;
  }): boolean {
    const staleBefore = input.now - 60_000;
    return (
      this.db
        .query(
          `UPDATE workflow_request_dispatches
           SET owner_id = ?, owner_heartbeat_at = ?, updated_at = ?
           WHERE request_id = ? AND dispatch_epoch = ?
              AND active = 1
              AND NOT EXISTS (
                SELECT 1 FROM workflow_request_terminal_receipts receipt
                WHERE receipt.request_id = workflow_request_dispatches.request_id OR (
                  receipt.run_id = workflow_request_dispatches.run_id
                  AND receipt.operation_id = workflow_request_dispatches.operation_id
                  AND receipt.dispatch_epoch = workflow_request_dispatches.dispatch_epoch
                )
              )
               AND (owner_id IS NULL OR owner_id = ? OR owner_heartbeat_at <= ?)`,
        )
        .run(
          input.ownerId,
          input.now,
          input.now,
          input.requestId,
          input.dispatchEpoch,
          input.ownerId,
          staleBefore,
        ).changes === 1
    );
  }

  refreshWorkflowRequestClaim(requestId: string, ownerId: string, now: number): boolean {
    return keepsClaim(
      () =>
        this.db
          .query(
            `UPDATE workflow_request_dispatches SET owner_heartbeat_at = ?, updated_at = ?
             WHERE request_id = ? AND owner_id = ? AND active = 1`,
          )
          .run(now, now, requestId, ownerId).changes === 1,
    );
  }

  releaseWorkflowRequestClaim(requestId: string, ownerId: string, now: number): boolean {
    return (
      this.db
        .query(
          `UPDATE workflow_request_dispatches
           SET owner_id = NULL, owner_heartbeat_at = NULL, updated_at = ?
           WHERE request_id = ? AND owner_id = ? AND active = 1`,
        )
        .run(now, requestId, ownerId).changes === 1
    );
  }

  hasLiveWorkflowRequestOwner(requestId: string, now: number, staleAfterMs = 60_000): boolean {
    const row = this.db
      .query<{ present: number }, [string, number]>(
        `SELECT 1 AS present FROM workflow_request_dispatches
         WHERE request_id = ? AND active = 1
           AND owner_id IS NOT NULL AND owner_heartbeat_at > ?`,
      )
      .get(requestId, now - staleAfterMs);
    return row?.present === 1;
  }

  /**
   * Whether an earlier child of the same session has yet to end. Children that did not start wait only for
   * those dispatched before them, so two of them never wait for each other.
   */
  isWorkflowRequestQueuedInSession(requestId: string): boolean {
    const row = this.db
      .query<{ present: number }, [string]>(
        `SELECT 1 AS present FROM workflow_request_dispatches own
         JOIN workflow_request_dispatches other
           ON other.session_id = own.session_id AND other.platform = own.platform
             AND other.request_id <> own.request_id AND other.active = 1
         JOIN workflow_runs run ON run.run_id = other.run_id AND run.state = 'running'
         JOIN workflow_operations operation
           ON operation.run_id = other.run_id AND operation.operation_id = other.operation_id
         WHERE own.request_id = ? AND (
           operation.state = 'running' OR (
             operation.state = 'dispatched'
             AND (other.created_at, other.rowid) < (own.created_at, own.rowid)
           )
         ) LIMIT 1`,
      )
      .get(requestId);
    return row?.present === 1;
  }

  /**
   * After this, no runner can start the request. Fails when a runner works on it: the claim of a run is
   * refreshed, and the claim of a request that recovery queued again is not.
   */
  revokeIdleWorkflowRequest(input: {
    requestId: string;
    dispatchEpoch: string;
    now: number;
    staleOwnerBefore: number;
  }): boolean {
    return (
      this.db.run(
        `UPDATE workflow_request_dispatches SET active = 0, updated_at = ?
         WHERE request_id = ? AND dispatch_epoch = ? AND active = 1
           AND (owner_id IS NULL OR owner_heartbeat_at <= ?)`,
        [input.now, input.requestId, input.dispatchEpoch, input.staleOwnerBefore],
      ).changes === 1
    );
  }

  getActiveWorkflowRequestDispatchEpoch(requestId: string): string | null {
    const row = this.db
      .query<{ dispatch_epoch: string }, [string]>(
        `SELECT dispatch_epoch FROM workflow_request_dispatches
         WHERE request_id = ? AND active = 1`,
      )
      .get(requestId);
    return row?.dispatch_epoch ?? null;
  }

  expireWorkflowRequest(
    requestId: string,
    now: number,
    owner?: { readonly ownerId: string; readonly dispatchEpoch: string },
  ): boolean {
    const result = owner
      ? this.db.run(
          `UPDATE workflow_request_dispatches SET active = 0, updated_at = ?
           WHERE request_id = ? AND dispatch_epoch = ? AND owner_id = ? AND active = 1`,
          [now, requestId, owner.dispatchEpoch, owner.ownerId],
        )
      : this.db.run(
          `UPDATE workflow_request_dispatches SET active = 0, updated_at = ?
           WHERE request_id = ? AND active = 1`,
          [now, requestId],
        );
    return result.changes === 1;
  }

  listOperations(
    runId: string,
    options?: { state?: WorkflowOperationState; limit?: number; offset?: number },
  ): ResultType<WorkflowOperation[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const offset = Math.max(0, Math.trunc(options?.offset ?? 0));
      const rows = options?.state
        ? this.persistedRows(
            "SELECT * FROM workflow_operations WHERE run_id = ? AND state = ? ORDER BY created_at, operation_id LIMIT ? OFFSET ?",
          ).all(runId, options.state, boundedLimit(options.limit), offset)
        : this.persistedRows(
            "SELECT * FROM workflow_operations WHERE run_id = ? ORDER BY created_at, operation_id LIMIT ? OFFSET ?",
          ).all(runId, boundedLimit(options?.limit), offset);
      return this.decodeRows(rows, decodeWorkflowOperationRow);
    });
  }

  summarizeMeaningfulOperations(
    runId: string,
  ): ResultType<WorkflowOperationProgressSummary[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const rows = this.persistedRows(
        `SELECT phase, kind, state, COUNT(*) AS count,
           SUM(CASE WHEN started_at IS NOT NULL THEN 1 ELSE 0 END) AS startedCount
         FROM workflow_operations
         WHERE run_id = ? AND kind IN ('agent', 'wait')
         GROUP BY phase, kind, state
         ORDER BY MIN(created_at), phase, kind, state`,
      ).all(runId);
      return Result.ok(rows.map((row) => workflowOperationProgressSummarySchema.parse(row)));
    });
  }

  listRecentMeaningfulOperations(
    runId: string,
    limit = 5,
  ): ResultType<WorkflowOperation[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const rows = this.persistedRows(
        `SELECT * FROM workflow_operations
         WHERE run_id = ? AND kind IN ('agent', 'wait')
         ORDER BY created_at DESC, operation_id DESC LIMIT ?`,
      ).all(runId, boundedLimit(limit));
      return this.decodeRows(rows, decodeWorkflowOperationRow);
    });
  }

  countOperations(runId: string): ResultType<number, DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const row = this.db
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM workflow_operations WHERE run_id = ?",
        )
        .get(runId);
      return Result.ok(row?.count ?? 0);
    });
  }

  transitionOperation(input: {
    runId: string;
    operationId: string;
    from: WorkflowOperationState;
    to: WorkflowOperationState;
    now: number;
    requestId?: string | null;
    output?: WorkflowOperation["output"];
    resultArtifact?: WorkflowArtifactReference | null;
    error?: string | null;
    usage?: WorkflowOperation["usage"];
    runOwnerId: string;
  }): boolean {
    if (!canTransitionWorkflowOperation(input.from, input.to)) {
      return false;
    }
    const current = adaptToolResultToHost(this.getOperation(input.runId, input.operationId));
    if (!current) return false;
    if (current.state === input.to) return true;
    if (current.state !== input.from) return false;
    if (input.resultArtifact) {
      this.ensureWorkflowArtifactReference(input.resultArtifact, input.now);
    }
    const terminal = ["succeeded", "failed", "cancelled", "timed_out"].includes(input.to);
    let outputJson: string | null;
    if (input.output === undefined) {
      outputJson = current.output === null ? null : JSON.stringify(current.output);
    } else if (input.output === null) {
      outputJson = null;
    } else {
      outputJson = JSON.stringify(input.output);
    }
    let usageJson: string | null;
    if (input.usage === undefined) {
      usageJson = current.usage === null ? null : JSON.stringify(current.usage);
    } else if (input.usage === null) {
      usageJson = null;
    } else {
      usageJson = JSON.stringify(input.usage);
    }
    const error = input.error === undefined ? current.error : input.error;
    const result = this.db
      .query(
        `UPDATE workflow_operations SET state = ?, request_id = ?, output_json = ?,
          result_artifact_id = ?, error = ?, usage_json = ?,
          started_at = CASE WHEN ? = 'running' THEN COALESCE(started_at, ?) ELSE started_at END,
          terminal_at = CASE WHEN ? THEN ? ELSE terminal_at END, updated_at = ?
         WHERE run_id = ? AND operation_id = ? AND state = ?
           AND EXISTS (
             SELECT 1 FROM workflow_runs
             WHERE workflow_runs.run_id = workflow_operations.run_id
               AND workflow_runs.state = 'running' AND workflow_runs.claimed_by = ?
           )`,
      )
      .run(
        input.to,
        input.requestId === undefined ? current.requestId : input.requestId,
        outputJson,
        input.resultArtifact === undefined
          ? encodeNullableWorkflowArtifactReference(current.resultArtifact)
          : encodeNullableWorkflowArtifactReference(input.resultArtifact),
        error === null ? null : boundWorkflowText(error),
        usageJson,
        input.to,
        input.now,
        terminal,
        input.now,
        input.now,
        input.runId,
        input.operationId,
        input.from,
        input.runOwnerId,
      );
    return result.changes === 1;
  }

  terminalizeOperationAndExpireRequest(input: {
    runId: string;
    operationId: string;
    requestId: string;
    from: WorkflowOperationState;
    to: "succeeded" | "failed" | "cancelled" | "timed_out";
    now: number;
    output?: WorkflowOperation["output"];
    resultArtifact?: WorkflowArtifactReference | null;
    error?: string | null;
    usage?: WorkflowOperation["usage"];
    runOwnerId: string;
  }): boolean {
    return runWorkflowTransactionForStoreHost(this.db, () => {
      const current = adaptToolResultToHost(this.getOperation(input.runId, input.operationId));
      if (!current || current.state !== input.from) return false;
      const changed = this.transitionOperation(input);
      if (!changed) return false;
      this.db
        .query(
          `UPDATE workflow_request_dispatches SET active = 0, updated_at = ?
           WHERE request_id = ? AND run_id = ? AND operation_id = ? AND active = 1`,
        )
        .run(input.now, input.requestId, input.runId, input.operationId);
      return true;
    });
  }

  createWait(waitInput: WorkflowWait, runOwnerId: string): boolean {
    const wait = waitInput;
    const result = this.db
      .query(
        `INSERT INTO workflow_waits (
          run_id, operation_id, state, match_kind, match_key, match_json, due_at,
          deadline_at, resolver_cursor, result_json, resolved_by, claimed_by,
          claimed_at, created_at, updated_at, resolved_at
        ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (
            SELECT 1 FROM workflow_runs
            WHERE run_id = ? AND state = 'running' AND claimed_by = ?
          )
        ON CONFLICT(run_id, operation_id) DO NOTHING`,
      )
      .run(
        wait.runId,
        wait.operationId,
        wait.state,
        wait.match.kind,
        wait.matchKey,
        JSON.stringify(wait.match),
        wait.dueAt,
        wait.deadlineAt,
        wait.resolverCursor,
        wait.result === null ? null : JSON.stringify(wait.result),
        wait.resolvedBy,
        wait.claimedBy,
        wait.claimedAt,
        wait.createdAt,
        wait.updatedAt,
        wait.resolvedAt,
        wait.runId,
        runOwnerId,
      );
    return result.changes === 1;
  }

  getWait(
    runId: string,
    operationId: string,
  ): ResultType<WorkflowWait | null, DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const row = this.persistedRows(
        "SELECT * FROM workflow_waits WHERE run_id = ? AND operation_id = ?",
      ).get(runId, operationId);
      return row === null ? Result.ok(null) : this.decodeRow(row, decodeWorkflowWaitRow);
    });
  }

  listWaits(options: {
    runId: string;
    state: WorkflowWaitState;
    matchKind: WorkflowWait["match"]["kind"];
    limit: number;
  }): ResultType<WorkflowWait[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const rows = this.persistedRows(
        `SELECT * FROM workflow_waits WHERE run_id = ? AND state = ? AND match_kind = ?
         ORDER BY updated_at LIMIT ?`,
      ).all(options.runId, options.state, options.matchKind, boundedLimit(options.limit));
      return this.decodeRows(rows, decodeWorkflowWaitRow);
    });
  }

  /**
   * Includes the waits of a run that goes on later, because each message is looked at once. A run that needs a person
   * cannot go on.
   */
  listActiveWaitsByMatchKey(
    matchKind: WorkflowWait["match"]["kind"],
    matchKey: string,
  ): ResultType<WorkflowWait[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const rows = this.persistedRows(
        `SELECT workflow_waits.* FROM workflow_waits
         JOIN workflow_runs ON workflow_runs.run_id = workflow_waits.run_id
         WHERE match_kind = ? AND match_key = ? AND workflow_waits.state IN ('pending', 'claimed')
           AND workflow_runs.state IN ('queued', 'running', 'blocked', 'paused')
           AND workflow_runs.terminal_detail IS NOT ?
         ORDER BY workflow_waits.created_at, workflow_waits.run_id,
           workflow_waits.operation_id LIMIT 1000`,
      ).all(matchKind, matchKey, WORKFLOW_MANUAL_RECONCILIATION_DETAIL);
      return this.decodeRows(rows, decodeWorkflowWaitRow);
    });
  }

  listDueWaits(now: number): ResultType<WorkflowWait[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const rows = this.persistedRows(
        `SELECT * FROM (SELECT workflow_waits.* FROM workflow_waits
         JOIN workflow_runs ON workflow_runs.run_id = workflow_waits.run_id
         WHERE workflow_waits.state IN ('pending', 'claimed') AND workflow_runs.state = 'running'
           AND due_at <= ?
         UNION
         SELECT workflow_waits.* FROM workflow_waits
         JOIN workflow_runs ON workflow_runs.run_id = workflow_waits.run_id
         WHERE workflow_waits.state IN ('pending', 'claimed') AND workflow_runs.state = 'running'
           AND deadline_at <= ?
         ) ORDER BY COALESCE(due_at, deadline_at), created_at LIMIT 1000`,
      ).all(now, now);
      return this.decodeRows(rows, decodeWorkflowWaitRow);
    });
  }

  claimWorkflowWaitResolverLease(input: {
    ownerId: string;
    now: number;
    staleBefore: number;
  }): boolean {
    return (
      this.db
        .query(
          `INSERT INTO workflow_wait_resolver_lease (singleton, owner_id, heartbeat_at)
           VALUES (1, ?, ?)
           ON CONFLICT(singleton) DO UPDATE SET
             owner_id = excluded.owner_id,
             heartbeat_at = excluded.heartbeat_at
           WHERE workflow_wait_resolver_lease.owner_id = excluded.owner_id
             OR workflow_wait_resolver_lease.heartbeat_at <= ?`,
        )
        .run(input.ownerId, input.now, input.staleBefore).changes === 1
    );
  }

  getWorkflowWaitResolverCheckpoint(topic: string): string | null {
    return (
      this.db
        .query<{ processed_cursor: string }, [string]>(
          `SELECT processed_cursor FROM workflow_wait_resolver_checkpoints WHERE topic = ?`,
        )
        .get(topic)?.processed_cursor ?? null
    );
  }

  advanceWorkflowWaitResolverCheckpoint(input: {
    ownerId: string;
    topic: string;
    cursor: string;
    now: number;
  }): boolean {
    return runWorkflowTransactionForStoreHost(this.db, () => {
      const lease = this.db
        .query<{ owner_id: string }, []>(
          "SELECT owner_id FROM workflow_wait_resolver_lease WHERE singleton = 1",
        )
        .get();
      if (lease?.owner_id !== input.ownerId) return false;
      this.db.run(
        `INSERT INTO workflow_wait_resolver_checkpoints (topic, processed_cursor, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(topic) DO UPDATE SET
           processed_cursor = excluded.processed_cursor,
           updated_at = excluded.updated_at`,
        [input.topic, input.cursor, input.now],
      );
      return true;
    });
  }

  refreshWorkflowWaitResolverLease(ownerId: string, now: number): boolean {
    return keepsClaim(
      () =>
        this.db
          .query(
            `UPDATE workflow_wait_resolver_lease SET heartbeat_at = ?
             WHERE singleton = 1 AND owner_id = ?`,
          )
          .run(now, ownerId).changes === 1,
    );
  }

  isWorkflowWaitResolverLeaseOwner(ownerId: string): boolean {
    return keepsClaim(
      () =>
        this.db
          .query<{ owned: number }, [string]>(
            `SELECT 1 AS owned FROM workflow_wait_resolver_lease
             WHERE singleton = 1 AND owner_id = ?`,
          )
          .get(ownerId)?.owned === 1,
    );
  }

  /** A lease that stays does not hold up its owner, and others take it over once it is old. */
  releaseWorkflowWaitResolverLease(ownerId: string): void {
    keepsClaim(
      () =>
        this.db
          .query("DELETE FROM workflow_wait_resolver_lease WHERE singleton = 1 AND owner_id = ?")
          .run(ownerId).changes === 1,
    );
  }

  prepareWaitExpiryBarrier(input: {
    runId: string;
    operationId: string;
    barrierId: string;
    now: number;
    retryBefore: number;
  }): { barrierId: string; processed: boolean; shouldPublish: boolean } | null {
    return runWorkflowTransactionForStoreHost(this.db, () => {
      const row = this.db
        .query<
          {
            state: string;
            expiry_barrier_id: string | null;
            expiry_barrier_requested_at: number | null;
            expiry_barrier_processed_at: number | null;
          },
          [string, string]
        >(
          `SELECT state, expiry_barrier_id, expiry_barrier_requested_at,
             expiry_barrier_processed_at
           FROM workflow_waits WHERE run_id = ? AND operation_id = ?`,
        )
        .get(input.runId, input.operationId);
      if (!row || !["pending", "claimed"].includes(row.state)) return null;
      if (row.expiry_barrier_processed_at !== null && row.expiry_barrier_id) {
        return { barrierId: row.expiry_barrier_id, processed: true, shouldPublish: false };
      }
      const barrierId = row.expiry_barrier_id ?? input.barrierId;
      const shouldPublish =
        row.expiry_barrier_id === null ||
        row.expiry_barrier_requested_at === null ||
        row.expiry_barrier_requested_at <= input.retryBefore;
      if (shouldPublish) {
        this.db.run(
          `UPDATE workflow_waits SET expiry_barrier_id = ?, expiry_barrier_requested_at = ?,
             updated_at = ?
           WHERE run_id = ? AND operation_id = ? AND state IN ('pending', 'claimed')`,
          [barrierId, input.now, input.now, input.runId, input.operationId],
        );
      }
      return { barrierId, processed: false, shouldPublish };
    });
  }

  recordWaitExpiryBarrierCursor(barrierId: string, cursor: string, now: number): void {
    this.db.run(
      `UPDATE workflow_waits SET expiry_barrier_cursor = COALESCE(expiry_barrier_cursor, ?),
         updated_at = ?
       WHERE expiry_barrier_id = ? AND state IN ('pending', 'claimed')`,
      [cursor, now, barrierId],
    );
  }

  markWaitExpiryBarrierProcessed(barrierId: string, cursor: string, now: number): void {
    this.db.run(
      `UPDATE workflow_waits SET expiry_barrier_cursor = ?, expiry_barrier_processed_at = ?,
         updated_at = ?
       WHERE expiry_barrier_id = ? AND state IN ('pending', 'claimed')`,
      [cursor, now, now, barrierId],
    );
  }

  transitionWait(input: {
    runId: string;
    operationId: string;
    from: WorkflowWaitState;
    to: WorkflowWaitState;
    now: number;
    resolverCursor?: string | null;
    result?: WorkflowWait["result"];
    resolvedBy?: string | null;
    runOwnerId: string;
  }): boolean {
    if (!canTransitionWorkflowWait(input.from, input.to)) {
      return false;
    }
    const current = adaptToolResultToHost(this.getWait(input.runId, input.operationId));
    if (!current) return false;
    if (current.state === input.to) return true;
    if (current.state !== input.from) return false;
    const resolved = input.to === "resolved" || input.to === "expired";
    let resultJson: string | null;
    if (input.result === undefined) {
      resultJson = current.result === null ? null : JSON.stringify(current.result);
    } else if (input.result === null) {
      resultJson = null;
    } else {
      resultJson = JSON.stringify(input.result);
    }
    const result = this.db
      .query(
        `UPDATE workflow_waits SET state = ?, resolver_cursor = ?, result_json = ?,
          resolved_by = ?, resolved_at = CASE WHEN ? THEN ? ELSE resolved_at END, updated_at = ?
          WHERE run_id = ? AND operation_id = ? AND state = ?
            AND EXISTS (
              SELECT 1 FROM workflow_runs
              WHERE workflow_runs.run_id = workflow_waits.run_id
                AND workflow_runs.state = 'running' AND workflow_runs.claimed_by = ?
            )`,
      )
      .run(
        input.to,
        input.resolverCursor === undefined ? current.resolverCursor : input.resolverCursor,
        resultJson,
        input.resolvedBy === undefined ? current.resolvedBy : input.resolvedBy,
        resolved,
        input.now,
        input.now,
        input.runId,
        input.operationId,
        input.from,
        input.runOwnerId,
      );
    if (result.changes === 1) this.notifyChanges();
    return result.changes === 1;
  }

  /**
   * The router and the wait resolver each read every message. Whichever asks first decides whether it
   * answers the waits it matches or is routed, and the other gets the same decision.
   */
  decideAdapterReply(input: {
    event: EvtAdapterMessageCreatedData;
    cursor: string | null;
    now: number;
  }): ResultType<AdapterReplyDecision, DurableWorkflowReadError> {
    const { event, now } = input;
    const decision = runWorkflowTransaction<AdapterReplyDecision, DurableWorkflowReadError>(
      this.db,
      () => {
        this.db.run("DELETE FROM workflow_adapter_event_suppressions WHERE expires_at <= ?", [now]);
        const decided = this.db
          .query<{ run_id: string; operation_id: string }, [string, string, string]>(
            `SELECT run_id, operation_id FROM workflow_adapter_event_suppressions
             WHERE platform = ? AND channel_id = ? AND message_id = ?`,
          )
          .get(event.platform, event.channelId, event.messageId);
        if (decided) {
          const consumedBy =
            decided.run_id === ROUTED_ADAPTER_EVENT_ID
              ? null
              : { runId: decided.run_id, operationId: decided.operation_id };
          return Result.ok({ consumedBy, resolvedWaits: [] });
        }
        const waits = this.listActiveWaitsByMatchKey(
          "reply",
          workflowReplyMatchKey(event.platform, event.channelId),
        );
        if (waits.isErr()) return Result.err(waits.error);
        const resolvedWaits: WorkflowWait[] = [];
        for (const wait of waits.value) {
          const result = matchWorkflowReplyWait(wait, event);
          if (result === null) continue;
          this.db.run(
            `UPDATE workflow_waits SET state = 'resolved', resolver_cursor = ?, result_json = ?,
             resolved_by = ?, resolved_at = ?, updated_at = ?, claimed_by = NULL, claimed_at = NULL
             WHERE run_id = ? AND operation_id = ?`,
            [
              input.cursor,
              JSON.stringify(result),
              `${event.platform}:${event.channelId}:${event.messageId}`,
              now,
              now,
              wait.runId,
              wait.operationId,
            ],
          );
          resolvedWaits.push(wait);
        }
        const consumer = resolvedWaits[0];
        const consumedBy = consumer
          ? { runId: consumer.runId, operationId: consumer.operationId }
          : null;
        this.db.run(
          `INSERT INTO workflow_adapter_event_suppressions (
             platform, channel_id, message_id, run_id, operation_id, expires_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            event.platform,
            event.channelId,
            event.messageId,
            consumedBy?.runId ?? ROUTED_ADAPTER_EVENT_ID,
            consumedBy?.operationId ?? ROUTED_ADAPTER_EVENT_ID,
            now + ADAPTER_REPLY_DECISION_RETENTION_MS,
            now,
          ],
        );
        return Result.ok({ consumedBy, resolvedWaits });
      },
    );
    return decision.map((value) => {
      if (value.resolvedWaits.length > 0) this.notifyChanges();
      return value;
    });
  }

  tryClaimWait(input: {
    runId: string;
    operationId: string;
    claimerId: string;
    runOwnerId: string;
    now: number;
  }): WorkflowWait | null {
    const staleBefore = input.now - 60_000;
    const result = this.db
      .query(
        `UPDATE workflow_waits SET state = 'claimed', claimed_by = ?, claimed_at = ?, updated_at = ?
         WHERE run_id = ? AND operation_id = ? AND (
           state = 'pending' OR (state = 'claimed' AND (claimed_by = ? OR claimed_at <= ?))
          ) AND EXISTS (
            SELECT 1 FROM workflow_runs
            WHERE workflow_runs.run_id = workflow_waits.run_id
              AND workflow_runs.state = 'running' AND workflow_runs.claimed_by = ?
          )`,
      )
      .run(
        input.claimerId,
        input.now,
        input.now,
        input.runId,
        input.operationId,
        input.claimerId,
        staleBefore,
        input.runOwnerId,
      );
    if (result.changes !== 1) return null;
    return adaptToolResultToHost(this.getWait(input.runId, input.operationId));
  }

  createTrigger(triggerInput: WorkflowTrigger): boolean {
    const trigger = triggerInput;
    const result = this.db
      .query(
        `INSERT INTO workflow_triggers (
          trigger_id, revision_id, state, kind, definition_json, args_json,
          args_sha256, scheduling_policy_json, origin_json, completion_target_json,
          progress_target_json, next_fire_at, last_fire_at, last_run_id, claimed_by,
          claimed_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(trigger_id) DO NOTHING`,
      )
      .run(
        trigger.triggerId,
        trigger.revisionId,
        trigger.state,
        trigger.definition.kind,
        JSON.stringify(trigger.definition),
        JSON.stringify(trigger.args),
        trigger.argsSha256,
        JSON.stringify(trigger.schedulingPolicy),
        JSON.stringify(trigger.origin),
        JSON.stringify(trigger.completionTarget),
        trigger.progressTarget === null ? null : JSON.stringify(trigger.progressTarget),
        trigger.nextFireAt,
        trigger.lastFireAt,
        trigger.lastRunId,
        trigger.claimedBy,
        trigger.claimedAt,
        trigger.createdAt,
        trigger.updatedAt,
      );
    return result.changes === 1;
  }

  createTriggerInvocation(input: {
    trigger: WorkflowTrigger;
    idempotency: { key: string; fingerprintSha256: string };
  }): { trigger: WorkflowTrigger; created: boolean } {
    const trigger = input.trigger;
    return runWorkflowResultTransactionForStoreHost<
      { trigger: WorkflowTrigger; created: boolean },
      DurableWorkflowReadError | DurableWorkflowInvariantViolation
    >(this.db, () => {
      const receipt = this.db
        .query<{ trigger_id: string; fingerprint_sha256: string }, [string]>(
          `SELECT trigger_id, fingerprint_sha256 FROM workflow_trigger_invocation_receipts
           WHERE idempotency_key = ?`,
        )
        .get(input.idempotency.key);
      if (receipt) {
        if (receipt.fingerprint_sha256 !== input.idempotency.fingerprintSha256) {
          return Result.err(
            new DurableWorkflowInvariantViolation({
              message: "Workflow trigger idempotency key was reused with different input",
            }),
          );
        }
        const triggerRow = this.persistedRows(
          "SELECT * FROM workflow_triggers WHERE trigger_id = ?",
        ).get(receipt.trigger_id);
        if (triggerRow === null) {
          return Result.err(
            new DurableWorkflowInvariantViolation({
              message: "Workflow trigger receipt references a missing trigger",
            }),
          );
        }
        const existingResult = this.decodeRow(triggerRow, decodeWorkflowTriggerRow);
        if (existingResult.isErr()) return Result.err(existingResult.error);
        return Result.ok({ trigger: existingResult.value, created: false });
      }
      if (!this.createTrigger(trigger)) {
        return Result.err(
          new DurableWorkflowInvariantViolation({
            message: `Workflow trigger already exists: ${trigger.triggerId}`,
          }),
        );
      }
      this.db.run(
        `INSERT INTO workflow_trigger_invocation_receipts (
           idempotency_key, trigger_id, fingerprint_sha256, created_at
         ) VALUES (?, ?, ?, ?)`,
        [
          input.idempotency.key,
          trigger.triggerId,
          input.idempotency.fingerprintSha256,
          trigger.createdAt,
        ],
      );
      return Result.ok({ trigger, created: true });
    });
  }

  getTrigger(triggerId: string): ResultType<WorkflowTrigger | null, DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const row = this.persistedRows("SELECT * FROM workflow_triggers WHERE trigger_id = ?").get(
        triggerId,
      );
      return row === null ? Result.ok(null) : this.decodeRow(row, decodeWorkflowTriggerRow);
    });
  }

  getTriggerByLastRunId(
    runId: string,
  ): ResultType<WorkflowTrigger | null, DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const row = this.persistedRows(
        "SELECT * FROM workflow_triggers WHERE last_run_id = ? ORDER BY updated_at DESC LIMIT 1",
      ).get(runId);
      return row === null ? Result.ok(null) : this.decodeRow(row, decodeWorkflowTriggerRow);
    });
  }

  listTriggers(options?: {
    state?: WorkflowTriggerState;
    dueBefore?: number;
    awaitingTimestampCompletion?: boolean;
    canonicalProjectId?: string;
    limit?: number;
  }): ResultType<WorkflowTrigger[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const clauses: string[] = [];
      const bindings: Array<string | number> = [];
      if (options?.state) {
        clauses.push("workflow_triggers.state = ?");
        bindings.push(options.state);
      }
      if (options?.awaitingTimestampCompletion) {
        clauses.push(
          "json_extract(workflow_triggers.definition_json, '$.kind') = 'timestamp' AND workflow_triggers.next_fire_at IS NULL AND workflow_triggers.last_run_id IS NOT NULL",
        );
      }
      if (options?.dueBefore !== undefined) {
        clauses.push(
          "workflow_triggers.next_fire_at IS NOT NULL AND workflow_triggers.next_fire_at <= ?",
        );
        bindings.push(options.dueBefore);
      }
      if (options?.canonicalProjectId) {
        clauses.push("workflow_revisions.canonical_project_id = ?");
        bindings.push(options.canonicalProjectId);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = this.persistedRows(
        `SELECT workflow_triggers.* FROM workflow_triggers
         JOIN workflow_revisions ON workflow_revisions.revision_id = workflow_triggers.revision_id
         ${where} ORDER BY workflow_triggers.next_fire_at, workflow_triggers.created_at LIMIT ?`,
      ).all(...bindings, boundedLimit(options?.limit));
      return this.decodeRows(rows, decodeWorkflowTriggerRow);
    });
  }

  transitionTrigger(input: {
    triggerId: string;
    from: WorkflowTriggerState;
    to: WorkflowTriggerState;
    now: number;
    nextFireAt?: number | null;
    lastFireAt?: number | null;
    lastRunId?: string | null;
  }): boolean {
    if (!canTransitionWorkflowTrigger(input.from, input.to)) {
      return false;
    }
    const current = adaptToolResultToHost(this.getTrigger(input.triggerId));
    if (!current) return false;
    if (current.state !== input.from) return false;
    const result = this.db
      .query(
        `UPDATE workflow_triggers SET state = ?, next_fire_at = ?, last_fire_at = ?,
          last_run_id = ?, claimed_by = NULL, claimed_at = NULL, updated_at = ?
         WHERE trigger_id = ? AND state = ?`,
      )
      .run(
        input.to,
        input.nextFireAt === undefined ? current.nextFireAt : input.nextFireAt,
        input.lastFireAt === undefined ? current.lastFireAt : input.lastFireAt,
        input.lastRunId === undefined ? current.lastRunId : input.lastRunId,
        input.now,
        input.triggerId,
        input.from,
      );
    return result.changes === 1;
  }

  tryClaimDueTrigger(input: {
    triggerId: string;
    claimerId: string;
    now: number;
  }): WorkflowTrigger | null {
    const staleBefore = input.now - 60_000;
    const result = this.db
      .query(
        `UPDATE workflow_triggers SET claimed_by = ?, claimed_at = ?, updated_at = ?
         WHERE trigger_id = ? AND state = 'active' AND next_fire_at IS NOT NULL AND next_fire_at <= ?
           AND (claimed_at IS NULL OR claimed_at <= ?)`,
      )
      .run(input.claimerId, input.now, input.now, input.triggerId, input.now, staleBefore);
    if (result.changes !== 1) return null;
    return adaptToolResultToHost(this.getTrigger(input.triggerId));
  }

  fireClaimedTrigger(input: {
    triggerId: string;
    claimerId: string;
    expectedFireAt: number;
    nextFireAt: number | null;
    run: WorkflowRun;
    maxActiveRuns: number;
    now: number;
  }):
    | { status: "fired"; trigger: WorkflowTrigger; run: WorkflowRun }
    | { status: "skipped"; reason: "overlap" | "capacity"; trigger: WorkflowTrigger }
    | null {
    const requestedRun = input.run;
    const maxActiveRuns = input.maxActiveRuns;
    if (!Number.isInteger(maxActiveRuns) || maxActiveRuns <= 0) {
      return null;
    }
    return runWorkflowResultTransactionForStoreHost<
      | { status: "fired"; trigger: WorkflowTrigger; run: WorkflowRun }
      | { status: "skipped"; reason: "overlap" | "capacity"; trigger: WorkflowTrigger }
      | null,
      DurableWorkflowReadError | DurableWorkflowInvariantViolation
    >(this.db, () => {
      type FireClaimedTriggerResult =
        | { status: "fired"; trigger: WorkflowTrigger; run: WorkflowRun }
        | { status: "skipped"; reason: "overlap" | "capacity"; trigger: WorkflowTrigger }
        | null;
      const readTriggerInTransaction = (
        triggerId: string,
      ): ResultType<WorkflowTrigger | null, PersistedDataError> => {
        const row = this.persistedRows("SELECT * FROM workflow_triggers WHERE trigger_id = ?").get(
          triggerId,
        );
        return row === null ? Result.ok(null) : this.decodeRow(row, decodeWorkflowTriggerRow);
      };
      const triggerResult = readTriggerInTransaction(input.triggerId);
      if (triggerResult.isErr()) return Result.err(triggerResult.error);
      const trigger = triggerResult.value;
      if (
        !trigger ||
        trigger.state !== "active" ||
        trigger.claimedBy !== input.claimerId ||
        trigger.nextFireAt !== input.expectedFireAt ||
        requestedRun.revisionId !== trigger.revisionId ||
        requestedRun.state !== "queued" ||
        requestedRun.origin.client !== trigger.origin.client ||
        requestedRun.origin.sessionId !== trigger.origin.sessionId ||
        requestedRun.origin.userId !== trigger.origin.userId ||
        !sameWorkflowProgressTarget(requestedRun.progressTarget, trigger.progressTarget)
      ) {
        return Result.ok(null);
      }

      const activeTriggerRuns = this.countActiveTriggerRuns(trigger.triggerId);
      const activeRuns = this.countActiveRuns();
      const overlaps = trigger.schedulingPolicy.overlap === "coalesce" && activeTriggerRuns > 0;
      if (overlaps || activeRuns >= maxActiveRuns) {
        const retryAt =
          trigger.definition.kind === "timestamp" && input.nextFireAt === null
            ? input.expectedFireAt
            : input.nextFireAt;
        const lastFireAt =
          trigger.definition.kind === "timestamp" && input.nextFireAt === null
            ? trigger.lastFireAt
            : input.expectedFireAt;
        const skipped = this.db
          .query(
            `UPDATE workflow_triggers SET next_fire_at = ?, last_fire_at = ?,
             claimed_by = NULL, claimed_at = NULL, updated_at = ?
             WHERE trigger_id = ? AND claimed_by = ? AND next_fire_at = ?`,
          )
          .run(
            retryAt,
            lastFireAt,
            input.now,
            trigger.triggerId,
            input.claimerId,
            input.expectedFireAt,
          );
        if (skipped.changes !== 1) {
          return Result.err(
            new DurableWorkflowInvariantViolation({
              message: `Lost workflow trigger claim: ${trigger.triggerId}`,
            }),
          );
        }
        const storedTrigger = readTriggerInTransaction(trigger.triggerId);
        if (storedTrigger.isErr()) return Result.err(storedTrigger.error);
        if (!storedTrigger.value) {
          return Result.err(
            new DurableWorkflowInvariantViolation({
              message: `Workflow trigger disappeared: ${trigger.triggerId}`,
            }),
          );
        }
        return Result.ok<FireClaimedTriggerResult>({
          status: "skipped",
          reason: overlaps ? "overlap" : "capacity",
          trigger: storedTrigger.value,
        });
      }

      const run = requestedRun;
      if (!this.createRun(run)) {
        return Result.err(
          new DurableWorkflowInvariantViolation({
            message: `Scheduled workflow run already exists: ${run.runId}`,
          }),
        );
      }
      this.db.run(
        `INSERT INTO workflow_trigger_runs (trigger_id, run_id, created_at)
         VALUES (?, ?, ?)`,
        [trigger.triggerId, run.runId, run.createdAt],
      );
      const updated = this.db
        .query(
          `UPDATE workflow_triggers SET next_fire_at = ?, last_fire_at = ?, last_run_id = ?,
           claimed_by = NULL, claimed_at = NULL, updated_at = ?
           WHERE trigger_id = ? AND claimed_by = ? AND next_fire_at = ?`,
        )
        .run(
          input.nextFireAt,
          input.expectedFireAt,
          run.runId,
          input.now,
          trigger.triggerId,
          input.claimerId,
          input.expectedFireAt,
        );
      if (updated.changes !== 1) {
        return Result.err(
          new DurableWorkflowInvariantViolation({
            message: `Lost workflow trigger claim: ${trigger.triggerId}`,
          }),
        );
      }
      const storedTrigger = readTriggerInTransaction(trigger.triggerId);
      if (storedTrigger.isErr()) return Result.err(storedTrigger.error);
      if (!storedTrigger.value) {
        return Result.err(
          new DurableWorkflowInvariantViolation({
            message: `Workflow trigger disappeared: ${trigger.triggerId}`,
          }),
        );
      }
      return Result.ok<FireClaimedTriggerResult>({
        status: "fired",
        trigger: storedTrigger.value,
        run,
      });
    });
  }

  countActiveTriggerRuns(triggerId: string): number {
    const row = this.db
      .query<{ count: number }, [string]>(
        `SELECT COUNT(*) AS count FROM workflow_trigger_runs
         JOIN workflow_runs ON workflow_runs.run_id = workflow_trigger_runs.run_id
         WHERE workflow_trigger_runs.trigger_id = ?
           AND workflow_runs.state NOT IN ('succeeded', 'failed', 'cancelled')`,
      )
      .get(triggerId);
    return row?.count ?? 0;
  }

  upsertSurfaceBinding(bindingInput: WorkflowSurfaceBinding): void {
    const binding = bindingInput;
    this.db.run(
      `INSERT INTO workflow_surface_bindings (
         run_id, target_json, message_ref_json, last_rendered_sha256, last_error,
         retry_count, next_attempt_at, permanent_failure_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET
         target_json = excluded.target_json,
         message_ref_json = excluded.message_ref_json,
         last_rendered_sha256 = excluded.last_rendered_sha256,
          last_error = excluded.last_error,
          retry_count = excluded.retry_count,
          next_attempt_at = excluded.next_attempt_at,
          permanent_failure_json = excluded.permanent_failure_json,
          updated_at = excluded.updated_at`,
      [
        binding.runId,
        JSON.stringify(binding.target),
        binding.messageRef === null ? null : JSON.stringify(binding.messageRef),
        binding.lastRenderedSha256,
        binding.lastError === null ? null : boundWorkflowText(binding.lastError),
        binding.retryCount,
        binding.nextAttemptAt,
        binding.permanentFailure === null
          ? null
          : JSON.stringify({
              ...binding.permanentFailure,
              message: boundWorkflowText(binding.permanentFailure.message),
            }),
        binding.createdAt,
        binding.updatedAt,
      ],
    );
  }

  commitSurfaceBindingWithActionRevocation(binding: WorkflowSurfaceBinding, now: number): void {
    runWorkflowTransactionForStoreHost(this.db, () => {
      this.upsertSurfaceBinding(binding);
      this.expireActiveSurfaceActions(binding.runId, now);
    });
  }

  /** The card stays due when its run has changed since `shownRun` was read. */
  commitSurfaceProjection(input: {
    binding: WorkflowSurfaceBinding;
    actionIds: readonly string[];
    shownRun: Pick<WorkflowRun, "state" | "terminalDetail">;
  }): void {
    const { binding, shownRun } = input;
    runWorkflowTransactionForStoreHost(this.db, () => {
      this.upsertSurfaceBinding(binding);
      if (binding.messageRef) this.bindSurfaceActions(input.actionIds, binding.messageRef);
      this.db.run(
        `UPDATE workflow_surface_bindings SET next_attempt_at = 0
         WHERE run_id = ? AND NOT EXISTS (
           SELECT 1 FROM workflow_runs
           WHERE run_id = ? AND state = ? AND terminal_detail IS ?
         )`,
        [binding.runId, binding.runId, shownRun.state, shownRun.terminalDetail],
      );
    });
  }

  private markSurfaceCardDue(runId: string): void {
    this.db.run(
      `UPDATE workflow_surface_bindings SET next_attempt_at = 0
       WHERE run_id = ? AND retry_count = 0 AND permanent_failure_json IS NULL`,
      [runId],
    );
  }

  getSurfaceBinding(
    runId: string,
  ): ResultType<WorkflowSurfaceBinding | null, DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const row = this.persistedRows(
        "SELECT * FROM workflow_surface_bindings WHERE run_id = ?",
      ).get(runId);
      return row === null ? Result.ok(null) : this.decodeRow(row, decodeWorkflowSurfaceBindingRow);
    });
  }

  /** The run whose card a message is. */
  getSurfaceMessageOwner(channelId: string, messageId: string): string | null {
    const row = this.db
      .query<{ run_id: string }, [string, string]>(
        `SELECT run_id FROM workflow_surface_bindings
         WHERE message_ref_json ->> 'channelId' = ? AND message_ref_json ->> 'messageId' = ?`,
      )
      .get(channelId, messageId);
    return row?.run_id ?? null;
  }

  listSurfaceBindings(options?: {
    dueBefore?: number;
    limit?: number;
  }): ResultType<WorkflowSurfaceBinding[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const due =
        options?.dueBefore === undefined
          ? { where: "", bindings: [] }
          : {
              where: `WHERE permanent_failure_json IS NULL
                AND next_attempt_at IS NOT NULL AND next_attempt_at <= ?`,
              bindings: [options.dueBefore],
            };
      const rows = this.persistedRows(
        `SELECT * FROM workflow_surface_bindings ${due.where} ORDER BY updated_at LIMIT ?`,
      ).all(...due.bindings, boundedLimit(options?.limit));
      return this.decodeRows(rows, decodeWorkflowSurfaceBindingRow);
    });
  }

  createSurfaceAction(actionInput: WorkflowSurfaceAction): boolean {
    const action = actionInput;
    const result = this.db
      .query(
        `INSERT INTO workflow_surface_actions (
          action_id, token_sha256, run_id, kind, expected_platform,
          expected_user_id, expected_message_ref_json, expires_at, consumed_at,
          consumed_by_platform, consumed_by_user_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(action_id) DO NOTHING`,
      )
      .run(
        action.actionId,
        action.tokenSha256,
        action.runId,
        action.kind,
        action.expectedPlatform,
        action.expectedUserId,
        action.expectedMessageRef === null ? null : JSON.stringify(action.expectedMessageRef),
        action.expiresAt,
        action.consumedAt,
        action.consumedByPlatform,
        action.consumedByUserId,
        action.createdAt,
      );
    return result.changes === 1;
  }

  getSurfaceActionByTokenSha256(
    tokenSha256: string,
  ): ResultType<WorkflowSurfaceAction | null, DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const row = this.persistedRows(
        "SELECT * FROM workflow_surface_actions WHERE token_sha256 = ?",
      ).get(tokenSha256);
      return row === null ? Result.ok(null) : this.decodeRow(row, decodeWorkflowSurfaceActionRow);
    });
  }

  bindSurfaceActions(
    actionIds: readonly string[],
    messageRef: NonNullable<WorkflowSurfaceAction["expectedMessageRef"]>,
  ): void {
    if (actionIds.length === 0) return;
    runWorkflowTransactionForStoreHost(this.db, () => {
      for (const actionId of actionIds) {
        this.db.run(
          `UPDATE workflow_surface_actions SET expected_message_ref_json = ?
           WHERE action_id = ? AND consumed_at IS NULL`,
          [JSON.stringify(messageRef), actionId],
        );
      }
    });
  }

  expireActiveSurfaceActions(runId: string, now: number): void {
    this.db.run(
      `UPDATE workflow_surface_actions SET expires_at = ?
       WHERE run_id = ? AND consumed_at IS NULL AND expires_at > ?`,
      [now, runId, now],
    );
  }

  /**
   * A button works while its run is open, on whatever message Discord shows it. When it no longer does, its card is
   * out of date, so the card becomes due.
   */
  applySurfaceAction(input: {
    tokenSha256: string;
    platform: WorkflowSurfaceAction["expectedPlatform"];
    userId: string;
    messageRef: NonNullable<WorkflowSurfaceAction["expectedMessageRef"]>;
    now: number;
  }): ResultType<ApplyWorkflowSurfaceActionResult, ApplyWorkflowSurfaceActionError> {
    return runBunSqliteTransaction(
      this.db,
      (): ResultType<ApplyWorkflowSurfaceActionResult, ApplyWorkflowSurfaceActionError> => {
        const actionRow = this.persistedRows(
          "SELECT * FROM workflow_surface_actions WHERE token_sha256 = ?",
        ).get(input.tokenSha256);
        if (actionRow === null)
          return Result.ok<ApplyWorkflowSurfaceActionResult>({ status: "not_found" });
        const decodedAction = decodeWorkflowSurfaceActionRow({
          row: actionRow,
          schemaVersion: WORKFLOW_SCHEMA_VERSION,
        });
        if (decodedAction.isErr()) return Result.err(decodedAction.error);
        const action = decodedAction.value.value;
        const refuse = (
          status: "consumed" | "expired" | "stale",
        ): ResultType<ApplyWorkflowSurfaceActionResult, ApplyWorkflowSurfaceActionError> => {
          this.markSurfaceCardDue(action.runId);
          return Result.ok<ApplyWorkflowSurfaceActionResult>({ status });
        };
        if (
          action.expectedPlatform !== input.platform ||
          action.expectedUserId !== input.userId ||
          input.messageRef.platform !== input.platform
        ) {
          return Result.ok<ApplyWorkflowSurfaceActionResult>({ status: "unauthorized" });
        }
        if (action.consumedAt !== null) return refuse("consumed");
        if (action.expiresAt <= input.now) return refuse("expired");

        const runRow = this.persistedRows("SELECT * FROM workflow_runs WHERE run_id = ?").get(
          action.runId,
        );
        if (runRow === null)
          return Result.ok<ApplyWorkflowSurfaceActionResult>({ status: "stale" });
        const decodedRun = decodeWorkflowRunRow({
          row: runRow,
          schemaVersion: WORKFLOW_SCHEMA_VERSION,
        });
        if (decodedRun.isErr()) return Result.err(decodedRun.error);
        const run = decodedRun.value.value;
        const bindingRow = this.persistedRows(
          "SELECT * FROM workflow_surface_bindings WHERE run_id = ?",
        ).get(run.runId);
        if (bindingRow === null)
          return Result.ok<ApplyWorkflowSurfaceActionResult>({ status: "unauthorized" });
        const decodedBinding = decodeWorkflowSurfaceBindingRow({
          row: bindingRow,
          schemaVersion: WORKFLOW_SCHEMA_VERSION,
        });
        if (decodedBinding.isErr()) return Result.err(decodedBinding.error);
        const binding = decodedBinding.value.value;
        if (
          binding.permanentFailure !== null ||
          run.origin.client !== action.expectedPlatform ||
          run.origin.userId !== action.expectedUserId ||
          !run.progressTarget ||
          run.progressTarget.platform !== action.expectedPlatform ||
          run.progressTarget.channelId !== input.messageRef.channelId ||
          !sameWorkflowProgressTarget(run.progressTarget, binding.target)
        ) {
          return Result.ok<ApplyWorkflowSurfaceActionResult>({ status: "unauthorized" });
        }
        let nextState: WorkflowRunState;
        let valid: boolean;
        switch (action.kind) {
          case "cancel":
            nextState = "cancelled";
            valid = !["succeeded", "failed", "cancelled"].includes(run.state);
            break;
          case "pause":
            nextState = "paused";
            valid = ["queued", "running", "blocked"].includes(run.state);
            break;
          case "resume":
            nextState = "queued";
            valid = run.state === "paused";
            break;
        }
        if (!valid) return refuse("stale");
        const terminal = nextState === "cancelled";
        if (
          action.kind === "resume" &&
          !this.preparePausedOperationsForResume(run.runId, input.now)
        ) {
          return refuse("stale");
        }
        const result = this.db
          .query(
            `UPDATE workflow_runs SET state = ?, terminal_detail = ?,
           terminal_at = CASE WHEN ? THEN ? ELSE terminal_at END,
           claimed_by = NULL, claimed_at = NULL, updated_at = ?
           WHERE run_id = ? AND state = ?`,
          )
          .run(
            nextState,
            action.kind === "cancel" ? "Cancelled from surface control" : run.terminalDetail,
            terminal,
            input.now,
            input.now,
            run.runId,
            run.state,
          );
        if (result.changes !== 1)
          return Result.ok<ApplyWorkflowSurfaceActionResult>({ status: "stale" });
        if (action.kind === "pause") {
          this.prepareOperationsForPause(run.runId, input.now, "Paused from surface control");
          this.cancelDispatchesForPause(run.runId);
        } else if (action.kind === "cancel") {
          this.db.run(
            `UPDATE workflow_operations SET state = 'cancelled', error = 'Cancelled from surface control',
           terminal_at = ?, updated_at = ?
           WHERE run_id = ? AND state IN ('queued', 'dispatched', 'running', 'blocked')`,
            [input.now, input.now, run.runId],
          );
          this.db.run(
            `UPDATE workflow_waits SET state = 'cancelled', claimed_by = NULL, claimed_at = NULL,
           resolved_at = ?, updated_at = ?
           WHERE run_id = ? AND state IN ('pending', 'claimed')`,
            [input.now, input.now, run.runId],
          );
          this.db.run(
            `UPDATE workflow_request_dispatches SET active = 0,
           updated_at = ?
           WHERE run_id = ? AND active = 1`,
            [input.now, run.runId],
          );
        }
        this.options.testHooks?.afterSurfaceActionStateChange?.();
        const consumed = this.db
          .query(
            `UPDATE workflow_surface_actions SET consumed_at = ?, consumed_by_platform = ?,
           consumed_by_user_id = ? WHERE action_id = ? AND consumed_at IS NULL`,
          )
          .run(input.now, input.platform, input.userId, action.actionId);
        if (consumed.changes !== 1) {
          return Result.err(
            new WorkflowSurfaceActionAtomicityConflict({
              stage: "consume",
              message: "Workflow surface action consumption conflicted after its state change",
            }),
          );
        }
        const updatedRunRow = this.persistedRows(
          "SELECT * FROM workflow_runs WHERE run_id = ?",
        ).get(run.runId);
        if (updatedRunRow === null) {
          return Result.err(
            new WorkflowSurfaceActionAtomicityConflict({
              stage: "load-updated-run",
              message: "Workflow run disappeared after its surface action state change",
            }),
          );
        }
        const decodedUpdatedRun = decodeWorkflowRunRow({
          row: updatedRunRow,
          schemaVersion: WORKFLOW_SCHEMA_VERSION,
        });
        if (decodedUpdatedRun.isErr()) return Result.err(decodedUpdatedRun.error);
        const updatedRun = decodedUpdatedRun.value.value;
        const runEventInserted = this.insertActionOutboxEntry({
          outboxId: `${action.actionId}:run:${run.runId}`,
          actionId: action.actionId,
          runId: run.runId,
          eventType: "evt.workflow.run.changed",
          payload: {
            runId: run.runId,
            revisionId: updatedRun.revisionId,
            state: updatedRun.state,
            previousState: run.state,
            ts: input.now,
          },
          now: input.now,
        });
        if (!runEventInserted) {
          return Result.err(
            new WorkflowSurfaceActionAtomicityConflict({
              stage: "insert-run-event",
              message: "Workflow run-change outbox identity already exists",
            }),
          );
        }
        const progressEventInserted = this.insertActionOutboxEntry({
          outboxId: `${action.actionId}:progress:${run.runId}`,
          actionId: action.actionId,
          runId: run.runId,
          eventType: "evt.workflow.progress.requested",
          payload: {
            runId: run.runId,
            revisionId: updatedRun.revisionId,
            reason: "state_changed",
            ts: input.now,
          },
          now: input.now,
        });
        if (!progressEventInserted) {
          return Result.err(
            new WorkflowSurfaceActionAtomicityConflict({
              stage: "insert-progress-event",
              message: "Workflow progress outbox identity already exists",
            }),
          );
        }
        return Result.ok<ApplyWorkflowSurfaceActionResult>({
          status: "applied",
          action,
          runIds: [run.runId],
        });
      },
      classifyWorkflowSqliteDriverFailure,
    );
  }

  private insertActionOutboxEntry(input: {
    outboxId: string;
    actionId: string;
    runId: string;
    eventType: string;
    payload: JsonValue;
    now: number;
  }): boolean {
    return (
      this.db.run(
        `INSERT INTO workflow_action_outbox (
         outbox_id, action_id, run_id, event_type, payload_json, published_at,
         projected_at, attempt_count, next_attempt_at, last_error, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, NULL, NULL, ?, ?)
       ON CONFLICT(outbox_id) DO NOTHING`,
        [
          input.outboxId,
          input.actionId,
          input.runId,
          input.eventType,
          JSON.stringify(input.payload),
          input.now,
          input.now,
        ],
      ).changes === 1
    );
  }

  listPendingActionOutboxEvents(
    now: number,
    limit = 100,
  ): ResultType<WorkflowActionOutboxEntry[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const rows = this.persistedRows(
        `SELECT * FROM workflow_action_outbox
         WHERE published_at IS NULL AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ORDER BY created_at, outbox_id LIMIT ?`,
      ).all(now, boundedLimit(limit));
      return this.decodeRows(rows, decodeWorkflowActionOutboxRow);
    });
  }

  markActionOutboxPublished(input: { outboxId: string; now: number }): boolean {
    return (
      this.db
        .query(
          `UPDATE workflow_action_outbox SET published_at = ?, next_attempt_at = NULL,
             last_error = NULL, updated_at = ?
           WHERE outbox_id = ? AND published_at IS NULL`,
        )
        .run(input.now, input.now, input.outboxId).changes === 1
    );
  }

  recordActionOutboxFailure(input: { outboxId: string; error: string; now: number }): void {
    this.db.run(
      `UPDATE workflow_action_outbox SET attempt_count = attempt_count + 1,
         next_attempt_at = ?, last_error = ?, updated_at = ?
       WHERE outbox_id = ? AND published_at IS NULL`,
      [input.now + 1_000, input.error.slice(0, 16_384), input.now, input.outboxId],
    );
  }

  listPendingActionOutboxProjections(
    limit = 100,
  ): ResultType<WorkflowActionOutboxEntry[], DurableWorkflowReadError> {
    return captureWorkflowRead(() => {
      const rows = this.persistedRows(
        `SELECT * FROM workflow_action_outbox
         WHERE event_type = 'evt.workflow.progress.requested' AND projected_at IS NULL
         ORDER BY created_at, outbox_id LIMIT ?`,
      ).all(boundedLimit(limit));
      return this.decodeRows(rows, decodeWorkflowActionOutboxRow);
    });
  }

  markActionOutboxProjected(input: { outboxId: string; now: number }): boolean {
    return (
      this.db
        .query(
          `UPDATE workflow_action_outbox SET projected_at = ?, updated_at = ?
           WHERE outbox_id = ? AND projected_at IS NULL`,
        )
        .run(input.now, input.now, input.outboxId).changes === 1
    );
  }
}
