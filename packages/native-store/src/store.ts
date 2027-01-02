import type { ScheduledWake } from "@stanley2058/lilac-surface-contracts/events";
import {
  MAX_REPLAY_TEXT_LENGTH,
  OUTLINE_PAGE_TURNS,
  dmRewindDisabledReason,
  dmRewindReasonText,
  startsContextWindow,
  turnPreviewText,
  type ModelReasoning,
  type ThreadOutline,
  type ReferenceTurn,
  type TurnPreview,
} from "@stanley2058/lilac-client-protocol";
import { outlineContextWindows } from "./outline";
import { isNativeServiceMessage } from "./message-ownership";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  ActivityText,
  NativeQuestion,
  NativeSecretRequest,
  NativeDeploymentSettings,
  SidebarPreferences,
  NativeRpcInputs,
  NativeRpcOutputs,
  DisplayMessage,
  Hydration,
  NativeInput,
  NativeInputReceipt,
  NativeThread,
  NativeUser as DisplayUser,
  Participant,
  PendingSecretRequest,
  QueuedInput,
  TurnPage,
  LiveUpdate,
  ReadyTurnSlot,
  ReplayCheckpoint,
  ReplayReply,
  ScheduledRunCard,
  TurnSlot,
} from "@stanley2058/lilac-client-protocol";
import { isPendingSecretRequest } from "@stanley2058/lilac-client-protocol";
import {
  classifyBunSqliteError,
  CorruptPersistedFields,
  createLogger,
  formatTaggedErrorForLog,
  isTemporarySqliteFailure,
  MalformedSerialization,
  runBunSqliteTransaction,
  UnsupportedVersion,
  type PersistedDataError,
  type DurableResolvedModelRequest,
} from "@stanley2058/lilac-utils";
import { Result, type Result as ResultType } from "better-result";
import type { NativeOutputProjectionState } from "./output-projection-codec";
import { configureSqliteConnection, SQL_WHITESPACE } from "@stanley2058/lilac-utils/sqlite";
import { nativeThreadCapabilities, type NativeThreadGrant } from "./authority";
import {
  decodeNativeRecord,
  type NativeSendGroup,
  type NativeHtmlPreviewRecord,
  type NativeInputRecord,
  type NativeMutationResult,
  type NativePersistedRow,
  type NativeRecord,
  type NativeThreadRecord,
  type NativeAgentStreamRecord,
  type NativeUploadRecord,
  type NativeUser,
} from "./codec";
import { nativeOutputEventId, nativeUserDisplay } from "./identity";
import { TURN_CREATED_AT, turnCompletedAtSql } from "./turn-timing";
import { nativeFailure, NativeStoreFailure } from "./errors";
import { NATIVE_UPLOAD_STAGING_MS } from "./upload-staging";
import { wireActivityPart, wireChange, wireMessage } from "./activity-text";

const logger = createLogger({ module: "surface:native:store" });

export type NativeStoreError = NativeStoreFailure | PersistedDataError;
export type NativeStoreResult<T> = ResultType<T, NativeStoreError>;
const REPLAY_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const REPLAY_BYTE_CAP = 128 * 1024 * 1024;
export const WINDOW_BYTES = 224 * 1024;
const WINDOW_TURNS = 5;
// One below the slot's message limit, so a turn's first message can rejoin its newest ones.
const WINDOW_TURN_MESSAGES = 127;
const canonicalInput = `i.kind='input' AND i.thread_id=?
  AND json_extract(i.data_json,'$.value.state') IN ('admitted','canceled')
  AND EXISTS(SELECT 1 FROM native_records t WHERE t.kind='turn' AND t.thread_id=i.thread_id
    AND t.id=json_extract(i.data_json,'$.value.turnId'))`;
const sidebarActivity = `COALESCE((SELECT MAX(a.updated_at) FROM native_records a WHERE a.thread_id=r.id AND a.kind IN ('turn','input')),json_extract(r.data_json,'$.value.createdAt'))`;

type OutputAttempt = {
  requestId: string;
  attemptId: string;
  /** The attempt that a reset replaces. */
  previousAttemptId?: string;
  run?: number;
};
type OutputConversation = NativeThreadRecord | NativeAgentStreamRecord;
type ReplayConversation = Pick<
  OutputConversation,
  "id" | "historyGeneration" | "revision" | "updatedAt"
>;

type SendGroupOutcome = "dropped" | "waiting" | "delivered";
const SEND_REWOUND = "The destination was rewound after the send";

type StoredRow = NativePersistedRow & { id: string; position: number };
type DisplayTurnRow = NativePersistedRow & {
  last_message_index: number;
  first_created_at: number | null;
  run_is_visible: number;
};
type DisplayTurn = {
  readonly row: DisplayTurnRow | null;
  preview?: NativeThread["preview"];
};

function nativeSqliteFailure(cause: Error): NativeStoreFailure | undefined {
  const classified = classifyBunSqliteError(cause);
  if (!classified) return undefined;
  return new NativeStoreFailure({
    code: "sqlite",
    message: `Native store SQLite failure: ${classified.code}`,
    temporary: isTemporarySqliteFailure(classified),
  });
}

export function nativeStoreTransaction<T>(
  db: Database,
  operation: () => NativeStoreResult<T>,
): NativeStoreResult<T> {
  return runBunSqliteTransaction(db, operation, nativeSqliteFailure);
}

function fingerprint(value: object): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function htmlPreviewKey(turnId: string, path: string): string {
  return fingerprint({ kind: "html-preview", turnId, path });
}

/**
 * What makes two sends the same message. A page that lost its copy sends the text again, and then the mode,
 * the model, the device and the history are those of the new moment.
 */
function inputPayload(input: NativeInput): object {
  const ofTheMoment = {
    mode: undefined,
    modelId: undefined,
    reasoning: undefined,
    deviceId: undefined,
    historyGeneration: undefined,
  };
  return { operation: "input", ...input, ...ofTheMoment };
}

function commandKey(actorId: string, commandId: string): string {
  return fingerprint({ actorId, commandId });
}

function inputReceipt(input: NativeInputRecord): NativeInputReceipt {
  return {
    commandId: input.commandId,
    inputId: input.id,
    messageId: input.messageId,
    turnId: input.turnId,
    state: input.state,
    runId: input.runId,
  };
}

/**
 * A client picks the mode from its view of the run, which can be stale by the time the input
 * arrives. The thread's actual run state decides instead of rejecting the input.
 */
function admittedInputMode(
  input: Pick<NativeInput, "mode" | "command">,
  activeRunId: string | undefined,
  answeringActiveSync: boolean,
): NativeInput["mode"] {
  switch (true) {
    case answeringActiveSync:
      return "steer";
    case !activeRunId:
      return "prompt";
    case input.mode === "prompt" || !!input.command:
      return "followup";
    default:
      return input.mode;
  }
}

function nativeTextParts(text: string): DisplayMessage["parts"] {
  const parts: DisplayMessage["parts"] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + 8192);
    const code = text.charCodeAt(end - 1);
    if (end < text.length && code >= 0xd800 && code <= 0xdbff) end--;
    parts.push({ type: "text", text: text.slice(offset, end) });
    offset = end;
  }
  if (parts.length === 0) parts.push({ type: "text", text: "" });
  return parts;
}

function isPersistedDataError(error: Error): error is PersistedDataError {
  return (
    error instanceof CorruptPersistedFields ||
    error instanceof MalformedSerialization ||
    error instanceof UnsupportedVersion
  );
}

export function nullableAuthority<T>(result: NativeStoreResult<T>): NativeStoreResult<T | null> {
  return result.tryRecover((error) => {
    if (
      error._tag === "NativeStoreFailure" &&
      (error.code === "forbidden" || error.code === "not-found")
    )
      return Result.ok(null);
    return Result.err(error);
  });
}

const TURN_POSTED = "json_extract(t.data_json,'$.value.messages[0].id')=t.id";
const TURN_COMPLETED_AT = turnCompletedAtSql();

/** The user that authors messages Lilac posts or sends on an agent's behalf. */
export const NATIVE_SERVICE_USER_ID = "lilac";
/**
 * An agent steer with this command ID prefix becomes a follow-up when its run ends before the
 * steer lands, so the message still reaches the thread.
 */
export const NATIVE_AUTO_STEER_COMMAND_PREFIX = "agent-auto-";
/** An input with this command ID prefix runs its turn without a visible message. */
export const NATIVE_JOB_WAKE_COMMAND_PREFIX = "job-wake:";
// Bun's SQLite recompiles these native_records lookups on each binding of a bare
// thread ID. Casting the first parameter keeps the prepared plan and the column index.
const THREAD_ID_PARAM = "CAST(?1 AS TEXT)";
const TURN_VISIBLE = "json_array_length(data_json,'$.value.messages')>0";
/**
 * A finished scheduled run whose agent worked but wrote no reply. Nobody has to read it, so the
 * thread keeps the status of the turn before it.
 */
const TURN_IS_QUIET_SCHEDULE = `CASE WHEN json_extract(data_json,'$.value.messages[0].parts[0].type')='data-schedule'
  AND json_extract(data_json,'$.value.state')='complete'
  THEN NOT EXISTS (
    SELECT 1 FROM json_each(data_json,'$.value.messages') m,json_each(m.value,'$.parts') p
    WHERE json_extract(m.value,'$.role')='assistant'
      AND COALESCE(json_extract(m.value,'$.metadata.phase'),'final')='final'
      AND json_extract(p.value,'$.type') IN ('text','data-resource','data-question','data-secret-request'))
  ELSE 0 END`;
const PENDING_QUESTIONS = `SELECT DISTINCT r.id,r.thread_id,
    json_extract(p.value,'$.data.respondentId'),json_extract(p.value,'$.data.historyGeneration')
  FROM native_records r,json_each(r.data_json,'$.value.messages') m,json_each(m.value,'$.parts') p
  WHERE r.kind='turn'
    AND (r.data_json GLOB '*"data-question"*' OR r.data_json GLOB '*"data-secret-request"*')
    AND json_extract(p.value,'$.type') IN ('data-question','data-secret-request')
    AND json_extract(p.value,'$.data.view.state')='pending'`;

const CANONICAL_INPUT_ATTRIBUTES =
  "json_extract(i.data_json,'$.value.completedAt') IS NOT NULL AND json_extract(i.data_json,'$.value.mode')!='steer' AND json_extract(i.data_json,'$.value.state') IN ('admitted','canceled')";
const CANONICAL_INPUT_FILTER = `${CANONICAL_INPUT_ATTRIBUTES} AND EXISTS(SELECT 1 FROM native_records t WHERE t.kind='turn' AND t.id=json_extract(i.data_json,'$.value.turnId'))`;

type RequestOutcome = "completed" | "failed" | "cancelled";

/** What a turn is after its request has ended in this way. */
export const TURN_ENDS: Record<RequestOutcome, "complete" | "failed" | "canceled"> = {
  completed: "complete",
  failed: "failed",
  cancelled: "canceled",
};

function hasTurnEnded({ state }: ReadyTurnSlot): boolean {
  return state === "complete" || state === "failed" || state === "canceled";
}

function notificationBody(thread: NativeThread, preview: string) {
  if (thread.displayStatus === "error") return "Run failed";
  if (thread.displayStatus === "input" || thread.waitingOn === "input") return "Needs your input";
  return preview || "Response finished";
}

function dmPreviewText(source: string, complete = true) {
  const text = source.replace(/\s+/gu, " ").trim();
  const preview = text.match(complete ? /^.{1,160}/u : /^.{160}/u)?.[0];
  if (!preview || preview === source) return preview;
  // Bun can keep the whole answer alive behind a cached substring. Copy its exact code units.
  return Buffer.from(preview, "utf16le").toString("utf16le");
}

function titleContextMessages(
  turn: ReadyTurnSlot,
): Array<{ readonly role: "user" | "assistant"; readonly text: string }> {
  const user = turn.messages
    .filter((message) => message.role === "user")
    .map(messageText)
    .join("\n")
    .trim();
  const assistant = finalAssistantText(turn.messages);
  return [
    ...(user ? [{ role: "user" as const, text: user.slice(0, 2000) }] : []),
    ...(assistant ? [{ role: "assistant" as const, text: assistant.slice(0, 2000) }] : []),
  ];
}

function withResourcePartState(
  turn: ReadyTurnSlot,
  resourceId: string,
  state: NativeUploadRecord["state"],
): { readonly messages: ReadyTurnSlot["messages"]; readonly changes: LiveUpdate["changes"] } {
  const changes: LiveUpdate["changes"] = [];
  const messages = turn.messages.map((message) => ({
    ...message,
    parts: message.parts.map((part, partIndex) => {
      if (part.type !== "data-resource" || part.data.resourceId !== resourceId) return part;
      const updated = { ...part, data: { ...part.data, state } };
      changes.push({
        kind: "set-part",
        turnId: turn.turnId,
        position: turn.position,
        messageId: message.id,
        partIndex,
        part: updated,
      });
      return updated;
    }),
  }));
  return { messages, changes };
}

function isLinkableServiceMessage(message: ReadyTurnSlot["messages"][number]): boolean {
  return (
    message.role === "assistant" &&
    isNativeServiceMessage(message, "lilac") &&
    message.parts.some((part) => part.type === "text" || part.type === "data-resource")
  );
}

function linkableMessageIds(slot: ReadyTurnSlot): string[] {
  return slot.messages.filter(isLinkableServiceMessage).map((message) => message.id);
}

function secretRequestMessage(request: NativeSecretRequest): DisplayMessage {
  const id = request.secretRequestId;
  return { id, role: "assistant", parts: [{ type: "data-secret-request", id, data: request }] };
}

/** The messages of one request in one thread that its transcript must know. */
export type NativeMessageLink = { requestId: string; threadId: string; messageIds: string[] };

type NativeAcceptInputOptions = {
  readonly resolvedModelId?: string;
  readonly resolvedModelRequest?: DurableResolvedModelRequest;
  readonly activeRunId?: string;
  readonly authorId?: string;
  readonly scheduledRun?: ScheduledRunCard;
  readonly scheduledWake?: ScheduledWake;
};

export class NativeStore {
  private lastDisplayTurn?: { threadId: string; version: string; display: DisplayTurn };
  private readonly listeners = new Set<(threadId: string) => void>();
  private readonly pendingNotifications = new Set<string>();
  private notificationScheduled = false;
  // Runner and workflow state: both are re-reported after a restart, so neither is persisted.
  private readonly waitingRuns = new Map<string, string>();
  private readonly activeWorkflows = new Map<string, Set<string>>();
  private readonly activeSchedules = new Set<string>();
  private readonly reportedUnreadable = new Set<string>();
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {}

  subscribe(listener: (threadId: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  subscribeChanges(listener: (threadId: string) => void): () => void {
    return this.subscribe(listener);
  }
  notifyDisplayChanged(threadId: string): void {
    this.notify(threadId);
  }

  setRunWaiting(threadId: string, runId: string, waiting: boolean): void {
    if (waiting === (this.waitingRuns.get(threadId) === runId)) return;
    if (waiting) this.waitingRuns.set(threadId, runId);
    else this.waitingRuns.delete(threadId);
    this.notify(threadId);
  }

  setWorkflowActive(threadId: string, runId: string, active: boolean): void {
    const runs = this.activeWorkflows.get(threadId) ?? new Set<string>();
    if (active === runs.has(runId)) return;
    if (active) runs.add(runId);
    else runs.delete(runId);
    if (runs.size) this.activeWorkflows.set(threadId, runs);
    else this.activeWorkflows.delete(threadId);
    this.notify(threadId);
  }

  clearEndedWorkflows(active: ReadonlySet<string>): void {
    for (const [threadId, runs] of this.activeWorkflows) {
      for (const runId of runs) {
        if (!active.has(runId)) this.setWorkflowActive(threadId, runId, false);
      }
    }
  }

  setScheduleActive(threadId: string, active: boolean): void {
    if (active === this.activeSchedules.has(threadId)) return;
    if (active) this.activeSchedules.add(threadId);
    else this.activeSchedules.delete(threadId);
    this.notify(threadId);
  }

  private notify(threadId: string): void {
    this.pendingNotifications.add(threadId);
    if (this.notificationScheduled) return;
    this.notificationScheduled = true;
    queueMicrotask(() => {
      this.notificationScheduled = false;
      const changed = [...this.pendingNotifications];
      this.pendingNotifications.clear();
      for (const id of changed) for (const listener of this.listeners) listener(id);
    });
  }

  initialize(): NativeStoreResult<void> {
    configureSqliteConnection(this.db);
    this.db.run("PRAGMA foreign_keys = ON");
    return nativeStoreTransaction(this.db, () => {
      const version =
        this.db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
      if (version > 8)
        return Result.err(
          nativeFailure("invalid", "Native store version is newer than this build"),
        );
      this.db
        .run(`CREATE TABLE IF NOT EXISTS native_records (kind TEXT NOT NULL, id TEXT NOT NULL, thread_id TEXT, position INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, format_version INTEGER NOT NULL, data_json TEXT NOT NULL, PRIMARY KEY(kind,id));
        CREATE UNIQUE INDEX IF NOT EXISTS native_dm_user ON native_records(json_extract(data_json,'$.value.starterId')) WHERE kind='thread' AND json_extract(data_json,'$.value.kind')='dm';
        CREATE INDEX IF NOT EXISTS native_input_delivery ON native_records(json_extract(data_json,'$.value.deliveryId')) WHERE kind='input';
        CREATE INDEX IF NOT EXISTS native_input_request ON native_records(json_extract(data_json,'$.value.requestId')) WHERE kind='input';
        CREATE INDEX IF NOT EXISTS native_input_turn ON native_records(thread_id,json_extract(data_json,'$.value.turnId')) WHERE kind='input';
        CREATE INDEX IF NOT EXISTS native_pending_inputs ON native_records(thread_id,position) WHERE kind='input' AND json_extract(data_json,'$.value.completedAt') IS NULL AND json_extract(data_json,'$.value.state') IN ('uploading','queued','admitted');
        CREATE INDEX IF NOT EXISTS native_input_created ON native_records(thread_id,json_extract(data_json,'$.value.createdAt'),position) WHERE kind='input';
        CREATE INDEX IF NOT EXISTS native_records_thread_position ON native_records(kind,thread_id,position);
        CREATE INDEX IF NOT EXISTS native_records_updated ON native_records(kind,updated_at DESC,id);
        CREATE INDEX IF NOT EXISTS native_records_activity ON native_records(thread_id,kind,updated_at DESC);
        CREATE TABLE IF NOT EXISTS native_user_identity (id TEXT PRIMARY KEY, provider_id TEXT NOT NULL UNIQUE, role TEXT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS native_single_owner ON native_user_identity(role) WHERE role = 'owner';
        CREATE TABLE IF NOT EXISTS native_surface_read (thread_id TEXT NOT NULL,reader_id TEXT NOT NULL,position INTEGER NOT NULL,message_index INTEGER NOT NULL,generation INTEGER NOT NULL,PRIMARY KEY(thread_id,reader_id));
        CREATE TABLE IF NOT EXISTS native_grants (thread_id TEXT NOT NULL,user_id TEXT NOT NULL,grant_mode TEXT NOT NULL CHECK(grant_mode IN ('read','edit')),PRIMARY KEY(thread_id,user_id));
        CREATE TABLE IF NOT EXISTS native_changes (thread_id TEXT NOT NULL,revision INTEGER NOT NULL,generation INTEGER NOT NULL,created_at INTEGER NOT NULL,byte_size INTEGER NOT NULL,kind TEXT NOT NULL,record_id TEXT NOT NULL,format_version INTEGER NOT NULL DEFAULT 1,data_json TEXT,PRIMARY KEY(thread_id,revision));
        CREATE INDEX IF NOT EXISTS native_changes_age ON native_changes(created_at);
        CREATE TABLE IF NOT EXISTS native_projection_receipts (event_id TEXT PRIMARY KEY,thread_id TEXT NOT NULL,generation INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS native_user_preferences (user_id TEXT PRIMARY KEY,auto_settle_days INTEGER NOT NULL DEFAULT 3 CHECK(auto_settle_days IN (1,3,5,7,30)));
        CREATE TABLE IF NOT EXISTS native_thread_preferences (user_id TEXT NOT NULL,thread_id TEXT NOT NULL,section TEXT NOT NULL CHECK(section IN ('pinned','active','settled')),position INTEGER NOT NULL,last_activity INTEGER NOT NULL,touched_at INTEGER NOT NULL,PRIMARY KEY(user_id,thread_id));
        CREATE INDEX IF NOT EXISTS native_thread_preferences_order ON native_thread_preferences(user_id,section,position,thread_id);
        CREATE TABLE IF NOT EXISTS native_push_keys (id INTEGER PRIMARY KEY CHECK(id=1),public_key TEXT NOT NULL,private_key TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS native_push_subscriptions (endpoint TEXT PRIMARY KEY,user_id TEXT NOT NULL,p256dh TEXT NOT NULL,auth TEXT NOT NULL,completion INTEGER NOT NULL,failure INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS native_model_favorites (user_id TEXT NOT NULL,model_id TEXT NOT NULL,PRIMARY KEY(user_id,model_id));
        CREATE TABLE IF NOT EXISTS native_web_sessions (token_hash TEXT PRIMARY KEY,id TEXT NOT NULL UNIQUE,user_id TEXT NOT NULL,provider_user_id TEXT NOT NULL,provider_session_id TEXT NOT NULL UNIQUE,user_agent TEXT NOT NULL,last_used_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,provider_checked_at INTEGER NOT NULL,push_endpoint TEXT);
        PRAGMA user_version = 8;`);
      this.db.run(`
        CREATE TEMP TABLE IF NOT EXISTS native_pending_questions (turn_id TEXT NOT NULL,thread_id TEXT NOT NULL,respondent_id TEXT NOT NULL,generation INTEGER NOT NULL,PRIMARY KEY(thread_id,respondent_id,generation,turn_id));
        DELETE FROM native_pending_questions;
        INSERT INTO native_pending_questions ${PENDING_QUESTIONS};
        CREATE TEMP TRIGGER IF NOT EXISTS native_questions_insert AFTER INSERT ON main.native_records WHEN new.kind='turn' BEGIN
          INSERT OR IGNORE INTO native_pending_questions ${PENDING_QUESTIONS} AND r.id=new.id; END;
        CREATE TEMP TRIGGER IF NOT EXISTS native_questions_update AFTER UPDATE ON main.native_records WHEN new.kind='turn' BEGIN
          DELETE FROM native_pending_questions WHERE turn_id=old.id;
          INSERT OR IGNORE INTO native_pending_questions ${PENDING_QUESTIONS} AND r.id=new.id; END;
        CREATE TEMP TRIGGER IF NOT EXISTS native_questions_delete AFTER DELETE ON main.native_records WHEN old.kind='turn' BEGIN
          DELETE FROM native_pending_questions WHERE turn_id=old.id; END;
      `);
      return Result.ok(undefined);
    });
  }

  close(): void {
    this.listeners.clear();
    this.db.close();
  }

  private readRecord(
    kind: NativeRecord["kind"],
    id: string,
  ): NativeStoreResult<NativeRecord | null> {
    const row = this.db
      .query<StoredRow, [string, string]>(
        "SELECT id,position,format_version,data_json FROM native_records WHERE kind=? AND id=?",
      )
      .get(kind, id);
    if (!row) return Result.ok(null);
    return decodeNativeRecord(row).map((decoded) => decoded.value);
  }

  private readRows(sql: string, params: (string | number)[]): NativeStoreResult<NativeRecord[]> {
    const rows = this.db.query<StoredRow, (string | number)[]>(sql).all(...params);
    return Result.all(rows.map((row) => decodeNativeRecord(row))).map((decoded) =>
      decoded.map((record) => record.value),
    );
  }

  /** As readRows, for steps that span threads or repeat: one bad row must not stop them. */
  private readableRows(
    sql: string,
    params: (string | number)[],
  ): NativeStoreResult<NativeRecord[]> {
    const rows = this.db.query<StoredRow, (string | number)[]>(sql).all(...params);
    return Result.all(rows.map((row) => this.skipUnreadable(row.id, decodeNativeRecord(row)))).map(
      (decoded) => decoded.flatMap((record) => (record ? [record.value] : [])),
    );
  }

  /**
   * Yields undefined when a stored row behind the item does not decode, so that a step over many
   * items goes on. Most of these steps run again on each change, so an item is logged once.
   */
  skipUnreadable<T, E extends Error>(
    id: string,
    result: ResultType<T, E>,
  ): ResultType<T | undefined, E> {
    return result.match<ResultType<T | undefined, E>>({
      ok: (value) => Result.ok(value),
      err: (error) => {
        if (!isPersistedDataError(error)) return Result.err(error);
        if (!this.reportedUnreadable.has(id))
          logger.warn("native item skipped because a stored row does not decode", {
            id,
            ...formatTaggedErrorForLog(error),
          });
        this.reportedUnreadable.add(id);
        return Result.ok(undefined);
      },
    });
  }

  private writeRecord(id: string, record: NativeRecord, threadId?: string, position = 0): void {
    this.db
      .query(
        "INSERT INTO native_records(kind,id,thread_id,position,updated_at,format_version,data_json) VALUES(?,?,?,?,?,1,?) ON CONFLICT(kind,id) DO UPDATE SET thread_id=excluded.thread_id,position=excluded.position,updated_at=excluded.updated_at,data_json=excluded.data_json",
      )
      .run(record.kind, id, threadId ?? null, position, this.now(), JSON.stringify(record));
  }

  initializeDeployment(settings: NativeDeploymentSettings): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const existing = yield* this.readRecord("deployment", "instance");
        if (existing) return Result.ok();
        this.writeRecord("instance", { kind: "deployment", value: { settings, revision: 0 } });
        return Result.ok();
      }, this),
    );
  }

  getDeployment(): NativeStoreResult<NativeRpcOutputs["config"]["readDeployment"]> {
    return nativeStoreTransaction(this.db, () =>
      this.readRecord("deployment", "instance").andThen((record) =>
        record?.kind === "deployment"
          ? Result.ok(record.value)
          : Result.err(nativeFailure("not-found", "Deployment settings are unavailable")),
      ),
    );
  }

  readDeployment(actorId: string): NativeStoreResult<NativeRpcOutputs["config"]["readDeployment"]> {
    return this.requireOwner(actorId).andThen(() => this.getDeployment());
  }

  setDeployment(
    actorId: string,
    input: NativeRpcInputs["config"]["setDeployment"],
  ): NativeStoreResult<NativeRpcOutputs["config"]["readDeployment"]> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.requireOwner(actorId);
        const current = yield* this.getDeployment();
        if (input.expectedRevision !== current.revision)
          return Result.err(
            nativeFailure("conflict", "Deployment settings changed since they were loaded"),
          );
        if (fingerprint(current.settings) === fingerprint(input.settings))
          return Result.ok(current);
        const value = {
          settings: {
            ...input.settings,
            transport: input.settings.transport ?? current.settings.transport,
            dmContextGapMs: input.settings.dmContextGapMs ?? current.settings.dmContextGapMs,
            dmTimestampGapMs: input.settings.dmTimestampGapMs ?? current.settings.dmTimestampGapMs,
          },
          revision: current.revision + 1,
        };
        this.writeRecord("instance", { kind: "deployment", value });
        this.notify("");
        return Result.ok(value);
      }, this),
    );
  }

  getUser(id: string): NativeStoreResult<NativeUser> {
    return nativeStoreTransaction(this.db, () =>
      this.readRecord("user", id).andThen((record) =>
        record?.kind === "user"
          ? Result.ok(record.value)
          : Result.err(nativeFailure("not-found", "Native user is unavailable")),
      ),
    );
  }

  findUserByProviderId(providerId: string): NativeStoreResult<NativeUser | null> {
    return nativeStoreTransaction(this.db, () => {
      const row = this.db
        .query<{ id: string }, [string]>("SELECT id FROM native_user_identity WHERE provider_id=?")
        .get(providerId);
      if (!row) return Result.ok(null);
      return this.getUser(row.id);
    });
  }

  upsertUser(user: NativeUser): NativeStoreResult<NativeUser> {
    return nativeStoreTransaction(this.db, () => {
      this.db
        .query(
          "INSERT INTO native_user_identity(id,provider_id,role) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET provider_id=excluded.provider_id,role=excluded.role",
        )
        .run(user.id, user.providerId, user.role);
      this.writeRecord(user.id, { kind: "user", value: user });
      this.notify("");
      return Result.ok(user);
    });
  }

  setUserProfile(
    actorId: string,
    input: {
      displayName?: string;
      avatar?: NativeUser["avatar"] | null;
      providerAvatarUrl?: string | null;
    },
  ): NativeStoreResult<NativeUser> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const current = yield* this.getUser(actorId);
        if (current.role === "service")
          return Result.err(nativeFailure("forbidden", "Service profiles cannot be edited here"));
        if (
          input.displayName !== undefined &&
          (!input.displayName.trim() || input.displayName.length > 256)
        )
          return Result.err(
            nativeFailure("invalid", "Display name must contain 1 to 256 characters"),
          );
        const { avatar: oldAvatar, providerAvatarUrl: oldProviderAvatarUrl, ...base } = current;
        const avatar = input.avatar === undefined ? oldAvatar : input.avatar;
        const providerAvatarUrl =
          input.providerAvatarUrl === undefined ? oldProviderAvatarUrl : input.providerAvatarUrl;
        const next = {
          ...base,
          displayName: input.displayName?.trim() ?? current.displayName,
          ...(avatar ? { avatar } : {}),
          ...(providerAvatarUrl ? { providerAvatarUrl } : {}),
        };
        if (
          next.displayName === current.displayName &&
          (avatar ?? null) === (oldAvatar ?? null) &&
          (providerAvatarUrl ?? null) === (oldProviderAvatarUrl ?? null)
        )
          return Result.ok(current);
        return this.upsertUser(next);
      }, this),
    );
  }

  setAgentIdentity(
    actorId: string,
    input: {
      displayName?: string;
      avatar?: NativeUser["avatar"] | null;
      discordUserId?: string | null;
    },
  ): NativeStoreResult<NativeUser> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.requireOwner(actorId);
        if (
          input.displayName !== undefined &&
          (!input.displayName.trim() || input.displayName.length > 256)
        )
          return Result.err(
            nativeFailure("invalid", "Agent name must contain 1 to 256 characters"),
          );
        if (input.discordUserId != null && !/^[0-9]{1,20}$/.test(input.discordUserId))
          return Result.err(
            nativeFailure("invalid", "Discord user ID must contain 1 to 20 digits"),
          );
        const current = yield* this.getUser("lilac");
        const { avatar: previousAvatar, discordUserId: previousDiscordId, ...base } = current;
        const avatar = input.avatar === undefined ? previousAvatar : input.avatar;
        const discordUserId =
          input.discordUserId === undefined ? previousDiscordId : input.discordUserId;
        return this.upsertUser({
          ...base,
          displayName: input.displayName ?? current.displayName,
          ...(discordUserId ? { discordUserId } : {}),
          ...(avatar ? { avatar } : {}),
        });
      }, this),
    );
  }

  setToolMode(
    actorId: string,
    userId: string,
    toolMode: NativeUser["toolMode"],
  ): NativeStoreResult<NativeUser> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.requireOwner(actorId);
        const user = yield* this.getUser(userId);
        const next = { ...user, toolMode };
        yield* this.upsertUser(next);
        return Result.ok(next);
      }, this),
    );
  }

  requireOwner(actorId: string): NativeStoreResult<NativeUser> {
    return this.getUser(actorId).andThen((user) =>
      user.role === "owner"
        ? Result.ok(user)
        : Result.err(nativeFailure("forbidden", "Only the owner can perform this operation")),
    );
  }

  getThreadRecord(threadId: string): NativeStoreResult<NativeThreadRecord> {
    return nativeStoreTransaction(this.db, () => this.readThreadRecord(threadId));
  }

  private readThreadRecord(threadId: string): NativeStoreResult<NativeThreadRecord> {
    return this.readRecord("thread", threadId).andThen((record) =>
      record?.kind === "thread"
        ? Result.ok(record.value)
        : Result.err(nativeFailure("not-found", "Thread is unavailable")),
    );
  }

  ensureAgentStream(input: {
    taskTitle?: string;
    titlePrompt?: string;
    parentThreadId: string;
    parentRequestId: string;
    runId: string;
    requestId: string;
    messages: DisplayMessage[];
    state: ReadyTurnSlot["state"];
    startedAt: number;
  }): NativeStoreResult<NativeAgentStreamRecord> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const id = `agent_${fingerprint({ runId: input.runId }).slice(0, 48)}`;
        const existing = yield* this.readRecord("agent-stream", id);
        if (existing?.kind === "agent-stream") {
          const turn = yield* this.readRecord("turn", existing.value.turnId);
          if (turn?.kind !== "turn" || turn.value.messages.length || !input.messages.length)
            return Result.ok(existing.value);
          this.writeAgentStreamTurns(existing.value, turn, input.messages);
          return Result.ok(this.bump(existing.value, "reset", turn.value.turnId));
        }
        const value: NativeAgentStreamRecord = {
          id,
          state: input.state === "pending" || !input.state ? "running" : input.state,
          title: "Thinking…",
          taskTitle: input.taskTitle ?? input.titlePrompt?.replace(/\s+/g, " ").slice(0, 80),
          titlePrompt: input.taskTitle ? undefined : input.titlePrompt?.slice(0, 8000),
          parentThreadId: input.parentThreadId,
          parentRequestId: input.parentRequestId,
          runId: input.runId,
          requestId: input.requestId,
          turnId: randomUUID(),
          historyGeneration: 0,
          revision: 0,
          updatedAt: this.now(),
          deleted: false,
          mutationPending: false,
        };
        this.writeRecord(id, { kind: "agent-stream", value }, input.parentThreadId);
        const slot: ReadyTurnSlot = {
          kind: "ready",
          slotId: value.turnId,
          turnId: value.turnId,
          position: 0,
          state: input.state,
          startedAt: input.startedAt,
          messages: [],
        };
        this.writeAgentStreamTurns(value, { kind: "turn", value: slot }, input.messages);
        return Result.ok(this.bump(value, "turn", slot.turnId));
      }, this),
    );
  }

  unsettledAgentStreams(): NativeStoreResult<NativeAgentStreamRecord[]> {
    return nativeStoreTransaction(this.db, () =>
      this.readableRows(
        `SELECT * FROM native_records AS stream
         WHERE kind='agent-stream' AND json_valid(data_json) AND json_extract(data_json,'$.value.deleted')=0
           AND NOT EXISTS (SELECT 1 FROM native_projection_receipts
             WHERE event_id='agent_state_' || stream.id || '_' || json_extract(stream.data_json,'$.value.state'))`,
        [],
      ).map((records) =>
        records.flatMap((record) => (record.kind === "agent-stream" ? [record.value] : [])),
      ),
    );
  }

  findAgentStream(runId: string): NativeStoreResult<NativeAgentStreamRecord | null> {
    const id = `agent_${fingerprint({ runId }).slice(0, 48)}`;
    return nativeStoreTransaction(this.db, () =>
      this.readRecord("agent-stream", id).map((record) =>
        record?.kind === "agent-stream" && !record.value.deleted ? record.value : null,
      ),
    );
  }

  /** Null when the run has no stream. */
  agentStreamMessages(runId: string): NativeStoreResult<DisplayMessage[] | null> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const stream = yield* this.findAgentStream(runId);
        if (!stream) return Result.ok(null);
        const turns = yield* this.agentStreamTurns(stream);
        if (!turns.some((turn) => turn.value.turnId === stream.turnId)) return Result.ok(null);
        return Result.ok(turns.flatMap((turn) => turn.value.messages));
      }, this),
    );
  }

  /**
   * A null rewrite leaves the messages unchanged, but still splits an ended stream that holds
   * several exchanges in one turn.
   */
  rewriteAgentStream(
    runId: string,
    rewrite: (messages: readonly DisplayMessage[]) => DisplayMessage[] | null,
  ): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const stream = yield* this.findAgentStream(runId);
        if (!stream) return Result.ok(undefined);
        const turns = yield* this.agentStreamTurns(stream);
        const live = turns.find((turn) => turn.value.turnId === stream.turnId);
        if (!live) return Result.ok(undefined);
        const shown = turns.flatMap((turn) => turn.value.messages);
        // Streams written before exchanges had their own turns hold every exchange in one.
        const messages =
          rewrite(shown) ??
          (turns.length < streamExchanges(shown).length && live.value.state !== "running"
            ? shown
            : null);
        if (!messages) return Result.ok(undefined);
        this.writeAgentStreamTurns(stream, live, messages);
        this.bump(stream, "reset", stream.turnId);
        return Result.ok(undefined);
      }, this),
    );
  }

  private agentStreamTurns(stream: NativeAgentStreamRecord) {
    return this.readRows(
      "SELECT * FROM native_records WHERE kind='turn' AND thread_id=? ORDER BY position",
      [stream.id],
    ).map((records) => records.flatMap((record) => (record.kind === "turn" ? [record] : [])));
  }

  /**
   * Stores a stream's messages as one turn per exchange, so viewers load earlier exchanges only as
   * they reach them. The run's own turn, where its output lands, holds the last exchange.
   */
  private writeAgentStreamTurns(
    stream: NativeAgentStreamRecord,
    live: Extract<NativeRecord, { kind: "turn" }>,
    messages: readonly DisplayMessage[],
  ): void {
    const exchanges = streamExchanges(messages);
    const history = exchanges.slice(0, -1);
    this.db
      .query("DELETE FROM native_records WHERE kind='turn' AND thread_id=? AND id<>?")
      .run(stream.id, live.value.turnId);
    for (const [position, exchange] of history.entries()) {
      const turnId = `${stream.id}_x${position}`;
      const slot: ReadyTurnSlot = {
        kind: "ready",
        slotId: turnId,
        turnId,
        position,
        state: "complete",
        messages: exchange,
      };
      this.writeRecord(turnId, { kind: "turn", value: slot }, stream.id, position);
    }
    const position = history.length;
    this.writeRecord(
      live.value.turnId,
      {
        ...live,
        value: { ...live.value, position, messages: exchanges.at(-1) ?? [] },
      },
      stream.id,
      position,
    );
  }

  settleAgentStream(stream: NativeAgentStreamRecord, state: "complete" | "failed" | "canceled") {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const turn = yield* this.readRecord("turn", stream.turnId);
        if (turn?.kind !== "turn") return Result.ok(undefined);
        const eventId = `agent_state_${stream.id}_${state}`;
        // An agreeing end still confirms that the request no longer owns the stream's state.
        if (turn.value.state === state) {
          this.db
            .query(
              "INSERT OR IGNORE INTO native_projection_receipts(event_id,thread_id,generation) VALUES(?,?,?)",
            )
            .run(eventId, stream.id, stream.historyGeneration);
          return Result.ok(undefined);
        }
        // Older versions let late request output undo a workflow end while keeping its receipt.
        this.db
          .query("DELETE FROM native_projection_receipts WHERE event_id=? AND thread_id=?")
          .run(eventId, stream.id);
        const settledAt = this.now();
        return this.projectTurn(
          stream.id,
          stream.historyGeneration,
          eventId,
          stream.turnId,
          (slot) =>
            Result.ok({
              slot: { ...slot, state, settledAt },
              changes: [
                {
                  kind: "turn-state",
                  turnId: slot.turnId,
                  position: slot.position,
                  state,
                  settledAt,
                },
              ],
            }),
        ).map(() => undefined);
      }, this),
    );
  }

  beginAgentOutput(streamId: string, requestId: string) {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const conversation = yield* this.getOutputConversation(streamId);
        if (!("parentThreadId" in conversation))
          return Result.err(nativeFailure("invalid", "Expected an agent stream"));
        const next = {
          ...conversation,
          requestId,
          attemptId: randomUUID(),
          previousAttemptId: conversation.attemptId,
          outputRun: (conversation.outputRun ?? 0) + 1,
        };
        this.writeRecord(next.id, { kind: "agent-stream", value: next }, next.parentThreadId);
        return Result.ok({
          threadId: next.id,
          parentThreadId: next.parentThreadId,
          turnId: next.turnId,
          generation: next.historyGeneration,
          attemptId: next.attemptId,
          previousAttemptId: next.previousAttemptId,
          run: next.outputRun,
        });
      }, this),
    );
  }

  private getOutputConversation(id: string): NativeStoreResult<OutputConversation> {
    return Result.gen(function* () {
      const thread = yield* this.readRecord("thread", id);
      if (thread?.kind === "thread") return Result.ok(thread.value);
      const record = yield* this.readRecord("agent-stream", id);
      if (record?.kind !== "agent-stream")
        return Result.err(nativeFailure("not-found", "Display stream is unavailable"));
      const stream = record.value;
      if (stream.deleted)
        return Result.err(nativeFailure("stale", "Agent stream belongs to discarded history"));
      const canonical = yield* this.hasCanonicalRequest(
        stream.parentThreadId,
        stream.parentRequestId,
      );
      if (!canonical)
        return Result.err(nativeFailure("stale", "Agent stream belongs to discarded history"));
      return Result.ok(stream);
    }, this);
  }

  getDisplayThread(id: string): NativeStoreResult<NativeThreadRecord> {
    return nativeStoreTransaction(this.db, () =>
      this.getOutputConversation(id).andThen((conversation) =>
        "parentThreadId" in conversation
          ? this.getThreadRecord(conversation.parentThreadId)
          : Result.ok(conversation),
      ),
    );
  }

  private authorizeAgentStream(actorId: string, parentThreadId: string, streamId: string) {
    return Result.gen(function* () {
      yield* this.authorizeThread(actorId, parentThreadId);
      const stream = yield* this.getOutputConversation(streamId);
      if (!("parentThreadId" in stream) || stream.parentThreadId !== parentThreadId)
        return Result.err(nativeFailure("forbidden", "Agent stream belongs to another thread"));
      return Result.ok(stream);
    }, this);
  }

  syncAgentStream(
    actorId: string,
    parentThreadId: string,
    streamId: string,
    checkpoint?: ReplayCheckpoint,
  ) {
    return nativeStoreTransaction(this.db, () =>
      this.authorizeAgentStream(actorId, parentThreadId, streamId).andThen((stream) =>
        this.replay(stream, checkpoint).map(({ reply }) => reply),
      ),
    );
  }

  hydrateAgentStream(
    actorId: string,
    parentThreadId: string,
    streamId: string,
    input: Parameters<NativeStore["hydrate"]>[1],
  ) {
    return nativeStoreTransaction(this.db, () =>
      this.authorizeAgentStream(actorId, parentThreadId, streamId).andThen((stream) =>
        this.hydrateConversation(stream, input),
      ),
    );
  }

  pageAgentStream(
    actorId: string,
    parentThreadId: string,
    streamId: string,
    input: Parameters<NativeStore["turnPage"]>[1],
  ) {
    return nativeStoreTransaction(this.db, () =>
      this.authorizeAgentStream(actorId, parentThreadId, streamId).andThen((stream) =>
        this.pageConversation(stream, input),
      ),
    );
  }

  activityText(
    actorId: string,
    input: { threadId: string; turnId: string; partId: string },
  ): NativeStoreResult<ActivityText> {
    return nativeStoreTransaction(this.db, () =>
      this.authorizeThread(actorId, input.threadId).andThen((thread) =>
        this.conversationActivityText(thread.id, input),
      ),
    );
  }

  agentStreamActivityText(
    actorId: string,
    parentThreadId: string,
    streamId: string,
    input: { turnId: string; partId: string },
  ): NativeStoreResult<ActivityText> {
    return nativeStoreTransaction(this.db, () =>
      this.authorizeAgentStream(actorId, parentThreadId, streamId).andThen((stream) =>
        this.conversationActivityText(stream.id, input),
      ),
    );
  }

  private conversationActivityText(
    conversationId: string,
    input: { turnId: string; partId: string },
  ): NativeStoreResult<ActivityText> {
    return Result.gen(function* () {
      const owner = this.db
        .query<{ thread_id: string }, [string]>(
          "SELECT thread_id FROM native_records WHERE kind='turn' AND id=?",
        )
        .get(input.turnId);
      const record = yield* this.readRecord("turn", input.turnId);
      const part =
        record?.kind === "turn" && owner?.thread_id === conversationId
          ? record.value.messages
              .flatMap((message) => message.parts)
              .find(
                (candidate) => candidate.type === "data-activity" && candidate.id === input.partId,
              )
          : undefined;
      if (part?.type !== "data-activity")
        return Result.err(nativeFailure("not-found", "Activity is unavailable"));
      const { detail, output } = part.data;
      return Result.ok({
        ...(detail === undefined ? {} : { detail }),
        ...(output === undefined ? {} : { output }),
      });
    }, this);
  }

  authorizeThread(
    actorId: string,
    threadId: string,
    edit = false,
  ): NativeStoreResult<NativeThreadRecord> {
    return nativeStoreTransaction(this.db, () =>
      this.threadAccess(actorId, threadId, edit).map(({ thread }) => thread),
    );
  }

  private threadAccess(actorId: string, threadId: string, edit: boolean, actor?: NativeUser) {
    return Result.gen(function* () {
      const user = actor ?? (yield* this.getUser(actorId));
      const thread = yield* this.getThreadRecord(threadId);
      const grant = this.db
        .query<{ grant_mode: NativeThreadGrant }, [string, string]>(
          "SELECT grant_mode FROM native_grants WHERE thread_id=? AND user_id=?",
        )
        .get(threadId, actorId)?.grant_mode;
      const capabilities = nativeThreadCapabilities(user, thread, grant);
      if (!capabilities.read || (edit && !capabilities.edit))
        return Result.err(nativeFailure("forbidden", "Thread access is denied"));
      return Result.ok({ user, thread, capabilities });
    }, this);
  }

  private displayTurn(threadId: string, reuse: boolean): DisplayTurn {
    // Multiple watchers read the same turn after a write. Check both this connection's
    // changes and commits by other connections inside the same transaction as the read.
    const version = reuse
      ? this.db
          .query<{ version: string }, []>(
            `SELECT total_changes() || ':' || data_version || ':' || schema_version AS version
             FROM pragma_data_version, pragma_schema_version`,
          )
          .get()?.version
      : undefined;
    const previous = this.lastDisplayTurn;
    if (version !== undefined && previous?.threadId === threadId && previous.version === version)
      return previous.display;

    // Strip the transcript and its projection before extracting the turn for the sidebar.
    // A wake's run stays hidden until its turn has a message.
    const row = this.db
      .query<DisplayTurnRow, [string]>(
        `SELECT format_version,
           json_object('kind','turn','value',json_extract(
             json_replace(data_json,'$.projection',NULL,'$.value.messages',json('[]')),'$.value'
           )) AS data_json,
           json_array_length(data_json,'$.value.messages')-1 AS last_message_index,
           json_extract(data_json,'$.value.messages[0].metadata.createdAt') AS first_created_at,
           rowid=(SELECT rowid FROM native_records WHERE kind='turn' AND thread_id=${THREAD_ID_PARAM}
                  ORDER BY position DESC LIMIT 1) AS run_is_visible
         FROM native_records WHERE kind='turn' AND thread_id=${THREAD_ID_PARAM} AND ${TURN_VISIBLE}
           AND NOT ${TURN_IS_QUIET_SCHEDULE}
         ORDER BY position DESC LIMIT 1`,
      )
      .get(threadId);
    const display = { row };
    if (version !== undefined) this.lastDisplayTurn = { threadId, version, display };
    return display;
  }

  private displayStatus(
    user: NativeUser,
    thread: NativeThreadRecord,
    row: DisplayTurnRow | null,
  ): NativeStoreResult<Pick<NativeThread, "displayStatus" | "workingSince" | "waitingOn">> {
    if (!row) return Result.ok({ displayStatus: thread.activeRunId ? "working" : "idle" });
    const db = this.db;
    const awaitsAnswer = this.awaitsAnswer(user.id, thread);
    // A run that is still going stays "working" so push and browser notifications see one run end.
    const waitingOn = this.waitingOn(thread, awaitsAnswer);
    return Result.gen(function* () {
      const { value: record } = yield* decodeNativeRecord(row);
      if (record.kind !== "turn")
        return Result.err(nativeFailure("invalid", "Thread display projection is not a turn"));
      const turn = record.value;
      if ((thread.activeRunId && row.run_is_visible === 1) || turn.state === "running")
        return Result.ok({
          displayStatus: "working" as const,
          workingSince: turn.startedAt ?? row.first_created_at ?? undefined,
          ...(waitingOn ? { waitingOn } : {}),
        });
      if (awaitsAnswer) return Result.ok({ displayStatus: "input" as const });
      if (turn.state === "failed") return Result.ok({ displayStatus: "error" as const });
      if (turn.state !== "complete") return Result.ok({ displayStatus: "idle" as const });
      const read = db
        .query<{ position: number; message_index: number }, [string, string, number]>(
          "SELECT position,message_index FROM native_surface_read WHERE thread_id=? AND reader_id=? AND generation=?",
        )
        .get(thread.id, user.id, thread.historyGeneration);
      const checked =
        read !== null &&
        (read.position > turn.position ||
          (read.position === turn.position && read.message_index >= row.last_message_index));
      return Result.ok({ displayStatus: checked ? ("idle" as const) : ("completed" as const) });
    });
  }

  private waitingOn(thread: NativeThreadRecord, awaitsAnswer: boolean): NativeThread["waitingOn"] {
    if (!thread.activeRunId) return undefined;
    if (awaitsAnswer) return "input";
    return this.waitingRuns.get(thread.id) === thread.activeRunId ? "other" : undefined;
  }

  private awaitsAnswer(userId: string, thread: NativeThreadRecord): boolean {
    return !!this.db
      .query<{ found: number }, [string, string, number]>(
        "SELECT 1 AS found FROM native_pending_questions WHERE thread_id=? AND respondent_id=? AND generation=? LIMIT 1",
      )
      .get(thread.id, userId, thread.historyGeneration);
  }

  private capabilities(user: NativeUser, thread: NativeThreadRecord): NativeThread["capabilities"] {
    const grant = this.db
      .query<{ grant_mode: NativeThreadGrant }, [string, string]>(
        "SELECT grant_mode FROM native_grants WHERE thread_id=? AND user_id=?",
      )
      .get(thread.id, user.id)?.grant_mode;
    return nativeThreadCapabilities(user, thread, grant);
  }

  private summary(
    user: NativeUser,
    thread: NativeThreadRecord,
    capabilities?: NativeThread["capabilities"],
    reuseTurn = false,
  ): NativeStoreResult<NativeThread> {
    return Result.gen(function* () {
      const starter = thread.starterId === user.id ? user : yield* this.getUser(thread.starterId);
      const display = this.displayTurn(thread.id, reuseTurn);
      const status = yield* this.displayStatus(user, thread, display.row);
      if (thread.kind === "dm") display.preview ??= this.latestTextPreview(thread.id);
      return Result.ok({
        id: thread.id,
        kind: thread.kind,
        title: thread.title,
        starterId: thread.starterId,
        starterDisplayName: starter.displayName,
        starterAvatarUrl: nativeUserDisplay(starter).avatarUrl,
        ...status,
        ...(this.activeWorkflows.has(thread.id) ? { hasActiveWorkflow: true as const } : {}),
        ...(this.activeSchedules.has(thread.id) ? { hasActiveSchedule: true as const } : {}),
        archived: thread.archived,
        updatedAt: thread.updatedAt,
        revision: thread.revision,
        modelId: thread.modelId,
        reasoning: thread.reasoning,
        activeRunId: thread.activeRunId,
        capabilities: capabilities ?? this.capabilities(user, thread),
        preview: display.preview && { ...display.preview },
      });
    }, this);
  }

  private latestTextPreview(threadId: string): NativeThread["preview"] {
    // The first part often fills the preview. Joining a growing answer on every update
    // would repeatedly materialize the whole message, including text that cannot fit.
    const first = this.db
      .query<{ role: string; text: string | null; parts: number }, [string]>(
        `SELECT json_extract(data_json,'$.value.messages[#-1].role') AS role,
           CASE WHEN json_extract(data_json,'$.value.messages[#-1].parts[0].type')='text'
             THEN json_extract(data_json,'$.value.messages[#-1].parts[0].text') END AS text,
           json_array_length(data_json,'$.value.messages[#-1].parts') AS parts
         FROM native_records WHERE kind='turn' AND thread_id=${THREAD_ID_PARAM}
         ORDER BY position DESC LIMIT 1`,
      )
      .get(threadId);
    if (typeof first?.text === "string" && (first.role === "user" || first.role === "assistant")) {
      const text = dmPreviewText(first.text, first.parts === 1);
      if (text) return { role: first.role, text };
    }

    // DMs never end, so read only the newest turns instead of the whole transcript.
    const row = this.db
      .query<{ role: "user" | "assistant"; text: string }, [string]>(
        `SELECT json_extract(m.value,'$.role') AS role,(SELECT group_concat(json_extract(p.value,'$.text'),' ' ORDER BY p.key) FROM json_each(m.value,'$.parts') p WHERE json_extract(p.value,'$.type')='text') AS text FROM (SELECT position,data_json FROM native_records WHERE kind='turn' AND thread_id=${THREAD_ID_PARAM} ORDER BY position DESC LIMIT 4) r,json_each(r.data_json,'$.value.messages') m WHERE json_extract(m.value,'$.role') IN ('user','assistant') AND EXISTS(SELECT 1 FROM json_each(m.value,'$.parts') p WHERE json_extract(p.value,'$.type')='text' AND trim(json_extract(p.value,'$.text'),${SQL_WHITESPACE})<>'') ORDER BY r.position DESC,m.key DESC LIMIT 1`,
      )
      .get(threadId);
    if (!row) return undefined;
    const text = dmPreviewText(row.text);
    return text ? { role: row.role, text } : undefined;
  }

  private threadSummary(actorId: string, threadId: string, reuseTurn: boolean) {
    return this.threadAccess(actorId, threadId, false).andThen(({ user, thread, capabilities }) =>
      this.summary(user, thread, capabilities, reuseTurn).map((summary) => ({ thread, summary })),
    );
  }

  getThread(actorId: string, threadId: string): NativeStoreResult<NativeThread> {
    // A caller's transaction can roll back after the read without changing total_changes().
    const standalone = !this.db.inTransaction;
    return nativeStoreTransaction(this.db, () =>
      this.threadSummary(actorId, threadId, standalone).map(({ summary }) => summary),
    );
  }

  notificationOrigin(actorId: string, threadId: string) {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.authorizeThread(actorId, threadId);
        const row = this.db
          .query<{ turn_id: string; input_id: string | null }, [string]>(
            `SELECT id AS turn_id,json_extract(data_json,'$.value.messages[0].metadata.inputId') AS input_id FROM native_records WHERE kind='turn' AND thread_id=? AND ${TURN_VISIBLE} ORDER BY position DESC LIMIT 1`,
          )
          .get(threadId);
        if (!row?.input_id) return Result.ok(undefined);
        const input = yield* this.getInput(row.input_id);
        if (
          input.threadId !== threadId ||
          input.turnId !== row.turn_id ||
          input.historyGeneration !== thread.historyGeneration
        )
          return Result.ok(undefined);
        return Result.ok({
          turnId: row.turn_id,
          generation: thread.historyGeneration,
          userId: input.initiatingUserId,
          deviceId: input.deviceId,
        });
      }, this),
    );
  }

  notificationContent(actorId: string, threadId: string) {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.getThread(actorId, threadId);
        const latest = this.db
          .query<{ quiet: number }, [string]>(
            `SELECT ${TURN_IS_QUIET_SCHEDULE} AS quiet FROM native_records WHERE kind='turn' AND thread_id=? ORDER BY position DESC LIMIT 1`,
          )
          .get(threadId);
        // The status falls back to an older unread reply, which was already announced.
        if (latest?.quiet)
          return Result.err(nativeFailure("not-found", "The latest run wrote no reply"));
        const row = this.db
          .query<{ text: string | null }, [string]>(
            `SELECT (SELECT group_concat(json_extract(p.value,'$.text'),' ' ORDER BY p.key) FROM json_each(m.value,'$.parts') p WHERE json_extract(p.value,'$.type')='text') AS text FROM (SELECT data_json FROM native_records WHERE kind='turn' AND thread_id=? ORDER BY position DESC LIMIT 1) r,json_each(r.data_json,'$.value.messages') m WHERE json_extract(m.value,'$.role')='assistant' AND COALESCE(json_extract(m.value,'$.metadata.phase'),'final')='final' ORDER BY m.key DESC LIMIT 1`,
          )
          .get(threadId);
        const preview = (row?.text ?? "")
          .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
          .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
          .replace(/[`*_#~]/g, "")
          .replace(/\s+/g, " ")
          .trim();
        const body = notificationBody(thread, preview);
        return Result.ok({
          threadId,
          title: `Lilac · ${thread.title || "Untitled thread"}`,
          body: body.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ""),
          tag: `lilac:${threadId}:${thread.revision}`,
        });
      }, this),
    );
  }

  listThreads(
    actorId: string,
    options: {
      limit?: number;
      cursor?: string;
      archived?: boolean;
      excludeSettled?: boolean;
      query?: string;
      /** Agent discovery: archived threads and the actor's own DM as well as the sidebar's. */
      includeArchivedAndOwnDm?: boolean;
    } = {},
  ): NativeStoreResult<NativeThread[]> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const user = yield* this.getUser(actorId);
        if (options.excludeSettled) yield* this.reconcileSidebarPreferences(user);
        const limit = Math.min(100, Math.max(1, options.limit ?? 50));
        const cursorSeparator = options.cursor?.indexOf("_") ?? -1;
        const cursorTime =
          cursorSeparator > 0
            ? Number(options.cursor?.slice(0, cursorSeparator))
            : Number.MAX_SAFE_INTEGER;
        const cursorId =
          cursorSeparator > 0 ? (options.cursor?.slice(cursorSeparator + 1) ?? "") : "";
        if (!Number.isSafeInteger(cursorTime) || cursorTime < 0)
          return Result.err(nativeFailure("invalid", "Thread cursor is invalid"));
        const records = yield* this.readRows(
          `SELECT r.* FROM native_records r WHERE r.kind='thread' AND (r.updated_at < ? OR (r.updated_at = ? AND r.id > ?)) AND ( ? = 'owner' OR json_extract(r.data_json,'$.value.starterId') = ? OR EXISTS(SELECT 1 FROM native_grants g WHERE g.thread_id=r.id AND g.user_id=?)) AND json_extract(r.data_json,'$.value.deleted')=0 AND json_extract(r.data_json,'$.value.ephemeral') IS NULL AND (json_extract(r.data_json,'$.value.kind') IS NULL OR (?=1 AND json_extract(r.data_json,'$.value.kind')='dm' AND json_extract(r.data_json,'$.value.starterId')=?)) AND (?=1 OR json_extract(r.data_json,'$.value.archived')=?) AND json_extract(r.data_json,'$.value.title') LIKE ? ESCAPE '\\' AND (?=0 OR NOT EXISTS(SELECT 1 FROM native_thread_preferences p WHERE p.user_id=? AND p.thread_id=r.id AND p.section='settled')) ORDER BY r.updated_at DESC,r.id LIMIT ?`,
          [
            cursorTime,
            cursorTime,
            cursorId,
            user.role,
            actorId,
            actorId,
            options.includeArchivedAndOwnDm ? 1 : 0,
            actorId,
            options.includeArchivedAndOwnDm ? 1 : 0,
            options.archived ? 1 : 0,
            `%${(options.query ?? "").replace(/[\\%_]/g, "\\$&")}%`,
            options.excludeSettled ? 1 : 0,
            actorId,
            limit,
          ],
        );
        const threads = yield* Result.all(
          records.flatMap((record) =>
            record.kind === "thread" ? [this.summary(user, record.value)] : [],
          ),
        );
        return Result.ok(threads.filter((thread) => thread.capabilities.read));
      }, this),
    );
  }

  /** Every conversation of this user, also the settled and archived ones that lists leave out. */
  listReadableThreadIds(actorId: string): NativeStoreResult<string[]> {
    return nativeStoreTransaction(this.db, () =>
      this.getUser(actorId).map((user) =>
        this.db
          .query<{ id: string }, [string, string, string]>(
            `SELECT r.id FROM native_records r WHERE r.kind='thread' AND json_extract(r.data_json,'$.value.deleted')=0 AND json_extract(r.data_json,'$.value.ephemeral') IS NULL
            AND (json_extract(r.data_json,'$.value.starterId')=? OR (json_extract(r.data_json,'$.value.kind') IS NULL AND (?='owner' OR EXISTS(SELECT 1 FROM native_grants g WHERE g.thread_id=r.id AND g.user_id=?))))`,
          )
          .all(actorId, user.role, actorId)
          .map(({ id }) => id),
      ),
    );
  }

  getModelFavorites(actorId: string): NativeStoreResult<string[]> {
    return nativeStoreTransaction(this.db, () =>
      this.getUser(actorId).map(() =>
        this.db
          .query<{ modelId: string }, [string]>(
            "SELECT model_id AS modelId FROM native_model_favorites WHERE user_id=? ORDER BY rowid",
          )
          .all(actorId)
          .map((row) => row.modelId),
      ),
    );
  }

  setModelFavorite(
    actorId: string,
    modelId: string,
    favorite: boolean,
  ): NativeStoreResult<string[]> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const current = yield* this.getModelFavorites(actorId);
        if (favorite && !current.includes(modelId) && current.length >= 100)
          return Result.err(nativeFailure("invalid", "Favorite limit reached"));
        if (favorite)
          this.db
            .query("INSERT OR IGNORE INTO native_model_favorites(user_id,model_id) VALUES(?,?)")
            .run(actorId, modelId);
        if (!favorite)
          this.db
            .query("DELETE FROM native_model_favorites WHERE user_id=? AND model_id=?")
            .run(actorId, modelId);
        return this.getModelFavorites(actorId);
      }, this),
    );
  }

  getSidebarPreferences(actorId: string): NativeStoreResult<SidebarPreferences> {
    return nativeStoreTransaction(this.db, () =>
      this.getUser(actorId).map(() => ({
        autoSettleDays:
          this.db
            .query<{ days: SidebarPreferences["autoSettleDays"] }, [string]>(
              "SELECT auto_settle_days AS days FROM native_user_preferences WHERE user_id=?",
            )
            .get(actorId)?.days ?? 3,
      })),
    );
  }

  configureSidebar(
    actorId: string,
    preferences: SidebarPreferences,
  ): NativeStoreResult<SidebarPreferences> {
    return nativeStoreTransaction(this.db, () =>
      this.getUser(actorId).map(() => {
        this.db
          .query(
            "INSERT INTO native_user_preferences(user_id,auto_settle_days) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET auto_settle_days=excluded.auto_settle_days",
          )
          .run(actorId, preferences.autoSettleDays);
        return preferences;
      }),
    );
  }

  isSidebarThreadSettled(actorId: string, threadId: string): NativeStoreResult<boolean> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const user = yield* this.getUser(actorId);
        yield* this.reconcileSidebarPreferences(user, threadId);
        const row = this.db
          .query<{ section: string }, [string, string]>(
            "SELECT section FROM native_thread_preferences WHERE user_id=? AND thread_id=?",
          )
          .get(actorId, threadId);
        return Result.ok(row?.section === "settled");
      }, this),
    );
  }

  private reconcileSidebarPreferences(
    user: NativeUser,
    threadId?: string,
  ): NativeStoreResult<void> {
    return this.getSidebarPreferences(user.id).map((preferences) =>
      this.reconcileSidebar(user, preferences.autoSettleDays, threadId),
    );
  }

  private reconcileSidebar(user: NativeUser, days: number, threadId?: string): void {
    const now = this.now();
    const recordFilter = threadId ? " AND r.id=?" : "";
    const preferenceFilter = threadId ? " AND thread_id=?" : "";
    const threadParams = threadId ? [threadId] : [];
    this.db
      .query(`INSERT OR IGNORE INTO native_thread_preferences(user_id,thread_id,section,position,last_activity,touched_at)
      SELECT ?,r.id,'active',MIN(COALESCE((SELECT MIN(p.position) FROM native_thread_preferences p WHERE p.user_id=? AND p.section='active'),0),-json_extract(r.data_json,'$.value.createdAt'))-1,${sidebarActivity},0
      FROM native_records r WHERE r.kind='thread' AND json_extract(r.data_json,'$.value.deleted')=0 AND json_extract(r.data_json,'$.value.ephemeral') IS NULL AND json_extract(r.data_json,'$.value.kind') IS NULL
      AND (?='owner' OR json_extract(r.data_json,'$.value.starterId')=? OR EXISTS(SELECT 1 FROM native_grants g WHERE g.thread_id=r.id AND g.user_id=?))
      AND NOT EXISTS(SELECT 1 FROM native_thread_preferences p WHERE p.user_id=? AND p.thread_id=r.id)${recordFilter}`)
      .run(user.id, user.id, user.role, user.id, user.id, user.id, ...threadParams);
    const activity = `(SELECT ${sidebarActivity} FROM native_records r WHERE r.kind='thread' AND r.id=native_thread_preferences.thread_id)`;
    this.db
      .query(
        `UPDATE native_thread_preferences SET section='active',position=COALESCE((SELECT MIN(position)-1 FROM native_thread_preferences WHERE user_id=? AND section='active'),0),touched_at=${activity} WHERE user_id=? AND section='settled' AND last_activity < ${activity}${preferenceFilter}`,
      )
      .run(user.id, user.id, ...threadParams);
    this.db
      .query(
        `UPDATE native_thread_preferences SET last_activity=${activity} WHERE user_id=? AND last_activity < ${activity}${preferenceFilter}`,
      )
      .run(user.id, ...threadParams);
    this.db
      .query(
        `UPDATE native_thread_preferences SET section='settled',position=-last_activity WHERE user_id=? AND section='active' AND MAX(last_activity,touched_at)<=? AND NOT EXISTS(SELECT 1 FROM native_records r WHERE r.kind='thread' AND r.id=native_thread_preferences.thread_id AND json_extract(r.data_json,'$.value.activeRunId') IS NOT NULL)${preferenceFilter}`,
      )
      .run(user.id, now - days * 86_400_000, ...threadParams);
  }

  listSidebar(
    actorId: string,
    input: NativeRpcInputs["sidebar"]["list"],
  ): NativeStoreResult<NativeRpcOutputs["sidebar"]["list"]> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const user = yield* this.getUser(actorId);
        const preferences = yield* this.getSidebarPreferences(actorId);
        this.reconcileSidebar(user, preferences.autoSettleDays);
        const separator = input.cursor?.indexOf("_") ?? -1;
        const position = input.cursor
          ? Number(input.cursor.slice(0, separator))
          : Number.MIN_SAFE_INTEGER;
        const cursorId = input.cursor?.slice(separator + 1) ?? "";
        if (input.cursor && (separator < 1 || !Number.isSafeInteger(position) || !cursorId))
          return Result.err(nativeFailure("invalid", "Sidebar cursor is invalid"));
        // Start with this viewer's section. Otherwise SQLite can scan every thread even
        // for an empty pinned section or a count of settled threads.
        const predicate = `FROM native_thread_preferences p CROSS JOIN native_records r ON r.kind='thread' AND r.id=p.thread_id
        WHERE p.user_id=? AND p.section=? AND json_extract(r.data_json,'$.value.deleted')=0 AND json_extract(r.data_json,'$.value.ephemeral') IS NULL AND json_extract(r.data_json,'$.value.kind') IS NULL AND json_extract(r.data_json,'$.value.archived')=0
        AND (?='owner' OR json_extract(r.data_json,'$.value.starterId')=? OR EXISTS(SELECT 1 FROM native_grants g WHERE g.thread_id=r.id AND g.user_id=?))`;
        const params = [actorId, input.section, user.role, actorId, actorId];
        const total =
          this.db
            .query<{ total: number }, string[]>(`SELECT COUNT(*) AS total ${predicate}`)
            .get(...params)?.total ?? 0;
        if (input.limit === 0) return Result.ok({ items: [], total });
        const rows = this.db
          .query<{ thread_id: string; position: number }, (string | number)[]>(
            `SELECT p.thread_id,p.position ${predicate} AND (p.position>? OR (p.position=? AND p.thread_id>?)) ORDER BY p.position,p.thread_id LIMIT ?`,
          )
          .all(...params, position, position, cursorId, (input.limit ?? 30) + 1);
        const page = rows.slice(0, input.limit ?? 30);
        const items = yield* Result.all(
          page.map((row) =>
            this.threadAccess(actorId, row.thread_id, false, user).andThen(
              ({ thread, capabilities }) => this.summary(user, thread, capabilities),
            ),
          ),
        );
        const last = page.at(-1);
        return Result.ok({
          items,
          total,
          nextCursor:
            rows.length > page.length && last ? `${last.position}_${last.thread_id}` : undefined,
        });
      }, this),
    );
  }

  moveSidebarThread(
    actorId: string,
    input: NativeRpcInputs["sidebar"]["move"],
  ): NativeStoreResult<{ ok: true }> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const user = yield* this.getUser(actorId);
        const thread = yield* this.authorizeThread(actorId, input.threadId);
        if (thread.kind === "dm")
          return Result.err(nativeFailure("forbidden", "The DM has a fixed sidebar position"));
        if (thread.archived)
          return Result.err(nativeFailure("invalid", "Archived conversations cannot be moved"));
        if (input.beforeId === input.threadId || input.afterId === input.threadId)
          return Result.ok({ ok: true as const });
        const preferences = yield* this.getSidebarPreferences(actorId);
        this.reconcileSidebar(user, preferences.autoSettleDays);
        this.db
          .query(`WITH ranks AS MATERIALIZED (
          SELECT thread_id,ROW_NUMBER() OVER(ORDER BY position,thread_id) AS rank
          FROM native_thread_preferences WHERE user_id=? AND section=?
        ) UPDATE native_thread_preferences SET position=(SELECT rank FROM ranks WHERE ranks.thread_id=native_thread_preferences.thread_id)
          WHERE user_id=? AND section=?`)
          .run(actorId, input.section, actorId, input.section);
        let position: number;
        const neighborId = input.beforeId ?? input.afterId;
        if (neighborId) {
          yield* this.authorizeThread(actorId, neighborId);
          const before = this.db
            .query<{ position: number }, [string, string, string]>(
              "SELECT position FROM native_thread_preferences WHERE user_id=? AND thread_id=? AND section=?",
            )
            .get(actorId, neighborId, input.section);
          if (!before)
            return Result.err(nativeFailure("conflict", "Drop target has moved. Try again."));
          position = before.position + (input.afterId ? 1 : 0);
          this.db
            .query(
              "UPDATE native_thread_preferences SET position=position+1 WHERE user_id=? AND section=? AND position>=?",
            )
            .run(actorId, input.section, position);
        } else if (input.atStart) {
          position =
            (this.db
              .query<{ position: number | null }, [string, string]>(
                "SELECT MIN(position) AS position FROM native_thread_preferences WHERE user_id=? AND section=?",
              )
              .get(actorId, input.section)?.position ?? -this.now()) - 1;
        } else {
          position =
            (this.db
              .query<{ position: number | null }, [string, string]>(
                "SELECT MAX(position) AS position FROM native_thread_preferences WHERE user_id=? AND section=?",
              )
              .get(actorId, input.section)?.position ?? -this.now()) + 1;
        }
        this.db
          .query(
            "UPDATE native_thread_preferences SET section=?,position=?,touched_at=CASE WHEN section=? THEN touched_at ELSE ? END WHERE user_id=? AND thread_id=?",
          )
          .run(input.section, position, input.section, this.now(), actorId, input.threadId);
        return Result.ok({ ok: true as const });
      }, this),
    );
  }

  hasCommand(actorId: string, commandId: string): NativeStoreResult<boolean> {
    // The command row commits with the mutation. Its replay payload can be unreadable afterward.
    return nativeStoreTransaction(this.db, () =>
      Result.ok(
        this.db
          .query("SELECT 1 FROM native_records WHERE kind='command' AND id=?")
          .get(commandKey(actorId, commandId)) !== null,
      ),
    );
  }

  private command(
    actorId: string,
    commandId: string,
    payload: object,
    run: () => NativeStoreResult<NativeMutationResult>,
  ): NativeStoreResult<NativeMutationResult> {
    return Result.gen(function* () {
      const key = commandKey(actorId, commandId);
      const hash = fingerprint(payload);
      const existing = yield* this.readRecord("command", key);
      if (existing?.kind === "command") {
        if (existing.value.fingerprint !== hash)
          return Result.err(
            nativeFailure("conflict", "Command ID was already used with different content"),
          );
        return Result.ok(existing.value.result);
      }
      const result = yield* run();
      this.writeRecord(
        key,
        { kind: "command", value: { id: commandId, actorId, fingerprint: hash, result } },
        result.threadId,
      );
      return Result.ok(result);
    }, this);
  }

  private bump<T extends OutputConversation>(
    thread: T,
    kind: string,
    recordId: string,
    changes: LiveUpdate["changes"] = [],
  ): T {
    const next = { ...thread, revision: thread.revision + 1, updatedAt: this.now() };
    const wired = changes.map(wireChange);
    if ("parentThreadId" in next)
      this.writeRecord(next.id, { kind: "agent-stream", value: next }, next.parentThreadId);
    else this.writeRecord(next.id, { kind: "thread", value: next }, next.id);
    const boundedChanges =
      wired.length <= 128 && wired.every(isBoundedReplayChange) && jsonBytes(wired) < WINDOW_BYTES
        ? wired
        : [];
    const replay: NativeRecord = {
      kind: "replay",
      value: { checkpoint: this.checkpoint(next), changes: boundedChanges },
    };
    const data = JSON.stringify(replay);
    this.db
      .query(
        "INSERT INTO native_changes(thread_id,revision,generation,created_at,byte_size,kind,record_id,data_json) VALUES(?,?,?,?,?,?,?,?)",
      )
      .run(
        next.id,
        next.revision,
        next.historyGeneration,
        next.updatedAt,
        Buffer.byteLength(data),
        boundedChanges === wired ? kind : "reset",
        recordId,
        data,
      );
    this.notify(thread.id);
    return next;
  }

  ensureDirectThread(actorId: string): NativeStoreResult<NativeThread> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const user = yield* this.getUser(actorId);
        if (user.role === "service")
          return Result.err(nativeFailure("forbidden", "Service identity cannot start a DM"));
        const existing = yield* this.readRows(
          "SELECT * FROM native_records WHERE kind='thread' AND json_extract(data_json,'$.value.kind')='dm' AND json_extract(data_json,'$.value.starterId')=?",
          [actorId],
        );
        const agent = yield* this.readRecord("user", NATIVE_SERVICE_USER_ID);
        const title = `${agent?.kind === "user" ? agent.value.displayName : "Lilac"} DM`;
        const record = existing[0];
        if (record?.kind === "thread") {
          // Follows the agent's name without counting as activity in the conversation.
          if (record.value.title !== title)
            this.db
              .query(
                "UPDATE native_records SET data_json=json_set(data_json,'$.value.title',?) WHERE kind='thread' AND id=?",
              )
              .run(title, record.value.id);
          return this.getThread(actorId, record.value.id);
        }
        const id = randomUUID();
        this.bump(
          {
            id,
            kind: "dm",
            title,
            starterId: actorId,
            archived: false,
            deleted: false,
            createdAt: this.now(),
            updatedAt: this.now(),
            revision: 0,
            historyGeneration: 0,
            nextPosition: 0,
            mutationPending: false,
          },
          "thread",
          id,
        );
        return this.getThread(actorId, id);
      }, this),
    );
  }

  createThread(
    actorId: string,
    input: {
      commandId: string;
      title?: string;
      autoTitle?: boolean;
      modelId?: string;
      reasoning?: ModelReasoning;
      ephemeralSessionId?: string;
    },
  ): NativeStoreResult<NativeThread> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const user = yield* this.getUser(actorId);
        if (user.role === "service")
          return Result.err(
            nativeFailure("forbidden", "Service identity cannot start a user thread"),
          );
        const result = yield* this.command(
          actorId,
          input.commandId,
          { operation: "create", ...input },
          () => {
            const id = randomUUID();
            const thread: NativeThreadRecord = {
              id,
              starterId: actorId,
              ephemeral: input.ephemeralSessionId
                ? { sessionId: input.ephemeralSessionId, lastSeenAt: this.now() }
                : undefined,
              title: input.title ?? "New thread",
              titleGeneration:
                (input.autoTitle ?? input.title === undefined) ? { phase: "initial" } : undefined,
              archived: false,
              deleted: false,
              createdAt: this.now(),
              updatedAt: this.now(),
              revision: 0,
              historyGeneration: 0,
              nextPosition: 0,
              modelId: input.modelId,
              reasoning: input.reasoning,
              mutationPending: false,
            };
            this.bump(thread, "thread", id);
            return Result.ok({ threadId: id });
          },
        );
        return this.getThread(actorId, result.threadId);
      }, this),
    );
  }

  listEphemeralThreads(): NativeStoreResult<NativeThreadRecord[]> {
    return nativeStoreTransaction(this.db, () =>
      this.readableRows(
        "SELECT * FROM native_records WHERE kind='thread' AND json_extract(data_json,'$.value.ephemeral') IS NOT NULL AND (json_extract(data_json,'$.value.deleted')=0 OR json_extract(data_json,'$.value.mutationPending')=1)",
        [],
      ).map((records) =>
        records.flatMap((record) => (record.kind === "thread" ? [record.value] : [])),
      ),
    );
  }

  getEphemeralThread(sessionId: string): NativeStoreResult<NativeThreadRecord | undefined> {
    return nativeStoreTransaction(this.db, () =>
      this.readRows(
        "SELECT * FROM native_records WHERE kind='thread' AND json_extract(data_json,'$.value.ephemeral.sessionId')=? LIMIT 1",
        [sessionId],
      ).map(
        (records) =>
          records.flatMap((record) => (record.kind === "thread" ? [record.value] : []))[0],
      ),
    );
  }

  touchEphemeralThread(threadId: string): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.getThreadRecord(threadId);
        if (!thread.ephemeral || thread.deleted || thread.mutationPending)
          return Result.err(nativeFailure("not-found", "Temporary conversation has ended"));
        this.writeRecord(
          thread.id,
          {
            kind: "thread",
            value: { ...thread, ephemeral: { ...thread.ephemeral, lastSeenAt: this.now() } },
          },
          thread.id,
        );
        return Result.ok();
      }, this),
    );
  }

  updateThread(
    actorId: string,
    input: {
      threadId: string;
      commandId: string;
      title?: string;
      archived?: boolean;
      modelId?: string;
      reasoning?: ModelReasoning;
      revision?: number;
    },
  ): NativeStoreResult<NativeThread> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.authorizeThread(actorId, input.threadId, true);
        if (thread.kind === "dm" && (input.title !== undefined || input.archived !== undefined))
          return Result.err(nativeFailure("forbidden", "The DM cannot be renamed or archived"));
        yield* this.command(actorId, input.commandId, { operation: "update", ...input }, () => {
          if (input.revision !== undefined && input.revision !== thread.revision)
            return Result.err(nativeFailure("stale", "Thread changed before this update"));
          this.bump(
            {
              ...thread,
              title: input.title ?? thread.title,
              titleGeneration: input.title === undefined ? thread.titleGeneration : undefined,
              archived: input.archived ?? thread.archived,
              modelId: input.modelId ?? thread.modelId,
              reasoning:
                input.reasoning ??
                (input.modelId && input.modelId !== thread.modelId ? undefined : thread.reasoning),
            },
            "thread",
            thread.id,
          );
          return Result.ok({ threadId: thread.id });
        });
        return this.getThread(actorId, thread.id);
      }, this),
    );
  }

  getTitleGeneration(threadId: string): NativeStoreResult<{
    inputId: string;
    phase: "initial" | "refine";
    user: string;
    assistant?: string;
  } | null> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const agentStream = yield* this.readRecord("agent-stream", threadId);
        if (agentStream?.kind === "agent-stream") {
          const stream = agentStream.value;
          return Result.ok(
            stream.titlePrompt && !stream.deleted
              ? { inputId: stream.requestId, phase: "initial" as const, user: stream.titlePrompt }
              : null,
          );
        }
        const thread = yield* this.getThreadRecord(threadId);
        const state = thread.titleGeneration;
        if (
          !state?.inputId ||
          thread.deleted ||
          thread.mutationPending ||
          thread.historyGeneration !== 0
        )
          return Result.ok(null);
        const input = yield* this.getInput(state.inputId);
        if (input.state === "canceled" || input.state === "failed") return Result.ok(null);
        const uploads = yield* Result.all(input.attachmentIds.map((id) => this.getUpload(id)));
        const user = [input.text, ...uploads.map((upload) => `Attachment: ${upload.filename}`)]
          .join("\n")
          .slice(0, 8000);
        if (state.phase === "initial")
          return Result.ok({ inputId: input.id, phase: state.phase, user });
        const turn = input.turnId ? yield* this.readRecord("turn", input.turnId) : null;
        if (turn?.kind !== "turn" || turn.value.state !== "complete") return Result.ok(null);
        const assistant = finalAssistantText(turn.value.messages).slice(0, 4000);
        if (!assistant) return Result.ok(null);
        return Result.ok({ inputId: input.id, phase: state.phase, user, assistant });
      }, this),
    );
  }

  getTitleTranscript(threadId: string): NativeStoreResult<{
    title: string;
    messages: { role: "user" | "assistant"; text: string }[];
  }> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.getThreadRecord(threadId);
        // Long threads only need their opening and where they ended up.
        const first = yield* this.readRows(
          "SELECT * FROM native_records WHERE kind='turn' AND thread_id=? ORDER BY position LIMIT 1",
          [threadId],
        );
        const recent = yield* this.readRows(
          "SELECT * FROM native_records WHERE kind='turn' AND thread_id=? ORDER BY position DESC LIMIT 20",
          [threadId],
        );
        const turns = new Map<string, ReadyTurnSlot>();
        for (const record of [...first, ...recent.toReversed()])
          if (record.kind === "turn") turns.set(record.value.turnId, record.value);
        const messages = [...turns.values()].flatMap(titleContextMessages);
        return Result.ok({ title: thread.title, messages });
      }, this),
    );
  }

  applyRegeneratedTitle(
    threadId: string,
    expectedTitle: string,
    title: string,
  ): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.getThreadRecord(threadId);
        if (thread.deleted || thread.title !== expectedTitle)
          return Result.err(nativeFailure("stale", "Thread title changed during regeneration"));
        this.bump({ ...thread, title, titleGeneration: undefined }, "thread", thread.id);
        return Result.ok(undefined);
      }, this),
    );
  }

  private settleAgentTitle(
    stream: NativeAgentStreamRecord,
    requestId: string,
    title?: string,
  ): NativeStoreResult<void> {
    if (stream.deleted || !stream.titlePrompt || stream.requestId !== requestId)
      return Result.ok(undefined);
    this.writeRecord(
      stream.id,
      {
        kind: "agent-stream",
        value: { ...stream, taskTitle: title ?? stream.taskTitle, titlePrompt: undefined },
      },
      stream.parentThreadId,
    );
    this.notifyDisplayChanged(stream.parentThreadId);
    return Result.ok(undefined);
  }

  settleTitleGeneration(
    threadId: string,
    expected: { inputId: string; phase: "initial" | "refine" },
    generated?: { title: string; needsRefinement: boolean },
  ): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const agent = yield* this.readRecord("agent-stream", threadId);
        if (agent?.kind === "agent-stream")
          return this.settleAgentTitle(agent.value, expected.inputId, generated?.title);
        const thread = yield* this.getThreadRecord(threadId);
        const state = thread.titleGeneration;
        if (
          thread.deleted ||
          thread.mutationPending ||
          thread.historyGeneration !== 0 ||
          state?.inputId !== expected.inputId ||
          state.phase !== expected.phase
        )
          return Result.ok(undefined);
        this.bump(
          {
            ...thread,
            title: generated?.title ?? thread.title,
            titleGeneration:
              generated?.needsRefinement && state.phase === "initial"
                ? { phase: "refine", inputId: state.inputId }
                : undefined,
          },
          "thread",
          thread.id,
        );
        return Result.ok(undefined);
      }, this),
    );
  }

  shareThread(
    actorId: string,
    input: { threadId: string; userId: string; grant: NativeThreadGrant | null },
  ): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.requireOwner(actorId);
        const thread = yield* this.authorizeThread(actorId, input.threadId);
        if (thread.kind === "dm")
          return Result.err(nativeFailure("forbidden", "The DM cannot be shared"));
        yield* this.getUser(input.userId);
        if (input.grant === null)
          this.db
            .query("DELETE FROM native_grants WHERE thread_id=? AND user_id=?")
            .run(input.threadId, input.userId);
        if (input.grant !== null)
          this.db
            .query(
              "INSERT INTO native_grants(thread_id,user_id,grant_mode) VALUES(?,?,?) ON CONFLICT(thread_id,user_id) DO UPDATE SET grant_mode=excluded.grant_mode",
            )
            .run(input.threadId, input.userId, input.grant);
        this.bump(thread, "access", input.userId);
        return Result.ok(undefined);
      }, this),
    );
  }

  getCheckpoint(actorId: string, threadId: string): NativeStoreResult<ReplayCheckpoint> {
    return this.authorizeThread(actorId, threadId).map((thread) => this.checkpoint(thread));
  }

  private checkpoint(thread: ReplayConversation): ReplayCheckpoint {
    return {
      protocolVersion: 1,
      historyGeneration: thread.historyGeneration,
      projectionRevision: thread.revision,
      cursor: `n_${thread.id}_${thread.historyGeneration}_${thread.revision}`,
    };
  }

  private window(
    thread: ReplayConversation,
    before = Number.MAX_SAFE_INTEGER,
    after = 0,
  ): NativeStoreResult<TurnSlot[]> {
    return Result.gen(function* () {
      const records = yield* this.readRows(
        "SELECT * FROM native_records WHERE kind='turn' AND thread_id=? AND position>=? AND position<? ORDER BY position DESC LIMIT ?",
        [thread.id, after, before, WINDOW_TURNS],
      );
      const turns = this.windowTurns(records).toReversed();
      const first = turns[0];
      if (!first) return Result.ok([]);
      return Result.ok([...this.deferredRange(thread, after, first.position), ...turns]);
    }, this);
  }

  /**
   * Loads the turns from `target` on, so a jump or a downward read starts at its target. One turn of
   * lead-in keeps a loaded turn under the sticky header, so the reader's anchor survives when the
   * range above fills in; it is dropped when it would push the target out of the byte budget.
   */
  private windowFrom(
    thread: ReplayConversation,
    target: number,
    before: number,
    after: number,
  ): NativeStoreResult<TurnSlot[]> {
    return Result.gen(function* () {
      const records = yield* this.readRows(
        "SELECT * FROM native_records WHERE kind='turn' AND thread_id=? AND position>=? AND position<? ORDER BY position LIMIT ?",
        [thread.id, Math.max(after, target - 1), before, WINDOW_TURNS],
      );
      const withLeadIn = this.windowTurns(records);
      const turns =
        (withLeadIn.at(-1)?.position ?? -1) >= target
          ? withLeadIn
          : this.windowTurns(
              records.filter((record) => record.kind === "turn" && record.value.position >= target),
            );
      const first = turns[0];
      const last = turns.at(-1);
      if (!first || !last) return Result.ok([]);
      return Result.ok([
        ...this.deferredRange(thread, after, first.position),
        ...turns,
        ...this.deferredRange(thread, last.position + 1, before),
      ]);
    }, this);
  }

  private windowTurns(records: readonly NativeRecord[]): ReadyTurnSlot[] {
    const turns: ReadyTurnSlot[] = [];
    let bytes = 0;
    for (const record of records) {
      if (record.kind !== "turn") continue;
      const { turn, size } = this.boundedTurn(record.value);
      if (turns.length > 0 && bytes + size > WINDOW_BYTES) break;
      turns.push(turn);
      bytes += size;
    }
    return turns;
  }

  private deferredRange(thread: ReplayConversation, position: number, endPosition: number) {
    if (endPosition <= position) return [];
    const exists = this.db
      .query(
        "SELECT 1 FROM native_records WHERE kind='turn' AND thread_id=? AND position>=? AND position<? LIMIT 1",
      )
      .get(thread.id, position, endPosition);
    if (!exists) return [];
    return [
      {
        kind: "deferred" as const,
        slotId: `range_${thread.historyGeneration}_${position}_${endPosition}`,
        position,
        endPosition,
      },
    ];
  }

  sync(
    actorId: string,
    threadId: string,
    checkpoint?: ReplayCheckpoint,
  ): NativeStoreResult<ReplayReply> {
    return nativeStoreTransaction(this.db, () =>
      this.authorizeThread(actorId, threadId).andThen((thread) =>
        this.replay(thread, checkpoint).map(({ reply }) => reply),
      ),
    );
  }

  getThreadUpdate(actorId: string, threadId: string, checkpoint?: ReplayCheckpoint) {
    const standalone = !this.db.inTransaction;
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const { thread, summary } = yield* this.threadSummary(actorId, threadId, standalone);
        const replay = yield* this.replay(thread, checkpoint);
        return Result.ok({ summary, ...replay });
      }, this),
    );
  }

  private replay(
    thread: ReplayConversation,
    checkpoint?: ReplayCheckpoint,
  ): NativeStoreResult<{ reply: ReplayReply; checkReceipts: boolean }> {
    return Result.gen(function* () {
      const next = this.checkpoint(thread);
      if (
        checkpoint?.cursor === next.cursor &&
        checkpoint.historyGeneration === thread.historyGeneration &&
        checkpoint.projectionRevision === thread.revision
      )
        return Result.ok({
          reply: { kind: "unchanged" as const, checkpoint: next },
          checkReceipts: false,
        });
      if (
        checkpoint &&
        checkpoint.cursor ===
          `n_${thread.id}_${checkpoint.historyGeneration}_${checkpoint.projectionRevision}` &&
        checkpoint.historyGeneration === thread.historyGeneration &&
        checkpoint.projectionRevision < thread.revision &&
        thread.revision - checkpoint.projectionRevision <= 64
      ) {
        const rows = this.db
          .query<NativePersistedRow & { revision: number; kind: string }, [string, number]>(
            "SELECT format_version,data_json,revision,kind FROM native_changes WHERE thread_id=? AND revision>? ORDER BY revision LIMIT 65",
          )
          .all(thread.id, checkpoint.projectionRevision);
        if (
          rows.length > 0 &&
          rows.length <= 64 &&
          rows[0]?.revision === checkpoint.projectionRevision + 1 &&
          rows.at(-1)?.revision === thread.revision &&
          rows.every((row) => row.kind !== "reset")
        ) {
          // Older Core persisted changes without part-count bounds; an undecodable row falls back
          // to a bounded window instead of failing every sync from this checkpoint.
          const decoded = Result.all(rows.map((row) => decodeNativeRecord(row))).unwrapOr(null);
          // Rows written before activity text was left out still hold it.
          const changes = (decoded ?? []).flatMap((record) =>
            record.value.kind === "replay" ? record.value.value.changes.map(wireChange) : [],
          );
          if (decoded !== null && changes.length <= 128 && jsonBytes(changes) < WINDOW_BYTES)
            return Result.ok({
              reply: {
                kind: "delta" as const,
                checkpoint: next,
                fromRevision: checkpoint.projectionRevision,
                changes: mergeTextAppends(changes),
              },
              checkReceipts: rows.some((row) => row.kind === "input"),
            });
        }
      }
      const slots = yield* this.window(thread);
      return Result.ok({
        reply: { kind: "window" as const, checkpoint: next, slots },
        checkReceipts: true,
      });
    }, this);
  }

  hydrate(
    actorId: string,
    input: {
      threadId: string;
      historyGeneration: number;
      projectionRevision: number;
      slotId: string;
      aroundPosition?: number;
    },
  ): NativeStoreResult<Hydration> {
    return nativeStoreTransaction(this.db, () =>
      this.authorizeThread(actorId, input.threadId).andThen((thread) =>
        this.hydrateConversation(thread, input),
      ),
    );
  }

  private hydrateConversation(
    thread: ReplayConversation,
    input: {
      threadId: string;
      historyGeneration: number;
      projectionRevision: number;
      slotId: string;
      aroundPosition?: number;
    },
  ): NativeStoreResult<Hydration> {
    return Result.gen(function* () {
      if (
        thread.historyGeneration !== input.historyGeneration ||
        thread.revision !== input.projectionRevision
      )
        return Result.err(nativeFailure("stale", "History changed before hydration"));
      const [, startText, endText] = input.slotId.split("_").slice(1);
      const position = Number(startText);
      const endPosition = Number(endText);
      const around = input.aroundPosition;
      if (
        !Number.isSafeInteger(position) ||
        !Number.isSafeInteger(endPosition) ||
        endPosition <= position ||
        input.slotId !== `range_${thread.historyGeneration}_${position}_${endPosition}` ||
        (around !== undefined && (around < position || around >= endPosition))
      )
        return Result.err(nativeFailure("invalid", "Hydration slot is invalid"));
      const slots = yield* around === undefined
        ? this.window(thread, endPosition, position)
        : this.windowFrom(thread, around, endPosition, position);
      if (slots.length === 0)
        return Result.err(nativeFailure("stale", "History changed before hydration"));
      return Result.ok({
        historyGeneration: thread.historyGeneration,
        projectionRevision: thread.revision,
        slotId: input.slotId,
        slots,
      });
    }, this);
  }

  getInput(inputId: string): NativeStoreResult<NativeInputRecord> {
    return nativeStoreTransaction(this.db, () =>
      this.readRecord("input", inputId).andThen((record) =>
        record?.kind === "input"
          ? Result.ok(record.value)
          : Result.err(nativeFailure("not-found", "Input is unavailable")),
      ),
    );
  }

  getInputByDeliveryId(deliveryId: string): NativeStoreResult<NativeInputRecord | null> {
    return this.findInput("deliveryId", deliveryId);
  }
  getInputByRequestId(requestId: string): NativeStoreResult<NativeInputRecord | null> {
    return this.findInput("requestId", requestId);
  }

  private findInput(
    field: "deliveryId" | "requestId",
    value: string,
  ): NativeStoreResult<NativeInputRecord | null> {
    return nativeStoreTransaction(this.db, () =>
      this.readRows(
        `SELECT * FROM native_records WHERE kind='input' AND json_extract(data_json,'$.value.${field}')=? LIMIT 1`,
        [value],
      ).map((records) => {
        const record = records[0];
        return record?.kind === "input" ? record.value : null;
      }),
    );
  }

  listPendingInputs(threadId?: string): NativeStoreResult<NativeInputRecord[]> {
    const sql =
      "SELECT * FROM native_records INDEXED BY native_pending_inputs WHERE kind='input' AND json_extract(data_json,'$.value.state') IN ('uploading','queued','admitted') AND json_extract(data_json,'$.value.completedAt') IS NULL";
    return nativeStoreTransaction(this.db, () =>
      this.readableRows(
        `${sql}${threadId ? " AND thread_id=?" : ""} ORDER BY position,id`,
        threadId ? [threadId] : [],
      ).map((records) =>
        records.flatMap((record) => (record.kind === "input" ? [record.value] : [])),
      ),
    );
  }

  /**
   * Reads no record, so that an input that does not decode still holds its place. A steer that was
   * never admitted opens its own turn once its run has ended, before the inputs that came after it.
   */
  private pendingInputOrder(threadId: string): { position: number; opensTurn: number }[] {
    return this.db
      .query<{ position: number; opensTurn: number }, [string]>(
        "SELECT position,(json_extract(data_json,'$.value.mode') IS NOT 'steer' OR json_extract(data_json,'$.value.state')!='admitted') AS opensTurn FROM native_records INDEXED BY native_pending_inputs WHERE kind='input' AND thread_id=? AND json_extract(data_json,'$.value.state') IN ('uploading','queued','admitted') AND json_extract(data_json,'$.value.completedAt') IS NULL",
      )
      .all(threadId);
  }

  private nextTurnPosition(threadId: string): number {
    return (
      this.db
        .query<{ position: number }, [string]>(
          "SELECT COALESCE(MAX(position)+1,0) AS position FROM native_records WHERE kind='turn' AND thread_id=?",
        )
        .get(threadId)?.position ?? 0
    );
  }

  private createInputTurn(
    thread: NativeThreadRecord,
    input: NativeInputRecord,
    uploads: NativeUploadRecord[],
  ): NativeInputRecord {
    const turnId = input.turnId ?? randomUUID();
    // An agent's message to another thread shows as Lilac's message, as acceptSurfaceInput
    // displays it when the input gets its turn at once.
    const fromService = input.authorId === NATIVE_SERVICE_USER_ID;
    const message: DisplayMessage = {
      id: input.messageId,
      role: fromService ? "assistant" : "user",
      metadata: {
        ...(fromService ? { phase: "final" as const } : {}),
        authorId: input.authorId,
        createdAt: input.createdAt,
        inputId: input.id,
        inputMode: input.mode,
      },
      parts: [
        ...nativeTextParts(input.text),
        ...uploads.map((upload) => ({
          type: "data-resource" as const,
          id: upload.id,
          data: {
            resourceId: upload.id,
            name: upload.filename,
            mediaType: upload.mediaType,
            size: upload.size,
            state: upload.state,
          },
        })),
      ],
    };
    const slot: ReadyTurnSlot = {
      kind: "ready",
      slotId: turnId,
      turnId,
      position: this.nextTurnPosition(thread.id),
      messages: input.commandId.startsWith(NATIVE_JOB_WAKE_COMMAND_PREFIX) ? [] : [message],
      state: "pending",
    };
    this.writeRecord(turnId, { kind: "turn", value: slot }, thread.id, slot.position);
    return { ...input, turnId };
  }

  /** Shows a steer in the turn of the run that will read it. */
  private joinActiveTurn(
    thread: NativeThreadRecord,
    input: NativeInputRecord,
    uploads: readonly NativeUploadRecord[],
  ): NativeStoreResult<NativeInputRecord> {
    return Result.gen(function* () {
      const activeInput = yield* this.getInputByRequestId(thread.activeRunId ?? "");
      const joined: NativeInputRecord = {
        ...input,
        mode: "steer",
        runId: thread.activeRunId,
        turnId: activeInput?.turnId,
        resolvedModelRequest: activeInput?.resolvedModelRequest,
      };
      if (!joined.turnId) return Result.ok(joined);
      const card = joined.scheduledRun && scheduleCardMessage(joined, joined.scheduledRun);
      yield* this.appendMessage(thread.id, thread.historyGeneration, joined.turnId, {
        id: joined.messageId,
        role: "user",
        metadata: {
          ...(card ? {} : { authorId: joined.authorId }),
          createdAt: joined.createdAt,
          inputId: joined.id,
          inputMode: "steer",
        },
        parts: card?.parts ?? [
          ...nativeTextParts(joined.text),
          ...uploads.map((upload) => ({
            type: "data-resource" as const,
            id: upload.id,
            data: {
              resourceId: upload.id,
              name: upload.filename,
              mediaType: upload.mediaType,
              size: upload.size,
              state: upload.state,
            },
          })),
        ],
      });
      return Result.ok(joined);
    }, this);
  }

  /** A scheduled run that waited behind another input joins that input's run, and does not wait for its end. */
  joinScheduledRun(inputId: string): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const input = yield* this.getInput(inputId);
        const thread = yield* this.getThreadRecord(input.threadId);
        const canJoin =
          input.scheduledRun &&
          input.mode === "prompt" &&
          input.state === "queued" &&
          !input.turnId &&
          thread.activeRunId &&
          !thread.mutationPending &&
          input.historyGeneration === thread.historyGeneration;
        if (!canJoin) return Result.ok(undefined);
        const joined = yield* this.joinActiveTurn(thread, input, []);
        this.writeRecord(input.id, { kind: "input", value: joined }, thread.id, input.position);
        this.bump(yield* this.getThreadRecord(thread.id), "input", input.id, []);
        return Result.ok(undefined);
      }, this),
    );
  }

  private acceptInputCommand(
    actorId: string,
    input: NativeInput,
    options: NativeAcceptInputOptions,
    authorizedThread: NativeThreadRecord,
  ): NativeStoreResult<NativeMutationResult> {
    return Result.gen(function* () {
      let thread = authorizedThread;
      if (thread.historyGeneration !== input.historyGeneration || thread.mutationPending)
        return Result.err(nativeFailure("stale", "Thread history is changing"));
      const question = input.questionReply
        ? yield* this.authorizeQuestionReply(
            actorId,
            input.threadId,
            input.historyGeneration,
            input.questionReply,
          )
        : undefined;
      if (question && !input.text.trim() && input.attachmentIds.length === 0)
        return Result.err(
          nativeFailure("invalid", "A question reply requires text or an attachment"),
        );
      if (question && input.command)
        return Result.err(nativeFailure("invalid", "Commands cannot answer a question"));
      const answeringActiveSync =
        question?.mode === "sync" && thread.activeRunId === question.requestId;
      const effectiveMode = admittedInputMode(input, thread.activeRunId, answeringActiveSync);
      const pendingCount =
        this.db
          .query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM native_records INDEXED BY native_pending_inputs WHERE kind='input' AND thread_id=? AND json_extract(data_json,'$.value.completedAt') IS NULL AND json_extract(data_json,'$.value.state') IN ('uploading','queued','admitted') AND json_extract(data_json,'$.value.state') IN ('uploading','queued')",
          )
          .get(thread.id)?.count ?? 0;
      if (pendingCount >= 128)
        return Result.err(nativeFailure("conflict", "Thread already has 128 pending inputs"));
      const uploads = yield* Result.all(input.attachmentIds.map((id) => this.getUpload(id)));
      for (const upload of uploads) {
        if (upload.published && upload.state === "ready") {
          yield* this.authorizeThread(actorId, upload.threadId);
          continue;
        }
        if (
          upload.threadId !== input.threadId ||
          upload.ownerId !== actorId ||
          upload.historyGeneration !== thread.historyGeneration ||
          upload.state === "canceled"
        )
          return Result.err(nativeFailure("forbidden", "Attachment is unavailable to this input"));
        if (
          upload.state === "ready" &&
          this.now() - upload.createdAt >= NATIVE_UPLOAD_STAGING_MS &&
          !(yield* this.hasDeferredUpload(upload.id))
        )
          return Result.err(
            nativeFailure("conflict", "Attachment expired. Reattach the file to send it."),
          );
      }
      if (question && uploads.some((upload) => upload.state !== "ready"))
        return Result.err(
          nativeFailure("conflict", "Wait for question attachments to finish uploading"),
        );
      const id = randomUUID();
      const messageId = randomUUID();
      let accepted: NativeInputRecord = {
        id,
        commandId: input.commandId,
        threadId: input.threadId,
        authorId: options.authorId ?? actorId,
        initiatingUserId: actorId,
        deviceId: input.deviceId,
        requestId: `native:${thread.id}:${messageId}`,
        deliveryId: randomUUID(),
        messageId,
        position: thread.nextPosition,
        historyGeneration: thread.historyGeneration,
        text: input.text,
        questionReply: input.questionReply,
        mode: effectiveMode,
        runId: thread.activeRunId,
        state: uploads.some((upload) => upload.state !== "ready") ? "uploading" : "queued",
        attachmentIds: [...input.attachmentIds],
        skillIds: [...input.skillIds],
        modelId: options.resolvedModelId ?? input.modelId ?? thread.modelId,
        reasoning:
          input.reasoning ??
          (input.modelId && input.modelId !== thread.modelId ? undefined : thread.reasoning),
        resolvedModelRequest: options.resolvedModelRequest,
        command: input.command,
        createdAt: this.now(),
        scheduledRun: options.scheduledRun,
        scheduledWake: options.scheduledWake,
      };
      if (question) {
        yield* this.updateQuestion(actorId, thread.id, {
          ...question,
          prompts:
            question.prompts ??
            (question.view.state === "pending" ? [question.view.prompt] : undefined),
          view: {
            state: "answered",
            summary: { answers: [] },
            replyMessageId: messageId,
            replyInputId: id,
          },
        });
        thread = yield* this.getThreadRecord(thread.id);
      }
      const earlierFull = this.pendingInputOrder(thread.id).some((item) => item.opensTurn);
      if (effectiveMode === "prompt" && !earlierFull)
        accepted = this.createInputTurn(thread, accepted, uploads);
      if (effectiveMode === "steer") {
        accepted = yield* this.joinActiveTurn(thread, accepted, uploads);
        thread = yield* this.getThreadRecord(thread.id);
      }
      for (const upload of uploads)
        this.writeRecord(
          upload.id,
          { kind: "upload", value: { ...upload, published: true } },
          upload.threadId,
        );
      this.writeRecord(id, { kind: "input", value: accepted }, thread.id, accepted.position);
      const visible = accepted.turnId ? yield* this.readRecord("turn", accepted.turnId) : null;
      const changes: LiveUpdate["changes"] =
        accepted.mode === "prompt" && visible?.kind === "turn"
          ? [{ kind: "insert", slot: visible.value }]
          : [];
      this.bump(
        {
          ...thread,
          nextPosition: thread.nextPosition + 1,
          titleGeneration:
            thread.nextPosition === 0 && thread.titleGeneration
              ? { phase: "initial", inputId: id }
              : thread.titleGeneration,
        },
        "input",
        id,
        changes,
      );
      return Result.ok({ threadId: input.threadId, inputId: id });
    }, this);
  }

  acceptInput(
    actorId: string,
    input: NativeInput,
    options: NativeAcceptInputOptions = {},
  ): NativeStoreResult<NativeInputReceipt> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.authorizeThread(actorId, input.threadId, true);
        const existing = yield* this.findInputReceipt(actorId, input);
        if (existing) return Result.ok(existing);
        const result = yield* this.command(actorId, input.commandId, inputPayload(input), () =>
          this.acceptInputCommand(actorId, input, options, thread),
        );
        if (!result.inputId)
          return Result.err(nativeFailure("invalid", "Input receipt is missing its identity"));
        const accepted = yield* this.getInput(result.inputId);
        return Result.ok(inputReceipt(accepted));
      }, this),
    );
  }

  prepareInput(inputId: string): NativeStoreResult<NativeInputRecord | null> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        let input = yield* this.getInput(inputId);
        const thread = yield* nullableAuthority(
          this.authorizeThread(input.initiatingUserId, input.threadId, true),
        );
        if (!thread) {
          yield* this.failUnsentInput(input.id);
          return Result.ok(null);
        }
        const starter = yield* nullableAuthority(this.getUser(thread.starterId));
        if (!starter) {
          yield* this.failUnsentInput(input.id);
          return Result.ok(null);
        }
        if (
          input.historyGeneration !== thread.historyGeneration ||
          thread.mutationPending ||
          input.state === "canceled" ||
          input.state === "failed" ||
          input.state === "target-ended"
        )
          return Result.ok(null);
        if (input.mode === "steer" && input.runId !== thread.activeRunId) {
          // A converted follow-up is admitted from fresh input and thread records.
          // The runner may have read an admitted steer from a person, so that one does not move.
          if (yield* this.requeueMissedSteer(input.id, "unread"))
            return this.prepareInput(input.id);
          yield* this.settleInput(input.id, "target-ended");
          return Result.ok(null);
        }
        if (input.state === "admitted") return Result.ok(input);
        const uploads = yield* this.inputUploads(input);
        // A file of another thread goes with that thread.
        if (uploads.length < input.attachmentIds.length) {
          yield* this.failUnsentInput(input.id);
          return Result.ok(null);
        }
        if (uploads.some((upload) => upload.state !== "ready" || !upload.resourceUri))
          return Result.ok(null);
        const pending = this.pendingInputOrder(thread.id);
        if (
          input.mode !== "steer" &&
          pending.some((item) => item.opensTurn && item.position < input.position)
        )
          return Result.ok(null);
        if (input.mode !== "steer" && thread.activeRunId) return Result.ok(null);
        let pinnedToolMode = starter.toolMode;
        if (input.mode === "steer" && input.runId) {
          const activeInput = yield* this.getInputByRequestId(input.runId);
          if (!activeInput?.pinnedToolMode)
            return Result.err(nativeFailure("stale", "Active run authority is unavailable"));
          pinnedToolMode = activeInput.pinnedToolMode;
        }
        for (const upload of uploads) {
          const origin = yield* nullableAuthority(
            this.authorizeThread(starter.id, upload.threadId),
          );
          if (origin) continue;
          yield* this.failUnsentInput(input.id);
          return Result.ok(null);
        }
        if (!input.turnId) input = yield* this.openInputTurn(thread, input, uploads);
        input = { ...input, state: "queued", pinnedToolMode };
        this.writeRecord(input.id, { kind: "input", value: input }, thread.id, input.position);
        return Result.ok(input);
      }, this),
    );
  }

  private openInputTurn(
    thread: NativeThreadRecord,
    input: NativeInputRecord,
    uploads: NativeUploadRecord[],
  ): NativeStoreResult<NativeInputRecord> {
    return Result.gen(function* () {
      const opened = this.createInputTurn(thread, input, uploads);
      const turn = yield* this.readRecord("turn", opened.turnId ?? "");
      if (turn?.kind === "turn")
        this.bump(thread, "turn", turn.value.turnId, [{ kind: "insert", slot: turn.value }]);
      return Result.ok(opened);
    }, this);
  }

  /**
   * Ends an input that no run will read. Its turn shows the message as failed, because the queue
   * that showed it until now lists only what still waits. The turn has to come after those of
   * earlier inputs, so while one of them has no turn yet, the input stays for a later pass.
   */
  private failUnsentInput(inputId: string): NativeStoreResult<void> {
    return Result.gen(function* () {
      const listed = yield* this.getInput(inputId);
      const input = (yield* this.requeueMissedSteer(inputId, "unread")) ?? listed;
      const thread = yield* this.getThreadRecord(input.threadId);
      const isCurrent =
        !thread.deleted &&
        !thread.mutationPending &&
        input.historyGeneration === thread.historyGeneration;
      if (!input.turnId && isCurrent) {
        if (this.hasEarlierWithoutTurn(input)) return Result.ok(undefined);
        const opened = yield* this.openInputTurn(thread, input, yield* this.inputUploads(input));
        this.writeRecord(input.id, { kind: "input", value: opened }, thread.id, input.position);
      }
      yield* this.settleInput(input.id, "failed");
      return Result.ok(undefined);
    }, this);
  }

  private hasEarlierWithoutTurn(input: NativeInputRecord): boolean {
    const earlier = this.db
      .query<{ id: string }, [string, number]>(
        "SELECT id FROM native_records INDEXED BY native_pending_inputs WHERE kind='input' AND thread_id=? AND position<? AND json_extract(data_json,'$.value.state') IN ('uploading','queued','admitted') AND json_extract(data_json,'$.value.completedAt') IS NULL AND json_extract(data_json,'$.value.turnId') IS NULL LIMIT 1",
      )
      .get(input.threadId, input.position);
    return earlier !== null;
  }

  /** The files of an input that still exist. */
  private inputUploads(input: NativeInputRecord): NativeStoreResult<NativeUploadRecord[]> {
    return Result.all(input.attachmentIds.map((id) => nullableAuthority(this.getUpload(id)))).map(
      (uploads) => uploads.filter((upload) => upload !== null),
    );
  }

  /** Ends an input that waits for a file which nobody uploads any more. */
  failInputUploads(inputId: string): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const input = yield* this.getInput(inputId);
        if (input.state !== "uploading") return Result.ok(undefined);
        yield* this.failUnsentInput(input.id);
        const ended = yield* this.getInput(input.id);
        if (ended.state === "failed") yield* this.releaseInputFiles(ended);
        return Result.ok(undefined);
      }, this),
    );
  }

  /**
   * Turns a steer whose run ended before reading it into a queued follow-up, so the input is
   * answered instead of dropped. The steer's message leaves the ended turn; the follow-up gets its
   * own turn when it is admitted. Callers pass `"any"` only when the runner certainly never read
   * the steer. With `"unread"`, a steer that was already admitted moves only when an agent or a
   * schedule sent it, as a consumed person's steer must not run twice.
   */
  requeueMissedSteer(
    inputId: string,
    scope: "any" | "unread",
  ): NativeStoreResult<NativeInputRecord | null> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const input = yield* this.getInput(inputId);
        const thread = yield* this.getThreadRecord(input.threadId);
        if (
          input.mode !== "steer" ||
          (scope === "unread" &&
            input.state === "admitted" &&
            !input.commandId.startsWith(NATIVE_AUTO_STEER_COMMAND_PREFIX) &&
            !input.scheduledRun) ||
          (input.state !== "uploading" && input.state !== "queued" && input.state !== "admitted") ||
          input.completedAt !== undefined ||
          input.historyGeneration !== thread.historyGeneration ||
          thread.deleted ||
          thread.mutationPending
        )
          return Result.ok(null);
        if (input.turnId) {
          const turn = yield* this.readRecord("turn", input.turnId);
          if (turn?.kind === "turn" && turn.value.messages.some((m) => m.id === input.messageId))
            yield* this.replaceMessage(input.initiatingUserId, thread, input.messageId, null);
        }
        const current = yield* this.getThreadRecord(thread.id);
        // History has the order of the positions, so the follow-up goes behind what ran already.
        const overtaken = this.hasStartedAfter(input);
        const followUp: NativeInputRecord = {
          ...input,
          position: overtaken ? current.nextPosition : input.position,
          mode: "followup",
          runId: undefined,
          turnId: undefined,
          state: input.state === "uploading" ? "uploading" : "queued",
          // The steer's delivery already ended, so the follow-up needs its own.
          deliveryId: randomUUID(),
        };
        this.writeRecord(
          input.id,
          { kind: "input", value: followUp },
          thread.id,
          followUp.position,
        );
        this.bump(
          { ...current, nextPosition: Math.max(current.nextPosition, followUp.position + 1) },
          "input",
          input.id,
          [],
        );
        return Result.ok(followUp);
      }, this),
    );
  }

  private hasStartedAfter(input: NativeInputRecord): boolean {
    const later = this.db
      .query<{ id: string }, [string, number]>(
        "SELECT id FROM native_records INDEXED BY native_records_thread_position WHERE kind='input' AND thread_id=? AND position>? AND json_extract(data_json,'$.value.mode')!='steer' AND json_extract(data_json,'$.value.state') NOT IN ('uploading','queued') AND json_extract(data_json,'$.value.turnId') IS NOT NULL LIMIT 1",
      )
      .get(input.threadId, input.position);
    return later !== null;
  }

  settleInput(
    inputId: string,
    state: NativeInputRecord["state"],
  ): NativeStoreResult<NativeInputRecord> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const input = yield* this.getInput(inputId);
        const thread = yield* this.getThreadRecord(input.threadId);
        if (input.state === state) return Result.ok(input);
        if (
          input.state === "canceled" ||
          input.state === "target-ended" ||
          thread.deleted ||
          input.historyGeneration !== thread.historyGeneration
        )
          return Result.err(nativeFailure("stale", "Input is no longer active"));
        const next = { ...input, state };
        this.writeRecord(input.id, { kind: "input", value: next }, thread.id, input.position);
        const changes = yield* this.terminalInputProjection(input, state);
        // In a second commit, a crash between the two would leave a run that blocks the thread.
        const endsRun = state === "failed" && thread.activeRunId === input.requestId;
        this.bump(
          endsRun ? { ...thread, activeRunId: undefined } : thread,
          "input",
          input.id,
          changes,
        );
        return Result.ok(next);
      }, this),
    );
  }

  setInputCanonicalHistoryStart(inputId: string, requestId: string): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const input = yield* this.getInput(inputId);
        const thread = yield* this.getThreadRecord(input.threadId);
        if (
          input.state !== "admitted" ||
          thread.deleted ||
          thread.mutationPending ||
          input.historyGeneration !== thread.historyGeneration
        )
          return Result.err(nativeFailure("stale", "Input is not admitted in the current history"));
        if (input.canonicalHistoryStartRequestId === requestId) return Result.ok(undefined);
        if (input.canonicalHistoryStartRequestId !== undefined)
          return Result.err(
            nativeFailure("conflict", "Canonical history boundary is already pinned"),
          );
        const first = yield* this.getInputByRequestId(requestId);
        if (
          !first ||
          first.threadId !== input.threadId ||
          first.mode === "steer" ||
          first.position > input.position ||
          !first.turnId
        )
          return Result.err(
            nativeFailure("invalid", "Canonical history boundary is not a preceding full turn"),
          );
        const turn = yield* this.readRecord("turn", first.turnId);
        if (turn?.kind !== "turn")
          return Result.err(
            nativeFailure("stale", "Canonical history boundary is no longer retained"),
          );
        this.writeRecord(
          input.id,
          { kind: "input", value: { ...input, canonicalHistoryStartRequestId: requestId } },
          thread.id,
          input.position,
        );
        return Result.ok(undefined);
      }, this),
    );
  }

  /**
   * Ends the delivery that an input has now, together with the run that the input began. An earlier
   * delivery of a requeued input says nothing about the current one.
   */
  endInput(ended: {
    readonly inputId: string;
    readonly deliveryId: string;
    readonly outcome: RequestOutcome;
    readonly hasTranscript: boolean;
  }): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const input = yield* this.getInput(ended.inputId);
        const thread = yield* this.getThreadRecord(input.threadId);
        if (
          input.deliveryId !== ended.deliveryId ||
          thread.historyGeneration !== input.historyGeneration ||
          thread.mutationPending
        )
          return Result.ok(undefined);
        if (input.completedAt === undefined && input.state !== "failed")
          yield* this.writeInputEnd(input, ended.outcome, ended.hasTranscript);
        const current = yield* this.getThreadRecord(thread.id);
        if (input.mode !== "steer" && current.activeRunId === input.requestId)
          yield* this.setActiveRun(thread.id, input.historyGeneration, undefined);
        return Result.ok(undefined);
      }, this),
    );
  }

  private writeInputEnd(
    input: NativeInputRecord,
    outcome: RequestOutcome,
    hasTranscript: boolean,
  ): NativeStoreResult<void> {
    return Result.gen(function* () {
      if (outcome === "cancelled") yield* this.settleInput(input.id, "canceled");
      if (hasTranscript || outcome === "completed") yield* this.markInputCompleted(input.id);
      else if (outcome === "failed" && input.state !== "canceled")
        yield* this.settleInput(input.id, "failed");
      // The answer can still be on its way, so its output is what completes the turn.
      if (outcome === "completed") return Result.ok(undefined);
      return this.correctTurnEnd(input, outcome);
    }, this);
  }

  /** Older builds stored the end of an input and that of its run apart, so a crash left the run. */
  releaseEndedRuns(threadId?: string): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const records = yield* this.readableRows(
          `SELECT t.* FROM native_records t WHERE t.kind='thread' ${threadId ? "AND t.id=?" : ""} AND json_extract(t.data_json,'$.value.activeRunId') IS NOT NULL
           AND EXISTS(SELECT 1 FROM native_records i INDEXED BY native_input_request WHERE i.kind='input' AND json_extract(i.data_json,'$.value.requestId')=json_extract(t.data_json,'$.value.activeRunId')
             AND (json_extract(i.data_json,'$.value.completedAt') IS NOT NULL OR json_extract(i.data_json,'$.value.state') NOT IN ('uploading','queued','admitted')))`,
          threadId ? [threadId] : [],
        );
        for (const record of records)
          if (record.kind === "thread")
            this.bump({ ...record.value, activeRunId: undefined }, "run", "");
        return Result.ok(undefined);
      }, this),
    );
  }

  markInputCompleted(inputId: string): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const input = yield* this.getInput(inputId);
        const thread = yield* this.getThreadRecord(input.threadId);
        if (
          thread.deleted ||
          input.historyGeneration !== thread.historyGeneration ||
          (input.state !== "admitted" && input.state !== "canceled")
        )
          return Result.err(nativeFailure("stale", "Completed input belongs to discarded history"));
        this.writeRecord(
          input.id,
          { kind: "input", value: { ...input, completedAt: this.now() } },
          thread.id,
          input.position,
        );
        return Result.ok(undefined);
      }, this),
    );
  }

  /**
   * Inputs run in the order of their positions. Creation times follow the clock, which can be set
   * back, so they only decide whether a turn is recent enough.
   */
  selectCanonicalInput(
    threadId: string,
    options: { since?: number; before?: number } = {},
  ): NativeStoreResult<NativeInputRecord | null> {
    const index = options.since ? "native_input_created" : "native_records_thread_position";
    const order = options.before === undefined ? "i.position" : "i.position DESC";
    return nativeStoreTransaction(this.db, () =>
      this.readRows(
        `SELECT i.* FROM native_records i INDEXED BY ${index} WHERE i.kind='input' AND i.thread_id=${THREAD_ID_PARAM} AND json_extract(i.data_json,'$.value.createdAt')>=? AND i.position<? AND ${CANONICAL_INPUT_FILTER} ORDER BY ${order} LIMIT 1`,
        [threadId, options.since ?? 0, options.before ?? Number.MAX_SAFE_INTEGER],
      ).map((records) => {
        const record = records[0];
        return record?.kind === "input" ? record.value : null;
      }),
    );
  }

  private readSessionWindow(
    threadId: string,
    options: { gapMs: number; at: number; beforePosition?: number; includePosts?: boolean },
  ): NativeStoreResult<{
    firstPosition: number | null;
    firstAt: number | null;
    postedTurns: ReadyTurnSlot[];
    latestAt: number;
  }> {
    const statement = this.db.prepare<
      {
        id: string;
        position: number;
        posted: number;
        created_at: number | null;
        completed_at: number | null;
      },
      [string, number]
    >(
      `SELECT t.id,t.position,${TURN_POSTED} AS posted,${TURN_CREATED_AT} created_at,${TURN_COMPLETED_AT} completed_at
      FROM native_records t INDEXED BY native_records_thread_position
      WHERE t.kind='turn' AND t.thread_id=? AND t.position<? ORDER BY t.position DESC`,
    );
    const ids: string[] = [];
    let firstPosition: number | null = null;
    let firstAt: number | null = null;
    let nextAt = options.at;
    let latestAt = 0;
    for (const row of statement.iterate(
      threadId,
      options.beforePosition ?? Number.MAX_SAFE_INTEGER,
    )) {
      if (row.created_at === null || row.completed_at === null || row.created_at > options.at)
        continue;
      if (startsContextWindow(row.completed_at, nextAt, options.gapMs)) break;
      latestAt = Math.max(latestAt, row.completed_at);
      firstPosition = row.position;
      firstAt = row.created_at;
      if (row.posted && options.includePosts) ids.push(row.id);
      nextAt = row.created_at;
    }
    statement.finalize();
    return Result.all(ids.toReversed().map((id) => this.readRecord("turn", id))).map((records) => ({
      firstPosition,
      firstAt,
      postedTurns: records.flatMap((record) => (record?.kind === "turn" ? [record.value] : [])),
      latestAt,
    }));
  }

  selectSessionStartInput(
    threadId: string,
    options: { gapMs: number; at: number },
  ): NativeStoreResult<NativeInputRecord | null> {
    return nativeStoreTransaction(this.db, () => {
      const session = this.readSessionWindow(threadId, options);
      if (session.isErr()) return Result.err(session.error);
      const firstPosition = session.value.firstPosition;
      if (firstPosition === null) return Result.ok(null);
      // `session.firstPosition` is a turn position; inputs have their own monotonic sequence
      // that diverges on steers, rewinds, and canceled queued follow-ups. Unary `+` strips
      // TEXT affinity from `t.id` so SQLite uses `native_input_turn`.
      return this.readRows(
        `SELECT i.* FROM native_records t INDEXED BY native_records_thread_position JOIN native_records i INDEXED BY native_input_turn ON i.kind='input' AND i.thread_id=t.thread_id AND json_extract(i.data_json,'$.value.turnId')=+t.id WHERE t.kind='turn' AND t.thread_id=${THREAD_ID_PARAM} AND t.position>=? AND ${CANONICAL_INPUT_ATTRIBUTES} ORDER BY i.position LIMIT 1`,
        [threadId, firstPosition],
      ).map((records) => {
        const record = records[0];
        return record?.kind === "input" ? record.value : null;
      });
    });
  }

  selectSessionWindow(
    threadId: string,
    options: { gapMs: number; at: number; beforePosition?: number; includePosts?: boolean },
  ): NativeStoreResult<{
    firstPosition: number | null;
    firstAt: number | null;
    postedTurns: ReadyTurnSlot[];
    latestAt: number;
  }> {
    return nativeStoreTransaction(this.db, () => this.readSessionWindow(threadId, options));
  }

  outline(
    actorId: string,
    threadId: string,
    options: { beforePosition?: number; dmContextGapMs: number },
  ): NativeStoreResult<ThreadOutline> {
    return nativeStoreTransaction(this.db, () =>
      this.authorizeThread(actorId, threadId).map((thread) => {
        const gapMs = thread.kind === "dm" ? options.dmContextGapMs : undefined;
        const rows = this.db
          .query<
            {
              position: number;
              posted: number;
              hidden: number;
              created_at: number | null;
              completed_at: number | null;
            },
            [string, number, number]
          >(
            `SELECT t.position,${TURN_POSTED} AS posted,json_array_length(t.data_json,'$.value.messages')=0 AS hidden${gapMs === undefined ? "" : `,${TURN_CREATED_AT} created_at,${TURN_COMPLETED_AT} completed_at`}
            FROM native_records t INDEXED BY native_records_thread_position
            WHERE t.kind='turn' AND t.thread_id=? AND t.position<? ORDER BY t.position DESC LIMIT ?`,
          )
          .all(threadId, options.beforePosition ?? Number.MAX_SAFE_INTEGER, OUTLINE_PAGE_TURNS + 1)
          .toReversed();
        // The extra oldest row only proves earlier history exists and anchors the first window.
        const previous = rows.length > OUTLINE_PAGE_TURNS ? rows.shift() : undefined;
        const page = {
          historyGeneration: thread.historyGeneration,
          positions: rows.flatMap((row) => (row.posted || row.hidden ? [] : [row.position])),
          ...(previous && rows[0] ? { earlierBefore: rows[0].position } : {}),
        };
        if (gapMs === undefined) return page;
        const timing = (row: (typeof rows)[number]) => ({
          position: row.position,
          createdAt: row.created_at ?? null,
          completedAt: row.created_at === null ? null : (row.completed_at ?? null),
        });
        return {
          ...page,
          windows: outlineContextWindows(
            rows.map(timing),
            gapMs,
            previous ? timing(previous) : undefined,
          ),
        };
      }),
    );
  }

  outlinePreviews(
    actorId: string,
    input: { threadId: string; historyGeneration: number; positions: readonly number[] },
  ): NativeStoreResult<TurnPreview[]> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.authorizeThread(actorId, input.threadId);
        if (thread.historyGeneration !== input.historyGeneration)
          return Result.err(nativeFailure("stale", "History changed before preview"));
        const positions = [...new Set(input.positions)];
        if (positions.length === 0) return Result.ok([]);
        const rows = this.db
          .query<
            { position: number; user_text: string | null; reply_text: string | null },
            (string | number)[]
          >(`
          SELECT r.position,
            (SELECT substr(group_concat(substr(json_extract(p.value,'$.text'),1,8192),' '),1,8192)
              FROM json_each((SELECT m.value FROM json_each(r.data_json,'$.value.messages') m WHERE json_extract(m.value,'$.role')='user' ORDER BY CAST(m.key AS INTEGER) LIMIT 1),'$.parts') p
              WHERE json_extract(p.value,'$.type')='text') AS user_text,
            (SELECT substr(group_concat(substr(json_extract(p.value,'$.text'),1,8192),' '),1,8192)
              FROM json_each((SELECT m.value FROM json_each(r.data_json,'$.value.messages') m WHERE json_extract(m.value,'$.role')='assistant'
                AND EXISTS(SELECT 1 FROM json_each(m.value,'$.parts') p WHERE json_extract(p.value,'$.type')='text' AND trim(json_extract(p.value,'$.text'), ' '||char(9,10,11,12,13,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))!='')
                ORDER BY COALESCE(json_extract(m.value,'$.metadata.phase')='final',0) DESC, CAST(m.key AS INTEGER) DESC LIMIT 1),'$.parts') p
              WHERE json_extract(p.value,'$.type')='text') AS reply_text
          FROM native_records r INDEXED BY native_records_thread_position WHERE r.kind='turn' AND r.thread_id=? AND r.position IN (${positions.map(() => "?").join(",")}) ORDER BY r.position
        `)
          .all(input.threadId, ...positions);
        return Result.ok(
          rows.map((row) => ({
            position: row.position,
            ...turnPreviewText([
              { id: "user", role: "user", parts: [{ type: "text", text: row.user_text ?? "" }] },
              {
                id: "reply",
                role: "assistant",
                parts: [{ type: "text", text: row.reply_text ?? "" }],
              },
            ]),
          })),
        );
      }, this),
    );
  }

  /** Turn state and timing without messages, for readers that already hold the messages. */
  listTurns(
    actorId: string,
    threadId: string,
    positions: readonly number[],
  ): NativeStoreResult<ReferenceTurn[]> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.authorizeThread(actorId, threadId);
        if (positions.length === 0) return Result.ok([]);
        // Dropping message bodies and projection state keeps long turns cheap to decode.
        const records = yield* this.readRows(
          `SELECT id,position,format_version,json_remove(json_set(data_json,'$.value.messages',json('[]')),'$.projection') AS data_json FROM native_records INDEXED BY native_records_thread_position WHERE kind='turn' AND thread_id=? AND position IN (${positions.map(() => "?").join(",")}) ORDER BY position`,
          [threadId, ...positions],
        );
        return Result.ok(
          records.flatMap((record) => {
            if (record.kind !== "turn") return [];
            const { turnId, position, state, startedAt, settledAt } = record.value;
            return [{ turnId, position, state, startedAt, settledAt }];
          }),
        );
      }, this),
    );
  }

  getTurnPosition(turnId: string): NativeStoreResult<number> {
    return nativeStoreTransaction(this.db, () =>
      // Omit message bodies so position lookups stay lightweight while preserving full codec validation.
      this.readRows(
        "SELECT id,position,format_version,CASE WHEN json_valid(data_json) AND json_type(data_json,'$.value.messages')='array' THEN json_set(data_json,'$.value.messages',json('[]')) ELSE data_json END AS data_json FROM native_records WHERE kind='turn' AND id=?",
        [turnId],
      ).andThen((records) => {
        const record = records[0];
        return record?.kind === "turn"
          ? Result.ok(record.value.position)
          : Result.err(nativeFailure("not-found", "Turn is unavailable"));
      }),
    );
  }

  getTurnMessages(turnId: string): NativeStoreResult<readonly DisplayMessage[]> {
    return nativeStoreTransaction(this.db, () =>
      this.readRecord("turn", turnId).andThen((record) =>
        record?.kind === "turn"
          ? Result.ok(record.value.messages)
          : Result.err(nativeFailure("not-found", "Turn is unavailable")),
      ),
    );
  }

  getLatestCanonicalRequestId(threadId: string): NativeStoreResult<string | null> {
    return nativeStoreTransaction(this.db, () =>
      this.readRows(
        `SELECT i.* FROM native_records i WHERE i.kind='input' AND i.thread_id=${THREAD_ID_PARAM} AND ${CANONICAL_INPUT_FILTER} ORDER BY i.position DESC LIMIT 1`,
        [threadId],
      ).map((records) => {
        const record = records[0];
        return record?.kind === "input" ? record.value.requestId : null;
      }),
    );
  }

  setActiveRun(
    threadId: string,
    historyGeneration: number,
    runId?: string,
  ): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.getThreadRecord(threadId);
        if (
          thread.deleted ||
          thread.mutationPending ||
          historyGeneration !== thread.historyGeneration
        )
          return Result.err(nativeFailure("stale", "Run belongs to discarded history"));
        this.bump({ ...thread, activeRunId: runId }, "run", runId ?? "");
        return Result.ok(undefined);
      }, this),
    );
  }

  /** Yields the canceled inputs that were already on their way to the runner. */
  cancelRun(
    actorId: string,
    threadId: string,
    runId?: string,
  ): NativeStoreResult<readonly NativeInputRecord[]> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.authorizeThread(actorId, threadId, true);
        if (runId && thread.activeRunId !== runId)
          return Result.err(nativeFailure("stale", "Run is no longer active"));
        const targetRun = runId ?? thread.activeRunId;
        const admitted: NativeInputRecord[] = [];
        let current = thread;
        const inputs = yield* this.readRows(
          "SELECT * FROM native_records INDEXED BY native_pending_inputs WHERE kind='input' AND thread_id=? AND json_extract(data_json,'$.value.completedAt') IS NULL AND json_extract(data_json,'$.value.state') IN ('uploading','queued','admitted')",
          [threadId],
        );
        for (const record of inputs) {
          if (record.kind !== "input") continue;
          const input = record.value;
          if (
            input.completedAt !== undefined ||
            (targetRun !== undefined &&
              input.state === "admitted" &&
              input.runId !== targetRun &&
              input.requestId !== targetRun)
          )
            continue;
          this.writeRecord(
            input.id,
            { kind: "input", value: { ...input, state: "canceled" } },
            threadId,
            input.position,
          );
          if (input.state === "admitted") admitted.push(input);
          const changes = yield* this.terminalInputProjection(input, "canceled");
          current = this.bump(current, "input", input.id, changes);
          yield* this.releaseInputFiles(input);
        }
        this.bump({ ...current, activeRunId: undefined }, "cancel", targetRun ?? "pending");
        return Result.ok(admitted);
      }, this),
    );
  }

  removeInput(actorId: string, inputId: string): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const input = yield* this.getInput(inputId);
        yield* this.authorizeThread(actorId, input.threadId, true);
        if (input.state === "admitted")
          return Result.err(nativeFailure("conflict", "Input has already been admitted"));
        if (input.state === "canceled") return Result.ok(undefined);
        yield* this.settleInput(inputId, "canceled");
        yield* this.releaseInputFiles(input);
        return Result.ok(undefined);
      }, this),
    );
  }

  reserveUpload(
    actorId: string,
    input: {
      threadId: string;
      filename: string;
      mediaType: string;
      size: number;
      commandId?: string;
      pendingOutput?: NativeUploadRecord["pendingOutput"];
    },
  ): NativeStoreResult<NativeUploadRecord> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.authorizeThread(actorId, input.threadId, true);
        const create = (): NativeStoreResult<NativeMutationResult> => {
          if (thread.mutationPending)
            return Result.err(nativeFailure("stale", "Thread history is changing"));
          const upload: NativeUploadRecord = {
            threadId: input.threadId,
            filename: input.filename,
            mediaType: input.mediaType,
            size: input.size,
            id: randomUUID(),
            ownerId: actorId,
            historyGeneration: thread.historyGeneration,
            state: "pending",
            createdAt: this.now(),
            attempt: 0,
            revision: 0,
            published: false,
            pendingOutput: input.pendingOutput,
          };
          this.writeRecord(upload.id, { kind: "upload", value: upload }, thread.id);
          return Result.ok({ threadId: thread.id, uploadId: upload.id });
        };
        const result = yield* input.commandId
          ? this.command(
              actorId,
              input.commandId,
              { operation: "reserve-upload", ...input },
              create,
            )
          : create();
        if (!result.uploadId)
          return Result.err(nativeFailure("invalid", "Upload receipt is incomplete"));
        return this.getUpload(result.uploadId);
      }, this),
    );
  }

  getUpload(id: string): NativeStoreResult<NativeUploadRecord> {
    return nativeStoreTransaction(this.db, () =>
      this.readRecord("upload", id).andThen((record) =>
        record?.kind === "upload"
          ? Result.ok(record.value)
          : Result.err(nativeFailure("not-found", "Upload is unavailable")),
      ),
    );
  }

  readUpload(actorId: string, id: string): NativeStoreResult<NativeUploadRecord> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const upload = yield* this.getUpload(id);
        yield* this.authorizeThread(actorId, upload.threadId);
        const user = yield* this.getUser(actorId);
        if (!upload.published && upload.ownerId !== actorId && user.role !== "owner")
          return Result.err(nativeFailure("forbidden", "Upload is not published"));
        return Result.ok(upload);
      }, this),
    );
  }

  claimUpload(actorId: string, id: string): NativeStoreResult<NativeUploadRecord> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const upload = yield* this.getUpload(id);
        const thread = yield* this.authorizeThread(actorId, upload.threadId, true);
        if (
          upload.ownerId !== actorId ||
          upload.state === "canceled" ||
          upload.state === "ready" ||
          thread.historyGeneration !== upload.historyGeneration ||
          thread.mutationPending
        )
          return Result.err(nativeFailure("stale", "Upload is no longer writable"));
        const next = {
          ...upload,
          state: "pending" as const,
          attempt: upload.attempt + 1,
          revision: upload.revision + 1,
        };
        this.writeRecord(id, { kind: "upload", value: next }, thread.id);
        return Result.ok(next);
      }, this),
    );
  }

  settleUpload(
    id: string,
    input: {
      attempt: number;
      historyGeneration: number;
      state: "ready" | "failed";
      resourceUri?: string;
    },
  ): NativeStoreResult<NativeUploadRecord> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const upload = yield* this.getUpload(id);
        const thread = yield* this.authorizeThread(upload.ownerId, upload.threadId, true);
        if (
          upload.attempt !== input.attempt ||
          upload.historyGeneration !== input.historyGeneration ||
          thread.historyGeneration !== input.historyGeneration ||
          thread.mutationPending ||
          upload.state !== "pending"
        )
          return Result.err(nativeFailure("stale", "Upload completion is obsolete"));
        if (input.state === "ready" && !input.resourceUri)
          return Result.err(nativeFailure("invalid", "Ready upload requires a resource URI"));
        const next: NativeUploadRecord = {
          ...upload,
          state: input.state,
          resourceUri: input.resourceUri,
          revision: upload.revision + 1,
        };
        this.writeRecord(id, { kind: "upload", value: next }, thread.id);
        let current = thread;
        const turns = yield* this.readRows(
          "SELECT * FROM native_records WHERE kind='turn' AND thread_id=?",
          [thread.id],
        );
        for (const record of turns) {
          if (record.kind !== "turn") continue;
          const { messages, changes } = withResourcePartState(record.value, id, next.state);
          if (changes.length === 0) continue;
          this.writeRecord(
            record.value.turnId,
            { ...record, value: { ...record.value, messages } },
            thread.id,
            record.value.position,
          );
          current = this.bump(current, "upload", id, changes);
        }
        if (current.revision === thread.revision) this.bump(current, "upload", id);
        return Result.ok(next);
      }, this),
    );
  }

  appendMessage(
    threadId: string,
    historyGeneration: number,
    turnId: string,
    message: DisplayMessage,
  ): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.getThreadRecord(threadId);
        if (
          thread.deleted ||
          thread.mutationPending ||
          thread.historyGeneration !== historyGeneration
        )
          return Result.err(nativeFailure("stale", "Output belongs to discarded history"));
        const record = yield* this.readRecord("turn", turnId);
        if (record?.kind !== "turn")
          return Result.err(nativeFailure("not-found", "Output turn is unavailable"));
        if (record.value.messages.some((item) => item.id === message.id))
          return Result.ok(undefined);
        const owner = this.db
          .query<{ thread_id: string }, [string]>(
            "SELECT thread_id FROM native_records WHERE kind='turn' AND id=?",
          )
          .get(turnId);
        if (owner?.thread_id !== threadId)
          return Result.err(nativeFailure("forbidden", "Turn belongs to another thread"));
        // A steer or a question can open the turn of a scheduled run before its first output does.
        const opensTurn = record.value.messages.length === 0;
        const run = opensTurn ? yield* this.getInputByRequestId(thread.activeRunId ?? "") : null;
        const added =
          run?.scheduledRun && run.turnId === turnId
            ? [scheduleCardMessage(run, run.scheduledRun), message]
            : [message];
        const slot = { ...record.value, messages: [...record.value.messages, ...added] };
        this.writeRecord(turnId, { ...record, value: slot }, thread.id, slot.position);
        this.bump(
          thread,
          "turn",
          turnId,
          added.map((item) => ({
            kind: "append-message" as const,
            turnId,
            position: slot.position,
            message: item,
          })),
        );
        return Result.ok(undefined);
      }, this),
    );
  }

  /** The requests of the turns that rewinds have deleted. A rewind keeps their canceled inputs. */
  listDiscardedRequestIds(threadId: string): NativeStoreResult<string[]> {
    return nativeStoreTransaction(this.db, () =>
      this.readRows(
        "SELECT i.* FROM native_records i WHERE i.kind='input' AND i.thread_id=? AND json_extract(i.data_json,'$.value.state')='canceled' AND json_extract(i.data_json,'$.value.turnId') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM native_records t WHERE t.kind='turn' AND t.thread_id=i.thread_id AND t.id=json_extract(i.data_json,'$.value.turnId'))",
        [threadId],
      ).map((records) =>
        records.flatMap((record) => (record.kind === "input" ? [record.value.requestId] : [])),
      ),
    );
  }

  private validateDmRewind(
    thread: NativeThreadRecord,
    turn: ReadyTurnSlot,
  ): NativeStoreResult<void> {
    return Result.gen(function* () {
      const latest = yield* this.readRows(
        `SELECT * FROM native_records WHERE kind='turn' AND thread_id=? AND (${TURN_VISIBLE} OR json_extract(data_json,'$.value.settledAt') IS NULL OR json_extract(data_json,'$.value.state') NOT IN ('complete','failed','canceled')) ORDER BY position DESC LIMIT 1`,
        [thread.id],
      );
      const pending = yield* this.listPendingInputs(thread.id);
      const pendingSends = yield* this.readRows(
        "SELECT * FROM native_records WHERE kind='send-group' AND thread_id=? AND json_extract(data_json,'$.value.delivered')=0 LIMIT 1",
        [thread.id],
      );
      if (pendingSends.length)
        return Result.err(nativeFailure("forbidden", dmRewindReasonText("outside")));
      const deployment = yield* this.getDeployment();
      const last = latest[0];
      const reason = dmRewindDisabledReason({
        turn,
        latestTurnId: last?.kind === "turn" ? last.value.turnId : undefined,
        ownerId: thread.starterId,
        busy: !!thread.activeRunId || pending.length > 0,
        windowMs: deployment.settings.dmTimestampGapMs,
        now: this.now(),
      });
      if (reason) return Result.err(nativeFailure("forbidden", dmRewindReasonText(reason)));
      return Result.ok(undefined);
    }, this);
  }

  private rewindCommand(
    input: {
      readonly threadId: string;
      readonly turnId: string;
      readonly historyGeneration: number;
      readonly revision: number;
    },
    thread: NativeThreadRecord,
  ): NativeStoreResult<NativeMutationResult> {
    return Result.gen(function* () {
      if (
        thread.mutationPending ||
        thread.historyGeneration !== input.historyGeneration ||
        thread.revision !== input.revision
      )
        return Result.err(nativeFailure("stale", "Thread changed before rewind"));
      const target = yield* this.readRecord("turn", input.turnId);
      if (target?.kind !== "turn")
        return Result.err(nativeFailure("not-found", "Rewind target is unavailable"));
      const targetInputs = yield* this.readRows(
        "SELECT * FROM native_records WHERE kind='input' AND thread_id=? AND json_extract(data_json,'$.value.turnId')=? AND json_extract(data_json,'$.value.mode')!='steer' LIMIT 1",
        [thread.id, input.turnId],
      );
      const fullInput = targetInputs[0];
      if (thread.kind === "dm") yield* this.validateDmRewind(thread, target.value);
      const inputs = yield* this.readRows(
        "SELECT i.* FROM native_records i WHERE i.kind='input' AND i.thread_id=? AND (json_extract(i.data_json,'$.value.state') IN ('queued','uploading') OR EXISTS(SELECT 1 FROM native_records t WHERE t.kind='turn' AND t.thread_id=i.thread_id AND t.position>=? AND t.id=json_extract(i.data_json,'$.value.turnId'))) ORDER BY i.position",
        [thread.id, target.value.position],
      );
      if (fullInput?.kind !== "input")
        return Result.err(nativeFailure("invalid", "Only full user turns can be rewound"));
      for (const record of inputs) {
        if (record.kind !== "input") continue;
        this.writeRecord(
          record.value.id,
          { kind: "input", value: { ...record.value, state: "canceled" } },
          thread.id,
          record.value.position,
        );
      }
      const discarded = yield* this.readRows(
        "SELECT * FROM native_records WHERE kind='turn' AND thread_id=? AND position>=? AND instr(data_json,'linkedUploads')>0",
        [thread.id, target.value.position],
      );
      this.db
        .query("DELETE FROM native_records WHERE kind='turn' AND thread_id=? AND position>=?")
        .run(thread.id, target.value.position);
      for (const turn of discarded) {
        if (turn.kind === "turn") yield* this.releaseLinkedFiles(turn.projection);
      }
      yield* this.cancelUnusedUploads(thread.id);
      this.bump(
        {
          ...thread,
          historyGeneration: thread.historyGeneration + 1,
          activeRunId: undefined,
          mutationPending: true,
        },
        "rewind",
        input.turnId,
      );
      return Result.ok({
        threadId: thread.id,
        historyGeneration: thread.historyGeneration + 1,
        turnId: input.turnId,
        text: fullInput.value.text,
      });
    }, this);
  }

  beginRewind(
    actorId: string,
    input: {
      threadId: string;
      commandId: string;
      turnId: string;
      historyGeneration: number;
      revision: number;
    },
    cancellationPending = false,
  ): NativeStoreResult<NativeMutationResult> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.authorizeThread(actorId, input.threadId, true);
        return this.command(actorId, input.commandId, { operation: "rewind", ...input }, () => {
          if (thread.kind === "dm" && cancellationPending)
            return Result.err(nativeFailure("conflict", "Wait for cancellation to finish."));
          return this.rewindCommand(input, thread);
        });
      }, this),
    );
  }

  private deleteThreadCommand(thread: NativeThreadRecord): NativeStoreResult<NativeMutationResult> {
    return Result.gen(function* () {
      this.db
        .query("DELETE FROM native_records WHERE kind='send-group' AND thread_id=?")
        .run(thread.id);
      const pending = yield* this.listPendingInputs(thread.id);
      for (const item of pending)
        this.writeRecord(
          item.id,
          { kind: "input", value: { ...item, state: "canceled" } },
          thread.id,
          item.position,
        );
      yield* this.cancelUnusedUploads(thread.id);
      this.bump(
        {
          ...thread,
          deleted: true,
          historyGeneration: thread.historyGeneration + 1,
          mutationPending: true,
          activeRunId: undefined,
        },
        "delete",
        thread.id,
      );
      return Result.ok({
        threadId: thread.id,
        historyGeneration: thread.historyGeneration + 1,
      });
    }, this);
  }

  deleteThread(
    actorId: string,
    input: { threadId: string; commandId: string; historyGeneration?: number },
  ): NativeStoreResult<NativeMutationResult> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const user = yield* this.getUser(actorId);
        const thread = yield* this.getThreadRecord(input.threadId);
        if (thread.kind === "dm")
          return Result.err(nativeFailure("forbidden", "The DM cannot be deleted"));
        const old = yield* this.readRecord("command", commandKey(actorId, input.commandId));
        if (old?.kind === "command")
          return this.command(actorId, input.commandId, { operation: "delete", ...input }, () =>
            Result.err(nativeFailure("conflict", "Deletion receipt is unavailable")),
          );
        if (
          input.historyGeneration !== undefined &&
          input.historyGeneration !== thread.historyGeneration
        )
          return Result.err(nativeFailure("stale", "Thread changed before deletion"));
        if (!this.capabilities(user, thread).edit)
          return Result.err(nativeFailure("forbidden", "Thread access is denied"));
        return this.command(actorId, input.commandId, { operation: "delete", ...input }, () =>
          this.deleteThreadCommand(thread),
        );
      }, this),
    );
  }

  finishMutation(threadId: string, historyGeneration: number): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.getThreadRecord(threadId);
        if (thread.historyGeneration !== historyGeneration)
          return Result.err(nativeFailure("stale", "Mutation belongs to an older generation"));
        if (!thread.mutationPending) return Result.ok(undefined);
        const cleaned = thread.deleted ? yield* this.cleanupDeletedThread(thread) : thread;
        yield* this.cleanupAgentStreams(thread);
        this.bump({ ...cleaned, mutationPending: false }, "mutation", thread.id);
        return Result.ok(undefined);
      }, this),
    );
  }

  listPendingMutations(): NativeStoreResult<NativeThreadRecord[]> {
    return nativeStoreTransaction(this.db, () =>
      this.readableRows(
        "SELECT * FROM native_records WHERE kind='thread' AND json_extract(data_json,'$.value.mutationPending')=1",
        [],
      ).map((records) =>
        records.flatMap((record) => (record.kind === "thread" ? [record.value] : [])),
      ),
    );
  }

  pruneReplay(): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () => {
      this.db
        .query("DELETE FROM native_changes WHERE created_at<?")
        .run(this.now() - REPLAY_AGE_MS);
      this.db
        .query(
          "DELETE FROM native_changes WHERE rowid IN (SELECT rowid FROM (SELECT rowid,SUM(byte_size) OVER (ORDER BY created_at DESC,rowid DESC) AS retained_bytes FROM native_changes) WHERE retained_bytes>?)",
        )
        .run(REPLAY_BYTE_CAP);
      return Result.ok(undefined);
    });
  }

  listUsers(
    actorId: string,
    options: { cursor?: string; limit?: number } = {},
  ): NativeStoreResult<{ items: DisplayUser[]; nextCursor?: string }> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.requireOwner(actorId);
        const limit = Math.min(100, options.limit ?? 30);
        const records = yield* this.readRows(
          "SELECT * FROM native_records WHERE kind='user' AND id>? ORDER BY id LIMIT ?",
          [options.cursor ?? "", limit + 1],
        );
        const users = records.flatMap((record) => (record.kind === "user" ? [record.value] : []));
        const items = users.slice(0, limit).map(nativeUserDisplay);
        return Result.ok({
          items,
          nextCursor: users.length > limit ? items.at(-1)?.id : undefined,
        });
      }, this),
    );
  }

  listParticipants(actorId: string, threadId: string): NativeStoreResult<Participant[]> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.authorizeThread(actorId, threadId);
        const records = yield* this.readRows(
          "SELECT r.* FROM native_records r WHERE r.kind='user' AND (r.id=? OR json_extract(r.data_json,'$.value.role') IN ('owner','service') OR EXISTS(SELECT 1 FROM native_grants g WHERE g.thread_id=? AND g.user_id=r.id)) ORDER BY r.id",
          [thread.starterId, threadId],
        );
        const participants: Participant[] = [];
        for (const record of records) {
          if (record.kind !== "user") continue;
          const user = nativeUserDisplay(record.value);
          const capabilities = this.capabilities(record.value, thread);
          participants.push({ user, role: capabilities.edit ? "edit" : "read" });
        }
        return Result.ok(participants);
      }, this),
    );
  }

  listQueuedInputs(actorId: string, threadId: string): NativeStoreResult<QueuedInput[]> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.authorizeThread(actorId, threadId);
        const inputs = yield* this.listPendingInputs(threadId);
        return Result.ok(
          inputs
            .filter((input) => input.state !== "admitted")
            .map((input) => ({
              ...inputReceipt(input),
              authorId: input.authorId,
              text: input.text.slice(0, 4096),
              mode: input.mode,
              createdAt: input.createdAt,
            })),
        );
      }, this),
    );
  }

  beginOutputAttempt(requestId: string): NativeStoreResult<{
    threadId: string;
    turnId: string;
    generation: number;
    attemptId: string;
    previousAttemptId?: string;
    run: number;
  }> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const input = yield* this.getInputByRequestId(requestId);
        if (!input?.turnId)
          return Result.err(nativeFailure("not-found", "Output input has no turn"));
        const thread = yield* this.getThreadRecord(input.threadId);
        if (
          thread.deleted ||
          thread.mutationPending ||
          thread.historyGeneration !== input.historyGeneration ||
          input.state === "canceled"
        )
          return Result.err(nativeFailure("stale", "Output attempt belongs to discarded history"));
        const attemptId = randomUUID();
        const run = (input.outputRun ?? 0) + 1;
        this.writeRecord(
          input.id,
          {
            kind: "input",
            value: { ...input, attemptId, previousAttemptId: input.attemptId, outputRun: run },
          },
          thread.id,
          input.position,
        );
        return Result.ok({
          threadId: thread.id,
          turnId: input.turnId,
          generation: thread.historyGeneration,
          attemptId,
          previousAttemptId: input.attemptId,
          run,
        });
      }, this),
    );
  }

  /**
   * `relink` tells the caller to link the messages of the request to its transcript. It is also set
   * for an event delivered again, because Core may have stopped between its projection and its link.
   */
  projectTurn(
    threadId: string,
    historyGeneration: number,
    eventId: string,
    turnId: string,
    transform: (
      slot: ReadyTurnSlot,
      projection?: NativeOutputProjectionState,
    ) => NativeStoreResult<{
      slot: ReadyTurnSlot;
      changes: LiveUpdate["changes"];
      projection?: NativeOutputProjectionState;
      model?: { spec: string; reasoning?: ModelReasoning };
    }>,
    output?: OutputAttempt,
  ): NativeStoreResult<{ relink: boolean }> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const conversation = yield* this.getOutputConversation(threadId);
        const record = yield* this.readRecord("turn", turnId);
        // A rewind deletes the turns that it discards. A turn that it keeps can still have output on its way.
        const discarded = !record && conversation.historyGeneration !== historyGeneration;
        if (conversation.deleted || discarded)
          return Result.err(nativeFailure("stale", "Output belongs to discarded history"));
        if (this.db.query("SELECT 1 FROM native_projection_receipts WHERE event_id=?").get(eventId))
          return Result.ok({ relink: true });
        if (output && (yield* this.isSupersededOutput(conversation, output)))
          return Result.ok({ relink: false });
        if (record?.kind !== "turn")
          return Result.err(nativeFailure("not-found", "Output turn is unavailable"));
        const owner = this.db
          .query<{ thread_id: string }, [string]>(
            "SELECT thread_id FROM native_records WHERE kind='turn' AND id=?",
          )
          .get(turnId);
        if (owner?.thread_id !== threadId)
          return Result.err(nativeFailure("forbidden", "Turn belongs to another thread"));
        const thread = output ? yield* this.recordProjectedRun(conversation, output) : conversation;
        const projected = yield* transform(record.value, record.projection);
        // The request may finish first, but later output cannot overwrite the workflow's end.
        if (
          output &&
          "parentThreadId" in thread &&
          projected.slot.state !== record.value.state &&
          this.db
            .query("SELECT 1 FROM native_projection_receipts WHERE event_id=?")
            .get(`agent_state_${thread.id}_${thread.state}`)
        ) {
          projected.slot = {
            ...projected.slot,
            state: record.value.state,
            settledAt: record.value.settledAt,
          };
          projected.changes = projected.changes.filter((change) => change.kind !== "turn-state");
        }
        if (projected.slot.turnId !== turnId || projected.slot.position !== record.value.position)
          return Result.err(nativeFailure("invalid", "Projection cannot change turn identity"));
        const opensTurn = record.value.messages.length === 0 && projected.slot.messages.length > 0;
        const request =
          opensTurn && output ? yield* this.getInputByRequestId(output.requestId) : null;
        const changed = request?.scheduledRun
          ? withScheduleCard(projected, request, request.scheduledRun)
          : projected;
        this.writeRecord(
          turnId,
          {
            kind: "turn",
            value: changed.slot,
            projection: changed.projection ?? record.projection,
          },
          threadId,
          changed.slot.position,
        );
        if (output?.previousAttemptId)
          yield* this.releaseLinkedFiles(record.projection, changed.projection);
        let current = thread;
        if ("parentThreadId" in thread) {
          const state =
            changed.slot.state === "pending" || !changed.slot.state
              ? "running"
              : changed.slot.state;
          const part = changed.slot.messages
            .flatMap((message) => message.parts)
            .findLast((part) => part.type === "data-activity" && part.data.state === "running");
          const titles = {
            complete: "Completed",
            failed: "Failed",
            canceled: "Canceled",
            running: part?.type === "data-activity" ? part.data.label : "Thinking…",
          };
          current = {
            ...thread,
            state,
            title: titles[state].slice(0, 256),
            ...(changed.model
              ? { model: changed.model.spec, reasoning: changed.model.reasoning }
              : {}),
          };
        }
        let batch: LiveUpdate["changes"] = [];
        let bytes = 0;
        for (const change of changed.changes) {
          const size = changed.changes.length > 1 ? jsonBytes(change) : 0;
          if (batch.length > 0 && (batch.length >= 64 || bytes + size > WINDOW_BYTES)) {
            current = this.bump(current, "turn", turnId, batch);
            batch = [];
            bytes = 0;
          }
          batch.push(change);
          bytes += size;
        }
        if (batch.length > 0 || changed.changes.length === 0)
          this.bump(current, "turn", turnId, batch);
        this.db
          .query(
            "INSERT INTO native_projection_receipts(event_id,thread_id,generation) VALUES(?,?,?)",
          )
          .run(eventId, threadId, historyGeneration);
        const relink = !isDeepStrictEqual(
          linkableMessageIds(record.value),
          linkableMessageIds(changed.slot),
        );
        return Result.ok({ relink });
      }, this),
    );
  }

  private recordProjectedRun(
    conversation: OutputConversation,
    { requestId, run }: OutputAttempt,
  ): NativeStoreResult<OutputConversation> {
    if (run === undefined) return Result.ok(conversation);
    if ("parentThreadId" in conversation) return Result.ok({ ...conversation, projectedRun: run });
    return this.getInputByRequestId(requestId).map((input) => {
      if (!input || input.projectedRun === run) return conversation;
      this.writeRecord(
        input.id,
        { kind: "input", value: { ...input, projectedRun: run } },
        conversation.id,
        input.position,
      );
      return conversation;
    });
  }

  /**
   * A crashed Core can leave output on its way to the bus, which then arrives after that of its
   * successor. The run number tells them apart. For events without one, the first receipts of two
   * attempts show which one was projected first.
   */
  private isSupersededOutput(
    conversation: OutputConversation,
    output: OutputAttempt,
  ): NativeStoreResult<boolean> {
    return Result.gen(function* () {
      const current =
        "parentThreadId" in conversation
          ? conversation
          : yield* this.getInputByRequestId(output.requestId);
      if (!current?.attemptId || current.requestId !== output.requestId) return Result.ok(false);
      if (output.run !== undefined) return Result.ok(output.run < (current.projectedRun ?? 0));
      if (current.attemptId === output.attemptId) return Result.ok(false);
      const newest =
        this.outputStartedAt(output.requestId, current.attemptId) ??
        this.outputStartedAt(output.requestId, current.previousAttemptId);
      if (newest === undefined) return Result.ok(false);
      const origin = output.previousAttemptId ?? output.attemptId;
      return Result.ok((this.outputStartedAt(output.requestId, origin) ?? 0) < newest);
    }, this);
  }

  private outputStartedAt(requestId: string, attemptId: string | undefined): number | undefined {
    if (!attemptId) return undefined;
    return this.db
      .query<{ rowid: number }, [string]>(
        "SELECT rowid FROM native_projection_receipts WHERE event_id=?",
      )
      .get(nativeOutputEventId(requestId, attemptId, 1))?.rowid;
  }

  queueSurfaceSend(
    actorId: string,
    threadId: string,
    requestId: string,
    message: DisplayMessage,
    silent: boolean,
    origin: { deliveryId?: string; transcriptRequestId?: string } = {},
  ): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.authorizeThread(actorId, threadId, true);
        if (thread.mutationPending)
          return Result.err(nativeFailure("stale", "Thread history is changing"));
        const id = fingerprint({ kind: "send-group", threadId, requestId });
        const stored = yield* this.readRecord("send-group", id);
        const existing = stored?.kind === "send-group" ? stored.value : undefined;
        if (existing?.settled)
          return Result.err(nativeFailure("conflict", "Originating request has already settled"));
        // A rewind while a file uploads leaves it in the discarded history.
        for (const part of message.parts)
          if (part.type === "data-resource")
            yield* this.publishableUpload(actorId, part.data.resourceId);
        const rewound = existing && existing.historyGeneration !== thread.historyGeneration;
        if (rewound) this.dropSendGroup(existing, SEND_REWOUND);
        const value: NativeSendGroup =
          existing && !rewound
            ? existing
            : {
                id,
                requestId,
                ...origin,
                actorId,
                threadId,
                historyGeneration: thread.historyGeneration,
                settled: false,
                delivered: false,
                messages: [],
              };
        const position =
          this.db
            .query<{ position: number }, [string]>(
              "SELECT COALESCE(MAX(position)+1,0) AS position FROM native_records WHERE kind='send-group' AND thread_id=?",
            )
            .get(threadId)?.position ?? 0;
        const oldPosition = this.db
          .query<{ position: number }, [string]>(
            "SELECT position FROM native_records WHERE kind='send-group' AND id=?",
          )
          .get(id)?.position;
        this.writeRecord(
          id,
          {
            kind: "send-group",
            value: { ...value, messages: [...value.messages, { message, silent }] },
          },
          threadId,
          oldPosition ?? position,
        );
        return Result.ok(undefined);
      }, this),
    );
  }

  // Workflow settlement can precede replay. Only the ordered output consumer closes a run.
  hasPendingOutput({
    turnId,
    run,
  }: NonNullable<NativeUploadRecord["pendingOutput"]>): NativeStoreResult<boolean> {
    return nativeStoreTransaction(this.db, () =>
      this.readRecord("turn", turnId).map(
        (turn) => turn?.kind === "turn" && (turn.projection?.completedRun ?? -1) < run,
      ),
    );
  }

  hasDeferredUpload(uploadId: string): NativeStoreResult<boolean> {
    return nativeStoreTransaction(this.db, () =>
      Result.ok(
        !!this.db
          .query<{ id: string }, [string]>(
            "SELECT r.id FROM native_records r, json_each(r.data_json,'$.value.messages') m, json_each(m.value,'$.message.parts') p WHERE r.kind='send-group' AND json_extract(r.data_json,'$.value.delivered')=0 AND json_extract(p.value,'$.type')='data-resource' AND json_extract(p.value,'$.data.resourceId')=? LIMIT 1",
          )
          .get(uploadId),
      ),
    );
  }

  listUnsettledSurfaceSends(): NativeStoreResult<Array<{ requestId: string; deliveryId: string }>> {
    return nativeStoreTransaction(this.db, () =>
      this.readableRows(
        "SELECT * FROM native_records WHERE kind='send-group' AND json_extract(data_json,'$.value.settled')=0",
        [],
      ).map((groups) =>
        groups.flatMap((group) =>
          group.kind === "send-group" && group.value.deliveryId
            ? [{ requestId: group.value.requestId, deliveryId: group.value.deliveryId }]
            : [],
        ),
      ),
    );
  }

  settleSurfaceSends(requestId: string, untrackedOnly = false): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const groups = yield* this.readableRows(
          "SELECT * FROM native_records WHERE kind='send-group' AND json_extract(data_json,'$.value.requestId')=?",
          [requestId],
        );
        for (const group of groups) {
          if (group.kind !== "send-group" || group.value.settled) continue;
          if (untrackedOnly && group.value.deliveryId) continue;
          this.db
            .query(
              "UPDATE native_records SET data_json=json_set(data_json,'$.value.settled',json('true')) WHERE kind='send-group' AND id=?",
            )
            .run(group.value.id);
        }
        return Result.ok(undefined);
      }, this),
    );
  }

  deliverSurfaceSends(
    threadId?: string,
  ): NativeStoreResult<{ requestIds: string[]; notifications: string[] }> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const groups = yield* this.readableRows(
          "SELECT * FROM native_records WHERE kind='send-group' AND json_extract(data_json,'$.value.delivered')=0 AND (?='' OR thread_id=?) ORDER BY thread_id,position",
          [threadId ?? "", threadId ?? ""],
        );
        const blocked = new Set<string>();
        const notify = new Set<string>();
        const requestIds = new Set<string>();
        for (const record of groups) {
          if (record.kind !== "send-group") continue;
          const group = record.value;
          if (blocked.has(group.threadId)) continue;
          const attempted = nativeStoreTransaction(this.db, () => this.deliverSendGroup(group));
          const delivered = this.dropRefusedSendGroup(group, attempted);
          const outcome = yield* this.skipUnreadable(group.id, delivered);
          if (outcome === undefined || outcome === "dropped") continue;
          if (outcome === "waiting") {
            blocked.add(group.threadId);
            continue;
          }
          if (group.messages.some((entry) => !entry.silent)) notify.add(group.threadId);
          requestIds.add(group.transcriptRequestId ?? group.requestId);
        }
        return Result.ok({ requestIds: [...requestIds], notifications: [...notify] });
      }, this),
    );
  }

  /** Messages leave with their group, so a dropped send is only visible in the log. */
  private dropSendGroup(group: NativeSendGroup, reason: string): void {
    this.db.query("DELETE FROM native_records WHERE kind='send-group' AND id=?").run(group.id);
    logger.warn("native deferred send dropped", {
      threadId: group.threadId,
      requestId: group.requestId,
      messageIds: group.messages.map((entry) => entry.message.id),
      reason,
    });
  }

  /**
   * The store refuses the same group on every later attempt too, and it would hold up all other
   * sends. A SQLite failure can pass, and an unreadable row can be repaired, so those stay errors.
   */
  private dropRefusedSendGroup(
    group: NativeSendGroup,
    attempted: NativeStoreResult<SendGroupOutcome>,
  ): NativeStoreResult<SendGroupOutcome> {
    return attempted.tryRecover((error) => {
      if (error._tag !== "NativeStoreFailure" || error.code === "sqlite") return Result.err(error);
      this.dropSendGroup(group, error.message);
      return Result.ok("dropped" as const);
    });
  }

  private deliverSendGroup(group: NativeSendGroup): NativeStoreResult<SendGroupOutcome> {
    return Result.gen(function* () {
      const thread = yield* nullableAuthority(
        this.authorizeThread(group.actorId, group.threadId, true),
      );
      if (!thread || thread.historyGeneration !== group.historyGeneration) {
        this.dropSendGroup(group, thread ? SEND_REWOUND : "The sender cannot edit the destination");
        return Result.ok("dropped" as const);
      }
      const pending = this.pendingInputOrder(thread.id);
      if (!group.settled || thread.activeRunId || thread.mutationPending || pending.length > 0)
        return Result.ok("waiting" as const);
      for (const entry of group.messages)
        yield* this.postMessage(group.actorId, thread.id, {
          ...entry.message,
          metadata: { ...entry.message.metadata, createdAt: this.now() },
        });
      this.db
        .query(
          "UPDATE native_records SET data_json=json_set(data_json,'$.value.delivered',json('true')) WHERE kind='send-group' AND id=?",
        )
        .run(group.id);
      return Result.ok("delivered" as const);
    }, this);
  }

  postMessage(actorId: string, threadId: string, message: DisplayMessage): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.authorizeThread(actorId, threadId, true);
        if (thread.mutationPending)
          return Result.err(nativeFailure("stale", "Thread history is changing"));
        for (const part of message.parts)
          if (part.type === "data-resource")
            yield* this.publishUpload(actorId, part.data.resourceId);
        const existing = yield* this.readRecord("turn", message.id);
        if (existing) return Result.ok(undefined);
        const slot: ReadyTurnSlot = {
          kind: "ready",
          slotId: message.id,
          turnId: message.id,
          position: this.nextTurnPosition(thread.id),
          messages: [message],
          state: "complete",
        };
        this.writeRecord(slot.turnId, { kind: "turn", value: slot }, threadId, slot.position);
        this.bump({ ...thread, nextPosition: thread.nextPosition + 1 }, "turn", slot.turnId, [
          { kind: "insert", slot },
        ]);
        return Result.ok(undefined);
      }, this),
    );
  }

  acceptSurfaceInput(
    actorId: string,
    input: NativeInput,
    authorId = NATIVE_SERVICE_USER_ID,
    message?: DisplayMessage,
    resolvedModelRequest?: DurableResolvedModelRequest,
    scheduledRun?: ScheduledRunCard,
    scheduledWake?: ScheduledWake,
  ): NativeStoreResult<NativeInputReceipt> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const receipt = yield* this.acceptInput(actorId, input, {
          authorId,
          resolvedModelRequest,
          scheduledRun,
          scheduledWake,
        });
        const accepted = yield* this.getInput(receipt.inputId);
        // A queued input has no turn until it is admitted, and a steer joins the active turn as
        // input; only an input that already opened its own turn takes the caller's display.
        if (message && accepted.mode !== "steer" && accepted.turnId)
          yield* this.updateSurfaceMessage(actorId, input.threadId, receipt.messageId, {
            ...message,
            id: receipt.messageId,
            metadata: {
              ...message.metadata,
              inputId: receipt.inputId,
              inputMode: input.mode,
              authorId,
            },
          });
        return Result.ok(receipt);
      }, this),
    );
  }

  createQuestion(
    actorId: string,
    threadId: string,
    messageId: string,
    create: () => NativeStoreResult<NativeQuestion>,
  ): NativeStoreResult<NativeQuestion> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* (this: NativeStore) {
        const thread = yield* this.authorizeThread(actorId, threadId, true);
        if (thread.mutationPending)
          return Result.err(nativeFailure("stale", "Thread history is changing"));
        const proposed = yield* create();
        const existing = yield* this.readRows(
          "SELECT * FROM native_records WHERE kind='turn' AND thread_id=? AND EXISTS(SELECT 1 FROM json_each(json_extract(data_json,'$.value.messages')) m WHERE json_extract(m.value,'$.id')=?) LIMIT 1",
          [threadId, messageId],
        );
        if (existing.length) {
          const previous = yield* this.readQuestion(actorId, threadId, messageId);
          if (previous.respondentId !== actorId)
            return Result.err(nativeFailure("forbidden", "Question belongs to another respondent"));
          if (
            previous.historyGeneration !== thread.historyGeneration ||
            previous.requestId !== proposed.requestId
          )
            return Result.err(nativeFailure("stale", "Question belongs to an earlier request"));
          return Result.ok(previous);
        }
        const turnId = yield* this.runningTurnId(thread, proposed.requestId);
        const question = { ...proposed, historyGeneration: thread.historyGeneration };
        yield* this.appendMessage(threadId, thread.historyGeneration, turnId, {
          id: messageId,
          role: "assistant",
          parts: [{ type: "data-question", id: messageId, data: question }],
        });
        return Result.ok(question);
      }, this),
    );
  }

  private runningTurnId(thread: NativeThreadRecord, requestId: string): NativeStoreResult<string> {
    return this.getInputByRequestId(requestId).andThen((request) => {
      if (
        !request?.turnId ||
        request.threadId !== thread.id ||
        request.historyGeneration !== thread.historyGeneration ||
        request.completedAt !== undefined
      )
        return Result.err(nativeFailure("stale", "Request is unavailable"));
      return Result.ok(request.turnId);
    });
  }

  /** Closes the prompts whose waiting tool call ended with the previous process. */
  closeAbandonedPrompts(): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* (this: NativeStore) {
        const records = yield* this.readableRows(
          "SELECT * FROM native_records WHERE kind='turn' AND EXISTS(SELECT 1 FROM json_each(json_extract(data_json,'$.value.messages')) m, json_each(json_extract(m.value,'$.parts')) p WHERE json_extract(p.value,'$.data.view.state')='pending' AND ((json_extract(p.value,'$.type')='data-question' AND json_extract(p.value,'$.data.mode')='sync') OR json_extract(p.value,'$.type')='data-secret-request'))",
          [],
        );
        for (const record of records) {
          if (record.kind !== "turn") continue;
          const turn = record.value;
          const closed = nativeStoreTransaction(this.db, () => this.closeTurnPrompts(turn));
          yield* this.skipUnreadable(turn.turnId, closed);
        }
        return Result.ok(undefined);
      }, this),
    );
  }

  private closeTurnPrompts(turn: ReadyTurnSlot): NativeStoreResult<void> {
    return Result.gen(function* (this: NativeStore) {
      for (const part of turn.messages.flatMap((message) => message.parts)) {
        if (part.type !== "data-question" && part.type !== "data-secret-request") continue;
        if (part.data.view.state !== "pending") continue;
        if (part.type === "data-question" && part.data.mode !== "sync") continue;
        const request = yield* this.getInputByRequestId(part.data.requestId);
        if (!request) continue;
        const thread = yield* this.getThreadRecord(request.threadId);
        if (
          thread.deleted ||
          thread.mutationPending ||
          part.data.historyGeneration !== thread.historyGeneration
        )
          continue;
        if (part.type === "data-secret-request") {
          yield* this.updateSecretRequest(thread.starterId, thread.id, {
            ...part.data,
            view: { state: "cancelled" },
          });
          continue;
        }
        yield* this.updateQuestion(thread.starterId, thread.id, {
          ...part.data,
          view: { state: "interrupted" },
        });
      }
      return Result.ok(undefined);
    }, this);
  }

  dismissQuestion(
    actorId: string,
    input: NativeRpcInputs["questions"]["dismiss"],
  ): NativeStoreResult<{ ok: true }> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* (this: NativeStore) {
        const question = yield* this.authorizeQuestionReply(
          actorId,
          input.threadId,
          input.historyGeneration,
          input,
        );
        yield* this.updateQuestion(actorId, input.threadId, {
          ...question,
          view: { state: "cancelled" },
        });
        return Result.ok({ ok: true as const });
      }, this),
    );
  }

  finishQuestion(
    actorId: string,
    threadId: string,
    messageId: string,
    state: "cancelled" | "expired" | "interrupted",
  ): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* (this: NativeStore) {
        const question = yield* this.readQuestion(actorId, threadId, messageId);
        if (question.view.state !== "pending") return Result.ok(undefined);
        return this.updateQuestion(actorId, threadId, { ...question, view: { state } });
      }, this),
    );
  }

  readQuestion(
    actorId: string,
    threadId: string,
    messageId: string,
  ): NativeStoreResult<NativeQuestion> {
    return this.readDisplayMessage(actorId, threadId, messageId).andThen((message) => {
      const part = message.parts.find((entry) => entry.type === "data-question");
      if (!part || part.type !== "data-question")
        return Result.err(nativeFailure("not-found", "Question is unavailable"));
      return Result.ok(part.data);
    });
  }

  listPendingQuestions(actorId: string, threadId: string): NativeStoreResult<NativeQuestion[]> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* (this: NativeStore) {
        const thread = yield* this.authorizeThread(actorId, threadId);
        const records = yield* this.readRows(
          "SELECT * FROM native_records WHERE kind='turn' AND thread_id=? AND EXISTS(SELECT 1 FROM json_each(json_extract(data_json,'$.value.messages')) m, json_each(json_extract(m.value,'$.parts')) p WHERE json_extract(p.value,'$.type')='data-question' AND json_extract(p.value,'$.data.view.state')='pending') ORDER BY position",
          [threadId],
        );
        const questions: NativeQuestion[] = [];
        for (const record of records) {
          if (record.kind !== "turn") continue;
          for (const message of record.value.messages)
            for (const part of message.parts)
              if (
                part.type === "data-question" &&
                part.data.view.state === "pending" &&
                part.data.historyGeneration === thread.historyGeneration
              )
                questions.push(part.data);
        }
        return Result.ok(questions);
      }, this),
    );
  }

  authorizeQuestionReply(
    actorId: string,
    threadId: string,
    historyGeneration: number,
    reply: { messageId: string; token: string },
  ): NativeStoreResult<NativeQuestion> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* (this: NativeStore) {
        const thread = yield* this.authorizeThread(actorId, threadId, true);
        const question = yield* this.readQuestion(actorId, threadId, reply.messageId);
        if (question.respondentId !== actorId)
          return Result.err(nativeFailure("forbidden", "Question belongs to another respondent"));
        if (
          thread.mutationPending ||
          historyGeneration !== thread.historyGeneration ||
          question.historyGeneration !== historyGeneration ||
          question.view.state !== "pending"
        )
          return Result.err(nativeFailure("stale", "Question is no longer pending"));
        if (reply.token !== question.view.prompt.customToken)
          return Result.err(nativeFailure("stale", "Question token is no longer valid"));
        return Result.ok(question);
      }, this),
    );
  }

  updateQuestion(
    actorId: string,
    threadId: string,
    question: NativeQuestion,
  ): NativeStoreResult<void> {
    return this.updateSurfaceMessage(actorId, threadId, question.questionCallId, {
      id: question.questionCallId,
      role: "assistant",
      parts: [{ type: "data-question", id: question.questionCallId, data: question }],
    });
  }

  createSecretRequest(
    threadId: string,
    request: Omit<PendingSecretRequest, "historyGeneration">,
  ): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* (this: NativeStore) {
        const thread = yield* this.authorizeThread(request.respondentId, threadId, true);
        if (thread.mutationPending)
          return Result.err(nativeFailure("stale", "Thread history is changing"));
        const turnId = yield* this.runningTurnId(thread, request.requestId);
        return this.appendMessage(
          threadId,
          thread.historyGeneration,
          turnId,
          secretRequestMessage({ ...request, historyGeneration: thread.historyGeneration }),
        );
      }, this),
    );
  }

  /** Reads a request its respondent can still answer. */
  readPendingSecretRequest(
    actorId: string,
    threadId: string,
    messageId: string,
  ): NativeStoreResult<PendingSecretRequest> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* (this: NativeStore) {
        const thread = yield* this.authorizeThread(actorId, threadId, true);
        const request = yield* this.pendingSecretRequest(actorId, thread, messageId);
        if (request.respondentId !== actorId)
          return Result.err(
            nativeFailure("forbidden", "Secret request belongs to another respondent"),
          );
        // Stopping a run cancels its input before the waiting tool call hears about it.
        const input = yield* this.getInputByRequestId(request.requestId);
        if (!input || input.state === "canceled")
          return Result.err(nativeFailure("stale", "Secret request is no longer pending"));
        return Result.ok(request);
      }, this),
    );
  }

  private pendingSecretRequest(
    actorId: string,
    thread: NativeThreadRecord,
    messageId: string,
  ): NativeStoreResult<PendingSecretRequest> {
    return this.readDisplayMessage(actorId, thread.id, messageId).andThen((message) => {
      const part = message.parts.find((entry) => entry.type === "data-secret-request");
      if (!part) return Result.err(nativeFailure("not-found", "Secret request is unavailable"));
      if (
        thread.mutationPending ||
        part.data.historyGeneration !== thread.historyGeneration ||
        !isPendingSecretRequest(part.data)
      )
        return Result.err(nativeFailure("stale", "Secret request is no longer pending"));
      return Result.ok(part.data);
    });
  }

  settleSecretRequest(
    actorId: string,
    threadId: string,
    messageId: string,
    state: "saved" | "declined",
  ): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      this.readPendingSecretRequest(actorId, threadId, messageId).andThen((request) =>
        this.updateSecretRequest(actorId, threadId, { ...request, view: { state } }),
      ),
    );
  }

  /** Ends a request nobody answered, even when its respondent has lost edit access. */
  closeSecretRequest(
    threadId: string,
    messageId: string,
    state: "cancelled" | "expired",
  ): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* (this: NativeStore) {
        const thread = yield* this.getThreadRecord(threadId);
        const request = yield* this.pendingSecretRequest(thread.starterId, thread, messageId);
        return this.updateSecretRequest(thread.starterId, threadId, {
          ...request,
          view: { state },
        });
      }, this),
    );
  }

  private updateSecretRequest(
    actorId: string,
    threadId: string,
    request: NativeSecretRequest,
  ): NativeStoreResult<void> {
    return this.updateSurfaceMessage(
      actorId,
      threadId,
      request.secretRequestId,
      secretRequestMessage(request),
    );
  }

  readDisplayMessage(
    actorId: string,
    threadId: string,
    messageId: string,
  ): NativeStoreResult<DisplayMessage> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.authorizeThread(actorId, threadId);
        const records = yield* this.readRows(
          "SELECT * FROM native_records WHERE kind='turn' AND thread_id=? AND EXISTS(SELECT 1 FROM json_each(json_extract(data_json,'$.value.messages')) m WHERE json_extract(m.value,'$.id')=?) LIMIT 1",
          [threadId, messageId],
        );
        const record = records[0];
        const message =
          record?.kind === "turn"
            ? record.value.messages.find((entry) => entry.id === messageId)
            : undefined;
        if (!message) return Result.err(nativeFailure("not-found", "Message is unavailable"));
        return Result.ok(message);
      }, this),
    );
  }

  updateSurfaceMessage(
    actorId: string,
    threadId: string,
    messageId: string,
    message: DisplayMessage | null,
  ): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      this.authorizeThread(actorId, threadId, true).andThen((thread) =>
        this.replaceMessage(actorId, thread, messageId, message),
      ),
    );
  }

  /** Core moves a message without asking whether its author may still write. */
  private replaceMessage(
    actorId: string,
    thread: NativeThreadRecord,
    messageId: string,
    message: DisplayMessage | null,
  ): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        if (thread.mutationPending)
          return Result.err(nativeFailure("stale", "Thread history is changing"));
        const records = yield* this.readRows(
          "SELECT * FROM native_records WHERE kind='turn' AND thread_id=? AND EXISTS(SELECT 1 FROM json_each(json_extract(data_json,'$.value.messages')) m WHERE json_extract(m.value,'$.id')=?) LIMIT 1",
          [thread.id, messageId],
        );
        const record = records[0];
        if (record?.kind !== "turn")
          return Result.err(nativeFailure("not-found", "Message is unavailable"));
        const oldResources = new Set(
          record.value.messages
            .find((entry) => entry.id === messageId)
            ?.parts.flatMap((part) =>
              part.type === "data-resource" ? [part.data.resourceId] : [],
            ) ?? [],
        );
        if (message)
          for (const part of message.parts)
            if (part.type === "data-resource" && !oldResources.has(part.data.resourceId))
              yield* this.publishUpload(actorId, part.data.resourceId);
        const messages = record.value.messages.flatMap((entry) => {
          if (entry.id !== messageId) return [entry];
          if (message) return [message];
          return [];
        });
        const slot = { ...record.value, messages };
        const index = record.value.messages.findIndex((entry) => entry.id === messageId);
        const previous = record.value.messages[index];
        const projection = updateEditedMessageProjection(
          record.projection,
          messageId,
          previous,
          message,
        );
        this.writeRecord(
          slot.turnId,
          { ...record, value: slot, ...(projection ? { projection } : {}) },
          thread.id,
          slot.position,
        );
        yield* this.releaseLinkedFiles(record.projection, projection);
        const changes: LiveUpdate["changes"] = [];
        if (
          message &&
          previous &&
          message.role === previous.role &&
          JSON.stringify(message.metadata) === JSON.stringify(previous.metadata)
        ) {
          for (let partIndex = 0; partIndex < message.parts.length; partIndex++) {
            const part = message.parts[partIndex];
            if (!part || JSON.stringify(part) === JSON.stringify(previous.parts[partIndex]))
              continue;
            changes.push({
              kind: "set-part",
              turnId: slot.turnId,
              position: slot.position,
              messageId,
              partIndex,
              part,
            });
          }
          if (message.parts.length < previous.parts.length)
            changes.push({
              kind: "truncate-parts",
              turnId: slot.turnId,
              position: slot.position,
              messageId,
              length: message.parts.length,
            });
        } else {
          changes.push({
            kind: "remove-message",
            turnId: slot.turnId,
            position: slot.position,
            messageId,
          });
          if (message)
            changes.push({
              kind: "append-message",
              turnId: slot.turnId,
              position: slot.position,
              message,
              beforeMessageId: record.value.messages[index + 1]?.id,
            });
        }
        if (changes.length === 0) return Result.ok(undefined);
        this.bump(thread, "replace", slot.turnId, changes);
        return Result.ok(undefined);
      }, this),
    );
  }

  registerPublishedPath(
    actorId: string,
    threadId: string,
    path: string,
    cwd?: string,
  ): NativeStoreResult<{ id: string; threadId: string; path: string; cwd?: string }> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.authorizeThread(actorId, threadId, true);
        const id = fingerprint({ kind: "published-path", threadId, path, cwd });
        const existing = yield* this.readRecord("path", id);
        if (existing?.kind === "path") return Result.ok(existing.value);
        const value = { id, threadId, path, cwd };
        this.writeRecord(value.id, { kind: "path", value }, threadId);
        return Result.ok(value);
      }, this),
    );
  }

  readPublishedPath(
    actorId: string,
    id: string,
  ): NativeStoreResult<{ id: string; threadId: string; path: string; cwd?: string }> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const record = yield* this.readRecord("path", id);
        if (record?.kind !== "path")
          return Result.err(nativeFailure("not-found", "Published path is unavailable"));
        yield* this.authorizeThread(actorId, record.value.threadId);
        return Result.ok(record.value);
      }, this),
    );
  }

  saveHtmlPreview(value: Omit<NativeHtmlPreviewRecord, "id">): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () => {
      const id = htmlPreviewKey(value.turnId, value.path);
      this.writeRecord(id, { kind: "html-preview", value: { ...value, id } }, value.threadId);
      return Result.ok(undefined);
    });
  }

  readHtmlPreview(
    actorId: string,
    target: { threadId: string; messageId: string; path: string },
  ): NativeStoreResult<NativeHtmlPreviewRecord> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.authorizeThread(actorId, target.threadId);
        const turn = this.db
          .query<{ id: string; thread_id: string }, [string, string, string]>(
            "SELECT r.id,r.thread_id FROM native_records r,json_each(r.data_json,'$.value.messages') m WHERE r.kind='turn' AND (r.thread_id=? OR EXISTS(SELECT 1 FROM native_records s WHERE s.kind='agent-stream' AND s.id=r.thread_id AND s.thread_id=?)) AND json_extract(m.value,'$.id')=? LIMIT 1",
          )
          .get(target.threadId, target.threadId, target.messageId);
        if (!turn) return Result.err(nativeFailure("not-found", "Message is unavailable"));
        let previewTurnId = turn.id;
        if (turn.thread_id !== target.threadId) {
          const stream = yield* this.authorizeAgentStream(actorId, target.threadId, turn.thread_id);
          // A stream's previews belong to its run's own turn, which its earlier exchanges left.
          previewTurnId = stream.turnId;
        }
        const record = yield* this.readRecord(
          "html-preview",
          htmlPreviewKey(previewTurnId, target.path),
        );
        if (record?.kind !== "html-preview" || record.value.threadId !== target.threadId)
          return Result.err(nativeFailure("not-found", "Preview is unavailable"));
        return Result.ok(record.value);
      }, this),
    );
  }

  private boundedTurn(slot: ReadyTurnSlot) {
    const indexed = slot.messages.map((message, position) => ({
      ...wireMessage(message),
      metadata: { ...message.metadata, position },
    }));
    if (mayFitWindow(indexed)) {
      const turn = { ...slot, messages: indexed };
      const size = jsonBytes(turn);
      if (size < WINDOW_BYTES) return { turn, size };
      // A single turn gets the whole budget for its messages. Across turns the wrapper counts too.
      const overhead = jsonBytes({ ...slot, messages: [] }) - 2;
      if (size - overhead < WINDOW_BYTES) return { turn, size };
    }
    const selected: DisplayMessage[] = [];
    let bytes = 0;
    for (let i = indexed.length - 1; i >= 0; i--) {
      const message = indexed[i];
      if (!message) continue;
      const parts: DisplayMessage["parts"] = [];
      let partBytes = 0;
      for (let p = 0; p < message.parts.length; p++) {
        const part = message.parts[p];
        if (!part) continue;
        const size = jsonBytes(part);
        if (parts.length >= 128 || bytes + partBytes + size > WINDOW_BYTES - 4096) break;
        parts.push(part);
        partBytes += size;
      }
      const candidate = { ...message, parts };
      const cut = parts.length !== message.parts.length;
      // Only a newest message too large for the window arrives cut, so clients can tell from
      // message positions whether the turn lacks the messages after its first or its newest tail.
      if (cut && selected.length > 0) break;
      const size = jsonBytes(candidate);
      if (bytes + size > WINDOW_BYTES - 2048 || selected.length >= WINDOW_TURN_MESSAGES) break;
      selected.unshift(candidate);
      bytes += size;
      if (cut) break;
    }
    const first = indexed[0];
    if (
      first &&
      first.parts.length <= 128 &&
      selected[0]?.id !== first.id &&
      bytes + jsonBytes(first) < WINDOW_BYTES
    )
      selected.unshift(first);
    const turn = { ...slot, messages: selected, partsCursor: firstMissingPart(indexed, selected) };
    return { turn, size: jsonBytes(turn) };
  }

  turnPage(
    actorId: string,
    input: {
      threadId: string;
      turnId: string;
      historyGeneration: number;
      projectionRevision: number;
      cursor: string;
    },
  ): NativeStoreResult<TurnPage> {
    return nativeStoreTransaction(this.db, () =>
      this.authorizeThread(actorId, input.threadId).andThen((thread) =>
        this.pageConversation(thread, input),
      ),
    );
  }

  private pageConversation(
    thread: ReplayConversation,
    input: {
      threadId: string;
      turnId: string;
      historyGeneration: number;
      projectionRevision: number;
      cursor: string;
    },
  ): NativeStoreResult<TurnPage> {
    return Result.gen(function* () {
      if (
        thread.historyGeneration !== input.historyGeneration ||
        thread.revision !== input.projectionRevision
      )
        return Result.err(nativeFailure("stale", "Turn changed before paging"));
      const record = yield* this.readRecord("turn", input.turnId);
      if (record?.kind !== "turn")
        return Result.err(nativeFailure("not-found", "Turn is unavailable"));
      const owner = this.db
        .query<{ thread_id: string }, [string]>(
          "SELECT thread_id FROM native_records WHERE kind='turn' AND id=?",
        )
        .get(input.turnId);
      if (owner?.thread_id !== thread.id)
        return Result.err(nativeFailure("forbidden", "Turn belongs to another thread"));
      const segments = input.cursor.split("_");
      let messageIndex = Number(segments[1]);
      let partIndex = Number(segments[2]);
      let fragmentOffset = Number(segments[3] ?? 0);
      if (
        (segments.length !== 3 && segments.length !== 4) ||
        !Number.isSafeInteger(fragmentOffset) ||
        fragmentOffset < 0 ||
        segments[0] !== "p" ||
        !Number.isSafeInteger(messageIndex) ||
        !Number.isSafeInteger(partIndex) ||
        messageIndex < 0 ||
        partIndex < 0
      )
        return Result.err(nativeFailure("invalid", "Turn cursor is invalid"));
      const messages: DisplayMessage[] = [];
      const chunks: NonNullable<TurnPage["chunks"]> = [];
      let bytes = 0;
      while (messageIndex < record.value.messages.length) {
        const message = record.value.messages[messageIndex];
        if (!message) break;
        if (partIndex === 0) {
          const header = {
            ...message,
            metadata: { ...message.metadata, position: messageIndex },
            parts: [],
          };
          const size = jsonBytes(header);
          if (bytes + size > WINDOW_BYTES || messages.length >= 64) break;
          messages.push(header);
          bytes += size;
        }
        while (partIndex < message.parts.length) {
          const stored = message.parts[partIndex];
          if (!stored) break;
          const part = wireActivityPart(stored);
          const serialized = JSON.stringify(part);
          const oversized = Buffer.byteLength(serialized) > WINDOW_BYTES - 8192;
          if (fragmentOffset > serialized.length || (!oversized && fragmentOffset !== 0))
            return Result.err(nativeFailure("invalid", "Turn fragment cursor is invalid"));
          do {
            // JSON escaping can expand a UTF-16 code unit to six bytes.
            const fragmentEnd = Math.min(serialized.length, fragmentOffset + 16_384);
            const chunk = oversized
              ? {
                  messageId: message.id,
                  partIndex,
                  part: { type: "text" as const, text: "" },
                  fragment: {
                    offset: fragmentOffset,
                    total: serialized.length,
                    json: serialized.slice(fragmentOffset, fragmentEnd),
                  },
                }
              : { messageId: message.id, partIndex, part };
            const size = jsonBytes(chunk);
            if (bytes + size > WINDOW_BYTES || chunks.length >= 64)
              return Result.ok({
                turnId: input.turnId,
                historyGeneration: thread.historyGeneration,
                projectionRevision: thread.revision,
                messages,
                chunks,
                nextCursor:
                  fragmentOffset === 0
                    ? `p_${messageIndex}_${partIndex}`
                    : `p_${messageIndex}_${partIndex}_${fragmentOffset}`,
              });
            chunks.push(chunk);
            bytes += size;
            fragmentOffset = oversized && fragmentEnd < serialized.length ? fragmentEnd : 0;
          } while (fragmentOffset !== 0);
          partIndex++;
        }
        messageIndex++;
        partIndex = 0;
      }
      return Result.ok({
        turnId: input.turnId,
        historyGeneration: thread.historyGeneration,
        projectionRevision: thread.revision,
        messages,
        chunks,
        nextCursor:
          messageIndex < record.value.messages.length
            ? `p_${messageIndex}_${partIndex}`
            : undefined,
      });
    }, this);
  }

  private publishableUpload(
    actorId: string,
    id: string,
    turnKept = false,
  ): NativeStoreResult<NativeUploadRecord> {
    return Result.gen(function* () {
      const upload = yield* this.getUpload(id);
      const thread = yield* this.authorizeThread(actorId, upload.threadId, !upload.published);
      if (upload.published && upload.state === "ready") return Result.ok(upload);
      const user = yield* this.getUser(actorId);
      if (upload.ownerId !== actorId && user.role !== "owner")
        return Result.err(nativeFailure("forbidden", "Upload belongs to another user"));
      const rewound =
        thread.historyGeneration !== upload.historyGeneration || thread.mutationPending;
      if (rewound && !turnKept)
        return Result.err(nativeFailure("stale", "Upload belongs to discarded history"));
      if (upload.state !== "ready")
        return Result.err(nativeFailure("invalid", "Only completed resources can be published"));
      return Result.ok(upload);
    }, this);
  }

  /** `turnKept` publishes output of a turn that a rewind kept. */
  publishUpload(
    actorId: string,
    id: string,
    options?: { readonly turnKept: boolean },
  ): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const upload = yield* this.publishableUpload(actorId, id, options?.turnKept);
        if (upload.published) return Result.ok(undefined);
        this.writeRecord(
          id,
          { kind: "upload", value: { ...upload, published: true, pendingOutput: undefined } },
          upload.threadId,
        );
        return Result.ok(undefined);
      }, this),
    );
  }

  private releaseLinkedFiles(
    previous?: NativeOutputProjectionState,
    next?: NativeOutputProjectionState,
  ): NativeStoreResult<void> {
    return Result.gen(function* () {
      const retained = new Set(
        next?.messages.flatMap((entry) => entry.linkedUploads?.map(({ id }) => id) ?? []),
      );
      for (const message of previous?.messages ?? []) {
        for (const { id } of message.linkedUploads ?? []) {
          if (retained.has(id)) continue;
          const upload = yield* this.getUpload(id);
          if (this.isFileUsed(upload)) continue;
          this.writeRecord(
            id,
            { kind: "upload", value: { ...upload, published: false } },
            upload.threadId,
          );
        }
      }
      return Result.ok(undefined);
    }, this);
  }

  /**
   * Gives up the files of an input that ended without a run. The uploads that are not complete end
   * with it. A complete file loses its publication when nothing shows or sends it, and then expires
   * like one that no message ever had.
   */
  private releaseInputFiles(input: NativeInputRecord): NativeStoreResult<void> {
    return Result.gen(function* () {
      const uploads = yield* this.inputUploads(input);
      const pending = yield* this.listPendingInputs(input.threadId);
      const awaited = new Set(pending.flatMap(({ attachmentIds }) => attachmentIds));
      for (const upload of uploads) {
        const isComplete = upload.state === "ready";
        if (isComplete ? input.turnId || this.isFileUsed(upload, input.id) : awaited.has(upload.id))
          continue;
        const released: NativeUploadRecord = isComplete
          ? { ...upload, published: false }
          : { ...upload, state: "canceled", revision: upload.revision + 1 };
        this.writeRecord(upload.id, { kind: "upload", value: released }, upload.threadId);
      }
      return Result.ok(undefined);
    }, this);
  }

  /**
   * Whether anything but this input refers to the file. In its own thread any record can, for
   * example with a link in a text. In another thread an input or a deferred send has to bring it in,
   * and its row comes after that of the file.
   * Inputs that a user took out of the queue show it nowhere.
   */
  private isFileUsed(upload: NativeUploadRecord, exceptInputId = ""): boolean {
    const removed =
      "kind='input' AND json_extract(data_json,'$.value.state')='canceled' AND json_extract(data_json,'$.value.turnId') IS NULL";
    const refers = `id!=$input AND instr(data_json,$upload)>0 AND NOT (${removed})`;
    return (
      this.db
        .query<{ id: string }, { $thread: string; $input: string; $upload: string }>(
          `SELECT id FROM native_records WHERE thread_id=$thread AND kind NOT IN ('upload','command','replay') AND ${refers}
           UNION ALL SELECT id FROM native_records WHERE rowid>(SELECT rowid FROM native_records WHERE kind='upload' AND id=$upload) AND +kind IN ('input','send-group') AND ${refers} LIMIT 1`,
        )
        .get({ $thread: upload.threadId, $input: exceptInputId, $upload: upload.id }) !== null
    );
  }

  private cancelUnusedUploads(threadId: string): NativeStoreResult<void> {
    return Result.gen(function* () {
      const uploads = yield* this.readRows(
        "SELECT * FROM native_records WHERE kind='upload' AND thread_id=? AND json_extract(data_json,'$.value.state') IN ('pending','failed')",
        [threadId],
      );
      const inputs = yield* this.readRows(
        "SELECT * FROM native_records INDEXED BY native_pending_inputs WHERE kind='input' AND thread_id=? AND json_extract(data_json,'$.value.state') IN ('uploading','queued','admitted') AND json_extract(data_json,'$.value.completedAt') IS NULL",
        [threadId],
      );
      for (const record of uploads) {
        if (record.kind !== "upload") continue;
        const referenced = inputs.some(
          (input) => input.kind === "input" && input.value.attachmentIds.includes(record.value.id),
        );
        if (referenced) continue;
        this.writeRecord(
          record.value.id,
          {
            kind: "upload",
            value: { ...record.value, state: "canceled", revision: record.value.revision + 1 },
          },
          threadId,
        );
      }
      return Result.ok(undefined);
    }, this);
  }

  listProjectedMessageLinks(requestId: string): NativeStoreResult<NativeMessageLink[]> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const inputs = yield* this.readRows(
          `SELECT i.* FROM native_records i JOIN native_records t ON t.kind='thread' AND t.id=i.thread_id
         WHERE i.kind='input' AND json_extract(i.data_json,'$.value.mode')!='steer'
         AND json_extract(t.data_json,'$.value.deleted')=0
         AND json_extract(i.data_json,'$.value.requestId')=?`,
          [requestId],
        );
        const links: NativeMessageLink[] = [];
        for (const input of inputs) {
          if (input.kind !== "input" || !input.value.turnId) continue;
          const turn = yield* this.readRecord("turn", input.value.turnId);
          if (turn?.kind !== "turn") continue;
          links.push({
            requestId: input.value.requestId,
            threadId: input.value.threadId,
            messageIds: linkableMessageIds(turn.value),
          });
        }
        const groups = yield* this.readRows(
          "SELECT * FROM native_records WHERE kind='send-group' AND json_extract(data_json,'$.value.delivered')=1 AND (json_extract(data_json,'$.value.requestId')=? OR json_extract(data_json,'$.value.transcriptRequestId')=?)",
          [requestId, requestId],
        );
        for (const group of groups) {
          if (group.kind === "send-group") links.push(this.sendGroupLink(group.value));
        }
        return Result.ok(links);
      }, this),
    );
  }

  /** The links of all delivered deferred sends. Each row decodes on its own, so a bad one stays isolated. */
  listDeferredSendLinks(): NativeStoreResult<
    { id: string; link: NativeStoreResult<NativeMessageLink> }[]
  > {
    return nativeStoreTransaction(this.db, () => {
      const rows = this.db
        .query<{ id: string }, []>(
          "SELECT id FROM native_records WHERE kind='send-group' AND json_extract(data_json,'$.value.delivered')=1 ORDER BY thread_id,position",
        )
        .all();
      return Result.ok(
        rows.map(({ id }) => ({
          id,
          link: this.readRecord("send-group", id).andThen((group) =>
            group?.kind === "send-group"
              ? Result.ok(this.sendGroupLink(group.value))
              : Result.err(nativeFailure("invalid", "Deferred send has another record kind")),
          ),
        })),
      );
    });
  }

  /** A group keeps the IDs of messages that were deleted or rewound after their delivery. */
  private sendGroupLink(group: NativeSendGroup): NativeMessageLink {
    const present = this.db.query<{ id: string }, [string, string]>(
      "SELECT r.id FROM native_records r, json_each(r.data_json,'$.value.messages') m WHERE r.kind='turn' AND r.id=? AND json_extract(m.value,'$.id')=r.id AND r.thread_id=?",
    );
    return {
      requestId: group.transcriptRequestId ?? group.requestId,
      threadId: group.threadId,
      messageIds: group.messages
        .map((entry) => entry.message.id)
        .filter((id) => present.get(id, group.threadId) !== null),
    };
  }

  hasCanonicalRequest(threadId: string, requestId: string): NativeStoreResult<boolean> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.readThreadRecord(threadId);
        if (thread.deleted) return Result.ok(false);
        const [input] = yield* this.readRows(
          `SELECT i.* FROM native_records i WHERE ${canonicalInput} AND json_extract(i.data_json,'$.value.requestId')=? LIMIT 1`,
          [threadId, requestId],
        );
        return Result.ok(input?.kind === "input" && input.value.requestId === requestId);
      }, this),
    );
  }

  listCanonicalRequestIds(threadId: string): NativeStoreResult<string[]> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.readThreadRecord(threadId);
        if (thread.deleted) return Result.ok([]);
        const records = yield* this.readRows(
          `SELECT i.* FROM native_records i WHERE ${canonicalInput} ORDER BY i.position`,
          [threadId],
        );
        return Result.ok(
          records.flatMap((record) => (record.kind === "input" ? [record.value.requestId] : [])),
        );
      }, this),
    );
  }

  listExpiredThreadIds(cutoff: number, limit = 100): NativeStoreResult<string[]> {
    return nativeStoreTransaction(this.db, () =>
      this.readRows(
        "SELECT * FROM native_records WHERE kind='thread' AND json_extract(data_json,'$.value.kind') IS NULL AND updated_at<? AND json_extract(data_json,'$.value.deleted')=0 AND json_extract(data_json,'$.value.activeRunId') IS NULL AND json_extract(data_json,'$.value.mutationPending')=0 ORDER BY updated_at,id LIMIT ?",
        [cutoff, Math.max(1, Math.min(limit, 100))],
      ).map((records) =>
        records.flatMap((record) => (record.kind === "thread" ? [record.value.id] : [])),
      ),
    );
  }

  listDirectThreadIds(): NativeStoreResult<string[]> {
    return nativeStoreTransaction(this.db, () =>
      Result.ok(
        this.db
          .query<{ id: string }, []>(
            "SELECT id FROM native_records WHERE kind='thread' AND json_extract(data_json,'$.value.kind')='dm'",
          )
          .all()
          .map(({ id }) => id),
      ),
    );
  }

  listInputReceipts(
    actorId: string,
    threadId: string,
    options: { afterRevision?: number } = {},
  ): NativeStoreResult<NativeInputReceipt[]> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.authorizeThread(actorId, threadId);
        if (options.afterRevision === undefined) {
          const pending = yield* this.listPendingInputs(threadId);
          return Result.ok(pending.map(inputReceipt));
        }
        const records = yield* this.readRows(
          "SELECT i.* FROM native_records i WHERE i.kind='input' AND i.id IN (SELECT c.record_id FROM native_changes c WHERE c.thread_id=? AND c.kind='input' AND c.revision>?) ORDER BY i.position",
          [threadId, options.afterRevision],
        );
        return Result.ok(
          records.flatMap((record) =>
            record.kind === "input" ? [inputReceipt(record.value)] : [],
          ),
        );
      }, this),
    );
  }

  /** A stop and the output of the run can each have ended the turn in another way than its request. */
  private correctTurnEnd(
    input: NativeInputRecord,
    outcome: RequestOutcome,
  ): NativeStoreResult<void> {
    return Result.gen(function* () {
      if (input.mode === "steer" || !input.turnId) return Result.ok(undefined);
      const record = yield* this.readRecord("turn", input.turnId);
      if (record?.kind !== "turn") return Result.ok(undefined);
      const { turnId, position, startedAt, settledAt } = record.value;
      const state = TURN_ENDS[outcome];
      if (!hasTurnEnded(record.value) || record.value.state === state) return Result.ok(undefined);
      this.writeRecord(
        turnId,
        { ...record, value: { ...record.value, state } },
        input.threadId,
        position,
      );
      const thread = yield* this.getThreadRecord(input.threadId);
      this.bump(thread, "turn", turnId, [
        { kind: "turn-state", turnId, position, state, startedAt, settledAt },
      ]);
      return Result.ok(undefined);
    }, this);
  }

  private terminalInputProjection(
    input: NativeInputRecord,
    state: NativeInputRecord["state"],
  ): NativeStoreResult<LiveUpdate["changes"]> {
    return Result.gen(function* () {
      if ((state !== "canceled" && state !== "failed") || input.mode === "steer" || !input.turnId)
        return Result.ok([]);
      const record = yield* this.readRecord("turn", input.turnId);
      if (record?.kind !== "turn" || hasTurnEnded(record.value)) return Result.ok([]);
      const settledAt = this.now();
      const changes: LiveUpdate["changes"] = [
        {
          kind: "turn-state",
          turnId: input.turnId,
          position: record.value.position,
          state,
          runId: record.value.runId,
          startedAt: record.value.startedAt,
          settledAt,
        },
      ];
      const messages = record.value.messages.map((message) => {
        if (message.id !== input.messageId) return message;
        return {
          ...message,
          parts: message.parts.map((part, partIndex) => {
            if (part.type !== "data-resource" || part.data.state !== "pending") return part;
            const next = { ...part, data: { ...part.data, state } };
            changes.push({
              kind: "set-part",
              turnId: record.value.turnId,
              position: record.value.position,
              messageId: message.id,
              partIndex,
              part: next,
            });
            return next;
          }),
        };
      });
      this.writeRecord(
        input.turnId,
        { ...record, value: { ...record.value, messages, state, settledAt } },
        input.threadId,
        record.value.position,
      );
      return Result.ok(changes);
    }, this);
  }

  lookupInputReceipt(
    actorId: string,
    input: NativeInput,
  ): NativeStoreResult<NativeInputReceipt | null> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.authorizeThread(actorId, input.threadId, true);
        return this.findInputReceipt(actorId, input);
      }, this),
    );
  }

  private findInputReceipt(
    actorId: string,
    input: NativeInput,
  ): NativeStoreResult<NativeInputReceipt | null> {
    return Result.gen(function* () {
      const receipt = yield* this.readRecord("command", commandKey(actorId, input.commandId));
      if (receipt?.kind !== "command") return Result.ok(null);
      // Earlier builds counted every field of the input.
      const known = [inputPayload(input), { operation: "input", ...input }].map(fingerprint);
      if (!known.includes(receipt.value.fingerprint))
        return Result.err(
          nativeFailure("conflict", "Command ID was already used with different content"),
        );
      if (!receipt.value.result.inputId)
        return Result.err(nativeFailure("invalid", "Input receipt is incomplete"));
      return this.getInput(receipt.value.result.inputId).map(inputReceipt);
    }, this);
  }

  private cleanupDeletedThread(thread: NativeThreadRecord): NativeStoreResult<NativeThreadRecord> {
    return Result.gen(function* () {
      const inputs = yield* this.readRows(
        "SELECT * FROM native_records WHERE kind='input' AND thread_id=?",
        [thread.id],
      );
      for (const record of inputs) {
        if (record.kind !== "input") continue;
        this.writeRecord(
          record.value.id,
          {
            kind: "input",
            value: {
              ...record.value,
              text: "",
              attachmentIds: [],
              skillIds: [],
              command: undefined,
              resolvedModelRequest: undefined,
              modelId: undefined,
              state: "canceled",
            },
          },
          thread.id,
          record.value.position,
        );
      }
      const commands = yield* this.readRows(
        "SELECT * FROM native_records WHERE kind='command' AND thread_id=?",
        [thread.id],
      );
      for (const record of commands) {
        if (record.kind !== "command") continue;
        this.writeRecord(
          commandKey(record.value.actorId, record.value.id),
          {
            kind: "command",
            value: { ...record.value, result: { ...record.value.result, text: undefined } },
          },
          thread.id,
        );
      }
      this.db
        .query(
          "DELETE FROM native_records WHERE thread_id=? AND kind IN ('turn','upload','path','message','html-preview')",
        )
        .run(thread.id);
      this.db.query("DELETE FROM native_changes WHERE thread_id=?").run(thread.id);
      this.db.query("DELETE FROM native_grants WHERE thread_id=?").run(thread.id);
      this.db.query("DELETE FROM native_projection_receipts WHERE thread_id=?").run(thread.id);
      return Result.ok({ ...thread, title: "Deleted thread", modelId: undefined });
    }, this);
  }

  private cleanupAgentStreams(thread: NativeThreadRecord): NativeStoreResult<void> {
    return Result.gen(function* () {
      const canonical = new Set(yield* this.listCanonicalRequestIds(thread.id));
      const records = yield* this.readRows(
        "SELECT * FROM native_records WHERE kind='agent-stream' AND thread_id=?",
        [thread.id],
      );
      for (const record of records) {
        if (record.kind !== "agent-stream" || canonical.has(record.value.parentRequestId)) continue;
        const id = record.value.id;
        const discarded = thread.deleted ? [] : yield* this.agentStreamTurns(record.value);
        this.db.query("DELETE FROM native_records WHERE thread_id=?").run(id);
        for (const turn of discarded) yield* this.releaseLinkedFiles(turn.projection);
        this.writeRecord(
          id,
          {
            kind: "agent-stream",
            value: {
              ...record.value,
              deleted: true,
              title: "Unavailable",
              state: "canceled",
              attemptId: undefined,
              previousAttemptId: undefined,
              projectedRun: undefined,
            },
          },
          thread.id,
        );
        this.db.query("DELETE FROM native_changes WHERE thread_id=?").run(id);
        this.db.query("DELETE FROM native_projection_receipts WHERE thread_id=?").run(id);
        this.notify(id);
      }
      return Result.ok(undefined);
    }, this);
  }
}

/**
 * A subagent stream's messages grouped by exchange. A prompt opens one; steers and the
 * consecutive user messages of a chunked prompt stay in the exchange they join.
 */
function streamExchanges(messages: readonly DisplayMessage[]): DisplayMessage[][] {
  const exchanges: DisplayMessage[][] = [];
  for (const [index, message] of messages.entries()) {
    const opens =
      index === 0 ||
      (message.role === "user" &&
        message.metadata?.inputMode !== "steer" &&
        messages[index - 1]?.role !== "user");
    if (opens) exchanges.push([message]);
    else exchanges.at(-1)?.push(message);
  }
  return exchanges;
}

function scheduleCardMessage(input: NativeInputRecord, card: ScheduledRunCard): DisplayMessage {
  return {
    id: input.messageId,
    role: "system",
    metadata: { createdAt: input.createdAt },
    parts: [{ type: "data-schedule", id: input.messageId, data: card }],
  };
}

/** The card waits for the first output, so that a run with nothing to say leaves no trace. */
function withScheduleCard<
  Projected extends { slot: ReadyTurnSlot; changes: LiveUpdate["changes"] },
>(projected: Projected, input: NativeInputRecord, card: ScheduledRunCard): Projected {
  const message = scheduleCardMessage(input, card);
  const { slot } = projected;
  return {
    ...projected,
    slot: { ...slot, messages: [message, ...slot.messages] },
    changes: [
      { kind: "append-message", turnId: slot.turnId, position: slot.position, message },
      ...projected.changes,
    ],
  };
}

function updateEditedMessageProjection(
  projection: NativeOutputProjectionState | undefined,
  messageId: string,
  previous: DisplayMessage | undefined,
  next: DisplayMessage | null,
): NativeOutputProjectionState | undefined {
  if (!projection || !previous) return projection;
  if (!next)
    return {
      ...projection,
      messages: projection.messages.filter((entry) => entry.messageId !== messageId),
    };
  const text = messageText(next);
  return {
    ...projection,
    messages: projection.messages.map((entry) => {
      if (entry.messageId !== messageId) return entry;
      return {
        ...entry,
        ...(entry.linkedUploads
          ? { linkedUploads: entry.linkedUploads.filter(({ id }) => text.includes(id)) }
          : {}),
        parts: entry.parts.map((part) => {
          if (part.kind !== "text" || !part.segments) return part;
          const prevPart = previous.parts[part.partIndex];
          const nextPart = next.parts[part.partIndex];
          if (
            prevPart?.type === "text" &&
            nextPart?.type === "text" &&
            prevPart.text === nextPart.text
          )
            return part;
          const { segments: _segments, ...withoutSegments } = part;
          return withoutSegments;
        }),
      };
    }),
  };
}

function messageText(message: DisplayMessage) {
  const blocks: string[] = [];
  let previousWasText = false;
  for (const part of message.parts) {
    if (part.type === "text") {
      if (previousWasText) blocks[blocks.length - 1] += part.text;
      else blocks.push(part.text);
      previousWasText = true;
      continue;
    }
    previousWasText = false;
  }
  return blocks.join("\n");
}

function finalAssistantText(messages: readonly DisplayMessage[]) {
  const hasText = (message: DisplayMessage) =>
    message.role === "assistant" &&
    message.parts.some((part) => part.type === "text" && part.text.trim());
  const message =
    messages.findLast((message) => message.metadata?.phase === "final" && hasText(message)) ??
    messages.findLast((message) => message.metadata?.phase === undefined && hasText(message));
  return message ? messageText(message) : "";
}

export function jsonBytes(value: object): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function mayFitWindow(messages: DisplayMessage[]) {
  if (messages.length > WINDOW_TURN_MESSAGES + 1) return false;
  // JSON takes at least one byte per UTF-16 code unit. Avoid serializing a long answer in full
  // when its text alone already exceeds the window.
  let characters = 0;
  for (const message of messages) {
    if (message.parts.length > 128) return false;
    for (const part of message.parts) {
      if (part.type !== "text") continue;
      characters += part.text.length;
      if (characters >= WINDOW_BYTES) return false;
    }
  }
  return true;
}

function firstMissingPart(messages: DisplayMessage[], selected: DisplayMessage[]) {
  for (const [index, message] of messages.entries()) {
    const shown = selected[index];
    if (shown?.metadata?.position !== index) return `p_${index}_0`;
    if (shown.parts.length < message.parts.length) return `p_${index}_${shown.parts.length}`;
  }
  return undefined;
}

function mergeTextAppends(changes: LiveUpdate["changes"]): LiveUpdate["changes"] {
  if (changes.length < 2) return changes;
  const merged: LiveUpdate["changes"] = [];
  for (const change of changes) {
    const previous = merged.at(-1);
    if (
      change.kind === "append-text" &&
      previous?.kind === "append-text" &&
      previous.turnId === change.turnId &&
      previous.position === change.position &&
      previous.messageId === change.messageId &&
      previous.partIndex === change.partIndex &&
      previous.text.length + change.text.length <= MAX_REPLAY_TEXT_LENGTH
    ) {
      merged[merged.length - 1] = { ...previous, text: previous.text + change.text };
      continue;
    }
    merged.push(change);
  }
  return merged;
}

function isBoundedReplayChange(change: LiveUpdate["changes"][number]): boolean {
  if (change.kind === "append-message") return change.message.parts.length <= 128;
  if (change.kind !== "insert") return true;
  return (
    change.slot.messages.length <= 128 &&
    change.slot.messages.every((message) => message.parts.length <= 128)
  );
}
