import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import SuperJSON from "superjson";

import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { Panic, Result, type Result as ResultType } from "better-result";
import {
  buildCoreLineageManifestV2 as buildCoreLineageManifestResultV2,
  computeCoreLineagePrefixDigestV2,
  type BusMessageV2,
  type CoreLineageAtomV2,
  type CoreLineageManifestV2,
  type CoreRequestAliasV2,
  type StoredMessageV1,
} from "@stanley2058/lilac-event-bus";
import {
  BlobAdapterFailure,
  BlobDeleteFailed,
  createMemoryBlobStore,
} from "@stanley2058/lilac-blob-storage";
import type { RetentionLimit } from "@stanley2058/lilac-utils";

import type { ResourceId } from "../../src/resource/contracts";
import { migratedTranscriptDb } from "../helpers/migrated-native-dbs";
import {
  CORE_SURFACE_PROJECTION_FORMAT_VERSION,
  computeCorePrimaryClaudeTerminalHead as computeCorePrimaryClaudeTerminalHeadResult,
  CoreOwnedBlobIntegrityError,
  type CoreStoredLineageManifestV2,
  type CoreClaudeAttemptMutationError,
  type CoreClaudeBindingReadError,
  SqliteTranscriptStore,
  TranscriptStoreSqliteDriverFailure,
} from "../../src/transcript/transcript-store";
import {
  hashCanonicalStoredMessagesV2 as hashCanonicalStoredMessagesResultV2,
  normalizeStoredMessagesV1,
} from "../../src/transcript/transcript-persistence-codec";

function resultValue<T, E>(result: ResultType<T, E>): T {
  if (result.status === "error") throw result.error;
  return result.value;
}

function resultError<T, E>(result: ResultType<T, E>): E {
  if (result.status === "ok") throw new Error("expected Result error");
  return result.error;
}

function hashCanonicalStoredMessagesV2(messages: readonly StoredMessageV1[]) {
  return resultValue(hashCanonicalStoredMessagesResultV2(messages));
}

function computeCorePrimaryClaudeTerminalHead(
  input: Parameters<typeof computeCorePrimaryClaudeTerminalHeadResult>[0],
) {
  return resultValue(computeCorePrimaryClaudeTerminalHeadResult(input));
}

function attemptMutationValue<T>(result: ResultType<T, CoreClaudeAttemptMutationError>): T {
  if (result.status === "ok") return result.value;
  switch (result.error._tag) {
    case "CoreClaudeBindingCorrupt":
    case "TranscriptTransactionConflict":
    case "TranscriptStoreSqliteDriverFailure":
      throw result.error;
  }
}

function bindingValue<T>(result: ResultType<T, CoreClaudeBindingReadError>): T {
  if (result.status === "ok") return result.value;
  switch (result.error._tag) {
    case "CoreClaudeBindingCorrupt":
    case "TranscriptStoreSqliteDriverFailure":
      throw result.error;
  }
}

function getNamedBinding(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["getCoreNamedClaudeSessionBinding"]>[0],
) {
  return bindingValue(store.getCoreNamedClaudeSessionBinding(input));
}

function getPrimaryBinding(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["getCorePrimaryClaudeSessionBinding"]>[0],
) {
  return bindingValue(store.getCorePrimaryClaudeSessionBinding(input));
}

function promoteNamedBinding(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["promoteCoreNamedClaudeSessionBinding"]>[0],
) {
  return attemptMutationValue(store.promoteCoreNamedClaudeSessionBinding(input));
}

function promotePrimaryBinding(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["promoteCorePrimaryClaudeSessionBinding"]>[0],
) {
  return attemptMutationValue(store.promoteCorePrimaryClaudeSessionBinding(input));
}

function reserveNamedAttempt(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["reserveCoreNamedClaudeSessionAttempt"]>[0],
) {
  return attemptMutationValue(store.reserveCoreNamedClaudeSessionAttempt(input));
}

function recordNamedAttemptOutcome(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["recordCoreNamedClaudeSessionAttemptOutcome"]>[0],
) {
  return attemptMutationValue(store.recordCoreNamedClaudeSessionAttemptOutcome(input));
}

function reservePrimaryAttempt(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["reserveCorePrimaryClaudeSessionAttempt"]>[0],
) {
  return attemptMutationValue(store.reserveCorePrimaryClaudeSessionAttempt(input));
}

function recordPrimaryAttemptOutcome(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["recordCorePrimaryClaudeSessionAttemptOutcome"]>[0],
) {
  return attemptMutationValue(store.recordCorePrimaryClaudeSessionAttemptOutcome(input));
}

function buildCoreLineageManifestV2(...args: Parameters<typeof buildCoreLineageManifestResultV2>) {
  return resultValue(buildCoreLineageManifestResultV2(...args));
}

function getRequestTranscript(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["getRequestTranscript"]>[0],
) {
  return resultValue(store.getRequestTranscript(input));
}

function getTranscriptBySurfaceMessage(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["getTranscriptBySurfaceMessage"]>[0],
) {
  return resultValue(store.getTranscriptBySurfaceMessage(input));
}

function getLatestTranscriptBySession(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["getLatestTranscriptBySession"]>[0],
) {
  return resultValue(store.getLatestTranscriptBySession(input));
}

function getLatestCompleteNamedTranscript(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["getLatestCompleteNamedTranscript"]>[0],
) {
  return resultValue(store.getLatestCompleteNamedTranscript(input));
}

function getCoreSurfaceProjection(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["getCoreSurfaceProjection"]>[0],
) {
  return resultValue(store.getCoreSurfaceProjection(input));
}

function admitCoreSurfaceProjection(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["admitCoreSurfaceProjection"]>[0],
) {
  return resultValue(store.admitCoreSurfaceProjection(input));
}

function getCoreRequestAtomMetadata(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["getCoreRequestAtomMetadata"]>[0],
) {
  return resultValue(store.getCoreRequestAtomMetadata(input));
}

function putCoreOwnedBlob(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["putCoreOwnedBlob"]>[0],
) {
  return resultValue(store.putCoreOwnedBlob(input));
}

function durableBlob(value: string, objectId: string) {
  const bytes = new TextEncoder().encode(value);
  return {
    version: 1 as const,
    objectId: `b1_${createHash("sha256").update(objectId).digest("hex").slice(0, 32)}`,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.byteLength,
  };
}

function getCoreOwnedBlob(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["getCoreOwnedBlob"]>[0],
) {
  return resultValue(store.getCoreOwnedBlob(input));
}

function getCoreRetentionDiagnostics(store: SqliteTranscriptStore) {
  return resultValue(store.getCoreRetentionDiagnostics());
}

function getCorePrimaryLineageManifest(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["getCorePrimaryLineageManifest"]>[0],
) {
  return resultValue(store.getCorePrimaryLineageManifest(input));
}

function unlinkSurfaceMessage(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["unlinkSurfaceMessage"]>[0],
) {
  return resultValue(store.unlinkSurfaceMessage(input));
}

function deleteUnlinkedCheckpointCandidate(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["deleteUnlinkedCheckpointCandidate"]>[0],
) {
  return resultValue(store.deleteUnlinkedCheckpointCandidate(input));
}

function validateCorePrimaryLineageReferences(
  store: SqliteTranscriptStore,
  input: Parameters<SqliteTranscriptStore["validateCorePrimaryLineageReferences"]>[0],
) {
  return resultValue(store.validateCorePrimaryLineageReferences(input));
}

function manifestFor(
  atoms: readonly CoreLineageAtomV2[],
  canonicalMessages: readonly StoredMessageV1[],
  requestAliases?: readonly CoreRequestAliasV2[],
): CoreStoredLineageManifestV2 {
  return {
    state: "complete",
    lineageVersion: 2,
    currentCanonicalStart: 0,
    segments: [
      {
        atoms: [...atoms],
        canonicalMessages: [...canonicalMessages],
        ...(requestAliases ? { requestSource: { aliases: [...requestAliases] } } : {}),
        canonicalStart: 0,
        canonicalEnd: canonicalMessages.length,
        cumulativeAtomCount: atoms.length,
        cumulativePrefixDigest: computeCoreLineagePrefixDigestV2(atoms),
      },
    ],
  };
}

function syntheticManifestSegment(
  messages: readonly StoredMessageV1[],
  source = "transcript-store-test",
) {
  return {
    atoms: [
      {
        kind: "synthetic" as const,
        source,
        messageDigest: hashCanonicalStoredMessagesV2(messages).hash,
      },
    ],
    canonicalMessages: messages,
  };
}

type SaveTranscriptInput = Parameters<SqliteTranscriptStore["saveRequestTranscript"]>[0];
type StoreOptions =
  ConstructorParameters<typeof SqliteTranscriptStore> extends [string, ...infer Options]
    ? Options
    : never;

/** A transcript database in its own directory. Disposal closes what it opened, newest first. */
async function temporaryTranscripts() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-transcripts-"));
  const dbPath = path.join(dir, "transcripts.db");
  const opened: Array<{ close(): void }> = [];
  return {
    openStore(...options: StoreOptions) {
      const store = new SqliteTranscriptStore(migratedTranscriptDb(dbPath), ...options);
      opened.push(store);
      return store;
    },
    openRaw() {
      const raw = new Database(dbPath);
      opened.push(raw);
      return raw;
    },
    runRaw(...statement: Parameters<Database["run"]>) {
      const raw = new Database(dbPath);
      try {
        raw.run(...statement);
      } finally {
        raw.close();
      }
    },
    async [Symbol.asyncDispose]() {
      for (const handle of opened.toReversed()) handle.close();
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

async function uploadDurableBlob(text: string) {
  const blobStore = resultValue(await createMemoryBlobStore());
  const upload = resultValue(
    await blobStore.startUpload({
      source: new TextEncoder().encode(text),
      retention: { kind: "durable" },
    }),
  );
  const blob = resultValue(await upload.completion);
  return {
    blobStore,
    blob,
    async [Symbol.asyncDispose]() {
      resultValue(await blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
    },
  };
}

const UNVERSIONED_COLUMNS_SQL = `
  request_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  request_client TEXT NOT NULL,
  created_ts INTEGER NOT NULL,
  updated_ts INTEGER NOT NULL,
  model_label TEXT,
  final_text TEXT,
  messages_json TEXT NOT NULL`;

const UNVERSIONED_SCHEMA_SQL = `CREATE TABLE request_transcripts (${UNVERSIONED_COLUMNS_SQL})`;

const SCHEMA_V1_SQL = `
  CREATE TABLE transcript_schema_migrations (
    version INTEGER PRIMARY KEY, applied_ts INTEGER NOT NULL
  );
  INSERT INTO transcript_schema_migrations VALUES (1, 1);
  CREATE TABLE request_transcripts (${UNVERSIONED_COLUMNS_SQL},
    context_meta_json TEXT,
    provider_state_json TEXT,
    stable_named_request_client TEXT
  );
`;

const DROP_SCHEMA_11_OBJECTS_SQL = `
  DROP TRIGGER delete_transcript_surface_aliases;
  DROP INDEX IF EXISTS idx_surface_message_to_request_deleted;
  ALTER TABLE surface_message_to_request DROP COLUMN deleted_ts;
  ALTER TABLE core_resources DROP COLUMN image_preview_json;
  DROP TABLE discord_skipped_replies;
  DROP TABLE core_native_transcript_refs;
  DROP TABLE core_native_resource_refs;
`;

const compactionMeta = { type: "compaction", formatVersion: 1 } as const;

const sessionScope = {
  requestClient: "discord",
  surfaceId: "discord:session",
  sessionId: "session",
} as const;

const claudeProviderState = {
  lastFamily: "claude-code",
  containsCrossFamilyTurns: false,
} as const;

const sonnetNativeSession = {
  nativeCwd: "/workspace",
  nativeLastModified: 10,
  nativeContextTokens: 100,
  nativeContextMaxTokens: 1_000,
  lastModelSpecifier: "claude-code/sonnet",
  lastReasoning: "medium",
};

const opusNativeSession = {
  nativeCwd: "/workspace",
  nativeLastModified: 20,
  nativeContextTokens: 200,
  nativeContextMaxTokens: 1_000,
  lastModelSpecifier: "claude-code/opus",
  lastReasoning: "high",
};

function assistantReply(content: string) {
  return [{ role: "assistant", content }] satisfies StoredMessageV1[];
}

/** Saves for the discord client unless `extra` names another one. */
function saveTranscript(
  store: SqliteTranscriptStore,
  requestId: string,
  sessionId: string,
  messages: readonly StoredMessageV1[],
  extra: Partial<Omit<SaveTranscriptInput, "requestId" | "sessionId" | "messages">> = {},
) {
  return store.saveRequestTranscript({
    requestId,
    sessionId,
    requestClient: "discord",
    messages,
    ...extra,
  });
}

function discordRef(channelId: string, messageId: string) {
  return { platform: "discord", channelId, messageId } as const;
}

function linkDiscordOutputs(
  store: SqliteTranscriptStore,
  requestId: string,
  channelId: string,
  ...messageIds: [string, ...string[]]
) {
  const created = messageIds.map((messageId) => discordRef(channelId, messageId));
  store.linkSurfaceMessagesToRequest({ requestId, created, last: created.at(-1)! });
}

function discordProjectionKey(surfaceId: string, sessionId: string, messageId: string) {
  return {
    requestClient: "discord",
    surfaceId,
    sessionId,
    messageId,
    projectionFormatVersion: CORE_SURFACE_PROJECTION_FORMAT_VERSION,
  } as const;
}

function claudeOwner(lilacSessionId: string) {
  return { providerId: "claude-code", requestClient: "discord", lilacSessionId } as const;
}

function claudeAttempt(lilacSessionId: string, requestId: string, attemptIndex = 0) {
  return { ...claudeOwner(lilacSessionId), requestId, attemptIndex };
}

/** A reservation for a new candidate that forks no existing session. */
function claudeReservation(lilacSessionId: string, requestId: string, attemptIndex = 0) {
  return {
    ...claudeAttempt(lilacSessionId, requestId, attemptIndex),
    executionScopeHashVersion: 1 as const,
    executionScopeHash: "scope",
    candidateSessionId: crypto.randomUUID(),
    sourceSessionId: null,
    expectedBindingRevision: null,
  };
}

function namedPublication(
  lilacSessionId: string,
  requestId: string,
  terminal: readonly StoredMessageV1[],
) {
  return {
    ...claudeAttempt(lilacSessionId, requestId),
    terminalRequestId: requestId,
    terminalCanonicalHeadHash: hashCanonicalStoredMessagesV2(terminal).hash,
    terminalCanonicalMessageCount: terminal.length,
    providerState: claudeProviderState,
    ...sonnetNativeSession,
  };
}

/** Reserves the first attempt and saves its transcript. The caller publishes the result. */
function preparePrimaryPublication(
  store: SqliteTranscriptStore,
  input: {
    sessionId: string;
    requestId: string;
    manifest: ReturnType<typeof buildCoreLineageManifestV2>;
    messages: readonly StoredMessageV1[];
    source?: { sourceSessionId: string | null; expectedBindingRevision: number | null };
  },
) {
  const { sessionId, requestId, manifest, messages, source } = input;
  const reservation = { ...claudeReservation(sessionId, requestId), ...source };
  reservePrimaryAttempt(store, reservation);
  saveTranscript(store, requestId, sessionId, messages, { corePrimaryLineage: manifest });
  const transcript = getRequestTranscript(store, { requestId });
  if (!transcript?.transcriptDigest) throw new Error(`terminal transcript missing: ${requestId}`);
  const head = computeCorePrimaryClaudeTerminalHead({
    manifest,
    requestId,
    transcriptDigest: transcript.transcriptDigest,
    responseMessageCount: messages.length,
    providerState: claudeProviderState,
  });
  const publication = {
    ...claudeAttempt(sessionId, requestId),
    terminalRequestId: requestId,
    terminalLineageVersion: 2 as const,
    terminalAtomCount: head.atomCount,
    terminalPrefixDigest: head.prefixDigest,
    terminalCanonicalMessageCount: head.canonicalMessageCount,
    providerState: claudeProviderState,
    ...sonnetNativeSession,
  };
  return { candidateSessionId: reservation.candidateSessionId, head, publication };
}

function seedPrimaryBinding(store: SqliteTranscriptStore, requestId: string, sessionId: string) {
  const inputMessages = [
    { role: "user", content: `input:${requestId}` },
  ] satisfies StoredMessageV1[];
  const manifest = buildCoreLineageManifestV2([syntheticManifestSegment(inputMessages)]);
  const responseMessages = assistantReply(`response:${requestId}`);
  const { publication } = preparePrimaryPublication(store, {
    sessionId,
    requestId,
    manifest,
    messages: responseMessages,
  });
  store.publishCorePrimaryClaudeSuccess(publication);
  expect(promotePrimaryBinding(store, claudeAttempt(sessionId, requestId))).toBe(true);
  const binding = getPrimaryBinding(store, claudeOwner(sessionId));
  if (!binding) throw new Error("seed primary binding missing");
  return { binding, canonicalMessages: [...inputMessages, ...responseMessages], manifest };
}

function prepareNamedBindingPromotion(
  store: SqliteTranscriptStore,
  requestId: string,
  sessionId: string,
) {
  const messages = [
    { role: "user", content: `input:${requestId}` },
    { role: "assistant", content: `response:${requestId}` },
  ] satisfies StoredMessageV1[];
  reserveNamedAttempt(store, claudeReservation(sessionId, requestId));
  resultValue(saveTranscript(store, requestId, sessionId, messages, { requestClient: "unknown" }));
  resultValue(
    store.publishCoreNamedClaudeSuccess(namedPublication(sessionId, requestId, messages)),
  );
  return claudeAttempt(sessionId, requestId);
}

function checkpointSegment(requestId: string, messages: readonly StoredMessageV1[]) {
  return {
    atoms: [
      {
        kind: "checkpoint" as const,
        requestId,
        transcriptDigest: hashCanonicalStoredMessagesV2(messages).hash,
      },
    ],
    canonicalMessages: messages,
  };
}

function seedNamedBinding(store: SqliteTranscriptStore, requestId: string, sessionId: string) {
  expect(
    promoteNamedBinding(store, prepareNamedBindingPromotion(store, requestId, sessionId)),
  ).toBe(true);
}

function expectCorruptBinding<T>(
  result: ResultType<T, CoreClaudeBindingReadError | CoreClaudeAttemptMutationError>,
  bindingKind: "named" | "primary",
): void {
  expect(result.status).toBe("error");
  if (result.status === "ok") throw new Error("Expected corrupt binding failure");
  switch (result.error._tag) {
    case "CoreClaudeBindingCorrupt":
      expect(result.error.bindingKind).toBe(bindingKind);
      return;
    case "TranscriptTransactionConflict":
    case "TranscriptStoreSqliteDriverFailure":
      throw result.error;
  }
}

function expectFailure<T, E>(result: ResultType<T, E>, expected: Record<string, unknown>) {
  expect(result.status).toBe("error");
  expect(resultError(result)).toMatchObject(expected);
}

function expectRecoveryPanic(
  temp: Awaited<ReturnType<typeof temporaryTranscripts>>,
  expectedEvent: string,
  message: string,
) {
  const panic = new Panic({ message });
  let caught: unknown;
  try {
    temp.openStore((_level, event) => {
      expect(event).toBe(expectedEvent);
      throw panic;
    });
  } catch (cause) {
    caught = cause;
  }
  expect(caught).toBe(panic);
}

describe("SqliteTranscriptStore", () => {
  it("rejects inline base64 tool attachments from durable messages", () => {
    const hugeBase64 = "A".repeat(400_000);
    const messages = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "read_file",
            input: { path: "doc.pdf" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "read_file",
            output: {
              type: "content",
              value: [
                { type: "text", text: "Attached file from read_file" },
                {
                  type: "file",
                  mediaType: "application/pdf",
                  filename: "doc.pdf",
                  data: { type: "data", data: hugeBase64 },
                },
              ],
            },
          },
        ],
      },
      { role: "assistant", content: "a1" },
    ];

    expect(normalizeStoredMessagesV1(messages)).toBeNull();
  });

  it("roundtrips transcripts without mutating tool outputs", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const messages = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "bash",
            input: { command: "echo hi" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "bash",
            output: { type: "text", value: "x".repeat(60_000) },
          },
        ],
      },
      { role: "assistant", content: "a1" },
    ] satisfies StoredMessageV1[];
    const expected = structuredClone(messages);
    saveTranscript(store, "r1", "chan", messages, { finalText: "done", modelLabel: "test-model" });
    linkDiscordOutputs(store, "r1", "chan", "bot-1");

    const snapshot = getTranscriptBySurfaceMessage(store, discordRef("chan", "bot-1"));
    expect(snapshot?.requestId).toBe("r1");
    expect(snapshot?.messages).toEqual(expected);
  });

  it("omits explicit undefined tool fields before transcript persistence", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const messages = [
      {
        role: "assistant",
        providerOptions: undefined,
        content: [
          {
            type: "tool-call",
            toolCallId: "call-undefined",
            toolName: "inspect",
            input: { path: "note.txt" },
            providerOptions: undefined,
            providerExecuted: undefined,
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-undefined",
            toolName: "inspect",
            providerOptions: undefined,
            output: { type: "text", value: "done", providerOptions: undefined },
          },
        ],
      },
    ] satisfies StoredMessageV1[];
    resultValue(saveTranscript(store, "undefined-tool-fields", "chan", messages));

    const normalized = normalizeStoredMessagesV1(messages);
    if (!normalized) throw new Error("expected valid normalized stored messages");
    expect(getRequestTranscript(store, { requestId: "undefined-tool-fields" })?.messages).toEqual(
      normalized,
    );
  });

  it("keeps the first surface-to-request writer and treats same-request relinks as idempotent", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    for (const requestId of ["first", "second"]) {
      saveTranscript(store, requestId, "chan", assistantReply(requestId));
    }
    const ref = discordRef("chan", "output");
    linkDiscordOutputs(store, "first", "chan", "output");
    linkDiscordOutputs(store, "first", "chan", "output");
    linkDiscordOutputs(store, "second", "chan", "output");

    expect(getTranscriptBySurfaceMessage(store, ref)?.requestId).toBe("first");
  });

  it("lists discovery records for one surface channel", async () => {
    const store = new SqliteTranscriptStore(":memory:");
    for (const [requestId, channelId] of [
      ["in-channel", "chan-a"],
      ["other-channel", "chan-b"],
    ] as const) {
      saveTranscript(store, requestId, channelId, assistantReply(requestId), {
        finalText: requestId,
      });
      linkDiscordOutputs(store, requestId, channelId, `${requestId}-out`);
    }
    linkDiscordOutputs(store, "in-channel", "thread", "followup");

    const records = store.listDiscoveryRecordsInSurfaceChannel({
      platform: "discord",
      channelId: "chan-a",
    });

    expect(records.map((record) => record.requestId)).toEqual(["in-channel"]);
    expect(records[0]?.surfaceRefs.map((ref) => ref.channelId)).toEqual(["chan-a", "thread"]);
    expect(
      store.listDiscoveryRecordsInSurfaceChannel({ platform: "github", channelId: "chan-a" }),
    ).toEqual([]);
    store.close();
  });

  it("returns latest transcript by session", async () => {
    await using temp = await temporaryTranscripts();

    const store = temp.openStore();

    saveTranscript(store, "r1", "sub:s:1:r1", assistantReply("first"), {
      requestClient: "unknown",
      finalText: "first",
      modelLabel: "test-model",
    });

    // test-wait-justification: gives the second transcript a later wall-clock timestamp for latest ordering
    await new Promise((resolve) => setTimeout(resolve, 2));

    saveTranscript(store, "r2", "sub:s:1:r1", assistantReply("second"), {
      requestClient: "unknown",
      finalText: "second",
      modelLabel: "test-model",
    });

    const latest = getLatestTranscriptBySession(store, { sessionId: "sub:s:1:r1" });
    expect(latest).not.toBeNull();
    expect(latest?.requestId).toBe("r2");
    expect(latest?.finalText).toBe("second");
  });

  it("preserves stringified assistant tool-call inputs in current transcripts", async () => {
    await using temp = await temporaryTranscripts();

    const store = temp.openStore();

    temp.runRaw(
      `
      INSERT INTO request_transcripts (
        request_id, session_id, request_client, created_ts, updated_ts, model_label, final_text, messages_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        "r1",
        "chan",
        "discord",
        Date.now(),
        Date.now(),
        "test-model",
        null,
        SuperJSON.stringify([
          { role: "user", content: "hello" },
          {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                toolCallId: "call-1",
                toolName: "edit_file",
                input: '{"path":"note.txt","edits":[{"op":"replace","lines":["after install."]}}',
              },
            ],
          },
        ] satisfies StoredMessageV1[]),
      ],
    );

    const latest = getLatestTranscriptBySession(store, { sessionId: "chan" });
    expect(latest).not.toBeNull();

    const assistant = latest?.messages[1];
    expect(assistant?.role).toBe("assistant");
    if (!assistant || assistant.role !== "assistant" || !Array.isArray(assistant.content)) {
      throw new Error("expected assistant message");
    }

    const part = assistant.content[0];
    expect(part?.type).toBe("tool-call");
    if (!part || part.type !== "tool-call") {
      throw new Error("expected tool-call part");
    }

    expect(part.input).toBe(
      '{"path":"note.txt","edits":[{"op":"replace","lines":["after install."]}}',
    );
  });

  it("preserves duplicate tool results in current transcripts", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const failedEdit = (value: string) => ({
      role: "tool" as const,
      content: [
        {
          type: "tool-result" as const,
          toolCallId: "call-1",
          toolName: "edit_file",
          output: { type: "error-text" as const, value },
        },
      ],
    });
    const messages = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "edit_file",
            input: { path: "note.txt" },
          },
        ],
      },
      failedEdit("first"),
      failedEdit("second"),
    ] satisfies StoredMessageV1[];
    temp.runRaw(
      `
      INSERT INTO request_transcripts (
        request_id, session_id, request_client, created_ts, updated_ts, model_label, final_text, messages_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        "r1",
        "chan",
        "discord",
        Date.now(),
        Date.now(),
        "test-model",
        null,
        SuperJSON.stringify(messages),
      ],
    );

    expect(getLatestTranscriptBySession(store, { sessionId: "chan" })?.messages).toEqual(messages);
  });

  it("lists linked surface messages by request in creation order", async () => {
    await using temp = await temporaryTranscripts();

    const diagnostics: Array<{ recordId: string; field: string }> = [];
    const store = temp.openStore(undefined, (diagnostic) => {
      diagnostics.push({ recordId: diagnostic.recordId, field: diagnostic.field });
    });

    saveTranscript(store, "r1", "chan", assistantReply("first"), {
      requestClient: "unknown",
      finalText: "first",
      modelLabel: "test-model",
    });

    linkDiscordOutputs(store, "r1", "chan", "m1", "m2");

    const db = temp.openRaw();
    const insert = db.prepare(
      `INSERT INTO surface_message_to_request
         (platform, channel_id, message_id, request_id, created_ts)
       VALUES (?, ?, ?, ?, ?)`,
    );
    insert.run("slack", "slack-channel", "slack-message", "r1", 3);
    insert.run("future", "future-channel", "future-message", "r1", 4);
    insert.run("discord", "", "empty-channel", "r1", 5);
    db.close();

    expect(store.listSurfaceMessagesForRequest?.({ requestId: "r1" })).toEqual([
      { platform: "discord", channelId: "chan", messageId: "m1" },
      { platform: "discord", channelId: "chan", messageId: "m2" },
    ]);
    expect(diagnostics).toEqual([
      { recordId: "r1", field: "surface-message-link-row" },
      { recordId: "r1", field: "surface-message-link-row" },
    ]);
  });

  it("projects built-in transcript rows and diagnoses corrupt or unknown linked refs", async () => {
    await using temp = await temporaryTranscripts();
    const diagnostics: Array<{ recordId: string; field: string }> = [];
    const store = temp.openStore(undefined, (diagnostic) => {
      diagnostics.push({ recordId: diagnostic.recordId, field: diagnostic.field });
    });
    const saveLinked = (
      requestId: string,
      requestClient: "discord" | "github" | "slack",
      platform: "discord" | "github",
      finalText: string,
    ) => {
      saveTranscript(store, requestId, `${requestId}-session`, assistantReply(finalText), {
        requestClient,
        finalText,
      });
      const channelId = `${requestId}-channel`;
      const messageId = `${requestId}-message`;
      const ref =
        platform === "discord"
          ? { platform: "discord" as const, channelId, messageId }
          : { platform: "github" as const, channelId, messageId };
      store.linkSurfaceMessagesToRequest({
        requestId,
        created: [ref],
        last: ref,
      });
    };

    saveLinked("discord-write", "discord", "discord", "discord fallback");
    saveLinked("github-write", "github", "github", "github fallback");
    saveLinked("corrupt-write", "discord", "discord", "corrupt fallback");
    saveTranscript(
      store,
      "placeholder-request",
      "placeholder-session",
      assistantReply("placeholder"),
      { requestClient: "slack", finalText: "placeholder fallback" },
    );

    const db = temp.openRaw();
    db.run(
      `INSERT INTO surface_message_to_request
         (platform, channel_id, message_id, request_id, created_ts)
       VALUES (?, ?, ?, ?, ?)`,
      ["unknown", "placeholder-channel", "placeholder-message", "placeholder-request", 1],
    );
    db.run("UPDATE surface_message_to_request SET platform = ? WHERE request_id = ?", [
      "future",
      "corrupt-write",
    ]);

    const recent = store.listRecentAgentWrites({ limit: 20 });
    expect(recent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          requestId: "discord-write",
          client: "discord",
          finalText: "discord fallback",
        }),
        expect.objectContaining({
          requestId: "github-write",
          client: "github",
          finalText: "github fallback",
        }),
      ]),
    );
    expect(recent.map((row) => row.requestId)).not.toContain("placeholder-request");
    expect(recent.map((row) => row.requestId)).not.toContain("corrupt-write");

    const discovery = store.listDiscoveryRecords();
    expect(discovery).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          requestId: "placeholder-request",
          requestClient: "slack",
          surfaceRefs: [],
        }),
        expect.objectContaining({
          requestId: "discord-write",
          surfaceRefs: [
            {
              platform: "discord",
              channelId: "discord-write-channel",
              messageId: "discord-write-message",
            },
          ],
        }),
        expect.objectContaining({
          requestId: "github-write",
          surfaceRefs: [
            {
              platform: "github",
              channelId: "github-write-channel",
              messageId: "github-write-message",
            },
          ],
        }),
      ]),
    );
    expect(discovery.map((row) => row.requestId)).not.toContain("corrupt-write");
    expect(diagnostics).toEqual([
      { recordId: "corrupt-write", field: "recent-agent-write-row" },
      { recordId: "corrupt-write", field: "discovery-record-row" },
    ]);
  });

  it("roundtrips compaction metadata and rejects invalid metadata", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const output = discordRef("chan", "m1");
    saveTranscript(store, "checkpoint", "chan", assistantReply("checkpoint"), {
      contextMeta: compactionMeta,
    });
    linkDiscordOutputs(store, "checkpoint", "chan", "m1");
    expect(getTranscriptBySurfaceMessage(store, output)?.contextMeta).toEqual(compactionMeta);

    temp.runRaw("UPDATE request_transcripts SET context_meta_json = ? WHERE request_id = ?", [
      '{"type":"compaction","formatVersion":999}',
      "checkpoint",
    ]);
    expectFailure(store.getTranscriptBySurfaceMessage(output), { _tag: "CorruptPersistedFields" });
  });

  it("rolls back an unlink when persisted checkpoint metadata is corrupt", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    saveTranscript(store, "corrupt-checkpoint", "chan", assistantReply("checkpoint"), {
      contextMeta: compactionMeta,
    });
    linkDiscordOutputs(store, "corrupt-checkpoint", "chan", "output");
    const raw = temp.openRaw();
    raw.run(
      "UPDATE request_transcripts SET context_meta_json = ? WHERE request_id = 'corrupt-checkpoint'",
      ["{"],
    );

    const unlink = store.unlinkSurfaceMessage(discordRef("chan", "output"));
    expect(unlink.status).toBe("error");
    expect(
      raw
        .query(
          "SELECT COUNT(*) AS count FROM surface_message_to_request WHERE message_id = 'output'",
        )
        .get(),
    ).toEqual({ count: 1 });
  });

  it("emits transaction diagnostics after rollback without holding the SQLite lock", async () => {
    await using temp = await temporaryTranscripts();
    const callbackPanic = new Panic({ message: "diagnostic observer invariant failed" });
    const store = temp.openStore(undefined, (diagnostic) => {
      temp.runRaw("INSERT INTO diagnostic_observations (record_id) VALUES (?)", [
        diagnostic.recordId,
      ]);
      if (diagnostic.recordId === "panic-checkpoint") throw callbackPanic;
      throw new Error("diagnostic observer failed");
    });
    for (const requestId of ["unlink-checkpoint", "delete-checkpoint", "panic-checkpoint"]) {
      saveTranscript(store, requestId, "chan", assistantReply(requestId), {
        contextMeta: compactionMeta,
      });
    }
    linkDiscordOutputs(store, "unlink-checkpoint", "chan", "output");
    const raw = temp.openRaw();
    raw.run("CREATE TABLE diagnostic_observations (record_id TEXT NOT NULL)");
    raw.run("UPDATE request_transcripts SET context_meta_json = ?", ["{"]);

    const unlink = store.unlinkSurfaceMessage(discordRef("chan", "output"));
    expectFailure(unlink, { _tag: "MalformedSerialization", recordId: "unlink-checkpoint" });
    const deletion = store.deleteUnlinkedCheckpointCandidate({
      requestId: "delete-checkpoint",
    });
    expectFailure(deletion, { _tag: "MalformedSerialization", recordId: "delete-checkpoint" });
    expect(() =>
      store.deleteUnlinkedCheckpointCandidate({
        requestId: "panic-checkpoint",
      }),
    ).toThrow(callbackPanic);

    expect(
      raw.query("SELECT request_id FROM request_transcripts ORDER BY request_id").all(),
    ).toEqual([
      { request_id: "delete-checkpoint" },
      { request_id: "panic-checkpoint" },
      { request_id: "unlink-checkpoint" },
    ]);
    expect(
      raw
        .query("SELECT request_id FROM surface_message_to_request WHERE message_id = 'output'")
        .get(),
    ).toEqual({ request_id: "unlink-checkpoint" });
    expect(raw.query("SELECT record_id FROM diagnostic_observations ORDER BY rowid").all()).toEqual(
      [
        { record_id: "unlink-checkpoint" },
        { record_id: "delete-checkpoint" },
        { record_id: "panic-checkpoint" },
      ],
    );
  });

  it("emits save and lineage diagnostics only after their transaction outcome is fixed", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore(undefined, (diagnostic) => {
      temp.runRaw("INSERT INTO save_diagnostic_observations (record_id, field) VALUES (?, ?)", [
        diagnostic.recordId,
        diagnostic.field,
      ]);
      throw new Error("save diagnostic observer failed");
    });
    const manifestMessages = [
      { role: "user", content: "lineage input" },
    ] satisfies StoredMessageV1[];
    const manifest = buildCoreLineageManifestV2([syntheticManifestSegment(manifestMessages)]);
    saveTranscript(store, "lineage-owner", "chan", assistantReply("before lineage"), {
      finalText: "before lineage",
      corePrimaryLineage: manifest,
    });
    saveTranscript(store, "provider-owner", "chan", assistantReply("before provider"), {
      finalText: "before provider",
      providerState: { lastFamily: "ai-sdk", containsCrossFamilyTurns: false },
    });
    saveTranscript(store, "corrupt-owner", "chan", assistantReply("before corruption"), {
      finalText: "before corruption",
    });
    const raw = temp.openRaw();
    raw.run(`
      CREATE TABLE save_diagnostic_observations (
        record_id TEXT NOT NULL,
        field TEXT NOT NULL
      )
    `);
    raw.run(
      "UPDATE core_primary_lineage_manifests SET manifest_json = ? WHERE request_id = 'lineage-owner'",
      ["{"],
    );
    raw.run(
      "UPDATE request_transcripts SET provider_state_json = ? WHERE request_id = 'provider-owner'",
      ["{"],
    );
    raw.run("UPDATE request_transcripts SET messages_json = ? WHERE request_id = 'corrupt-owner'", [
      "{",
    ]);

    const lineageSave = saveTranscript(
      store,
      "lineage-owner",
      "chan",
      assistantReply("after lineage"),
      { finalText: "after lineage", corePrimaryLineage: manifest },
    );
    expectFailure(lineageSave, { _tag: "MalformedSerialization" });
    const directLineageSave = store.saveCorePrimaryLineageManifest({
      requestId: "lineage-owner",
      manifest,
    });
    expectFailure(directLineageSave, { _tag: "MalformedSerialization" });
    const corruptOwnerSave = store.saveCorePrimaryLineageManifest({
      requestId: "corrupt-owner",
      manifest,
    });
    expectFailure(corruptOwnerSave, { _tag: "MalformedSerialization" });
    const providerSave = saveTranscript(
      store,
      "provider-owner",
      "chan",
      assistantReply("after provider"),
      { finalText: "after provider" },
    );
    // No lineage retains this request, so the save overwrites without decoding the old row.
    expect(providerSave.status).toBe("ok");

    expect(
      raw.query("SELECT request_id, final_text FROM request_transcripts ORDER BY request_id").all(),
    ).toEqual([
      { request_id: "corrupt-owner", final_text: "before corruption" },
      { request_id: "lineage-owner", final_text: "before lineage" },
      { request_id: "provider-owner", final_text: "after provider" },
    ]);
    expect(
      raw
        .query(
          "SELECT manifest_json FROM core_primary_lineage_manifests WHERE request_id = 'lineage-owner'",
        )
        .get(),
    ).toEqual({ manifest_json: "{" });
    expect(
      raw.query("SELECT record_id, field FROM save_diagnostic_observations ORDER BY rowid").all(),
    ).toEqual([
      { record_id: "lineage-owner", field: "manifest_json" },
      { record_id: "lineage-owner", field: "manifest_json" },
      { record_id: "corrupt-owner", field: "messages_json" },
    ]);
  });

  it("classifies lineage SQLite failures and rolls back the transcript write", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const raw = temp.openRaw();
    raw.run(`
      CREATE TABLE lineage_save_probe (marker TEXT NOT NULL);
      CREATE TRIGGER reject_lineage_save
      BEFORE INSERT ON core_primary_lineage_manifests
      BEGIN
        INSERT INTO lineage_save_probe (marker) VALUES ('touched');
        SELECT RAISE(ABORT, 'reject lineage save');
      END;
    `);
    const messages = [{ role: "user", content: "lineage input" }] satisfies StoredMessageV1[];

    const saved = saveTranscript(store, "lineage-driver-failure", "chan", messages, {
      corePrimaryLineage: buildCoreLineageManifestV2([syntheticManifestSegment(messages)]),
    });

    expect(resultError(saved)).toBeInstanceOf(TranscriptStoreSqliteDriverFailure);
    expect(resultError(saved)).toMatchObject({ operation: "save-request-transcript" });
    for (const table of [
      "lineage_save_probe",
      "request_transcripts",
      "core_primary_lineage_manifests",
    ]) {
      expect(raw.query(`SELECT * FROM ${table}`).all()).toEqual([]);
    }
  });

  it("overwrites an unretained transcript without decoding the stored row", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    resultValue(saveTranscript(store, "overwrite", "session", assistantReply("first")));
    temp.runRaw("UPDATE request_transcripts SET messages_json = '{' WHERE request_id = ?", [
      "overwrite",
    ]);

    resultValue(saveTranscript(store, "overwrite", "session", assistantReply("second")));
    expect(getRequestTranscript(store, { requestId: "overwrite" })?.messages).toEqual(
      assistantReply("second"),
    );
  });

  it("keeps the saved transcript when retention pruning fails", async () => {
    await using temp = await temporaryTranscripts();
    const lifecycle: Array<{ event: string; detail: unknown }> = [];
    const store = temp.openStore(
      (_level, event, detail) => {
        lifecycle.push({ event, detail });
      },
      undefined,
      {
        retention: {
          maxAgeMs: { kind: "unlimited" },
          maxRequests: { kind: "bounded", value: 1 },
        },
      },
    );
    resultValue(saveTranscript(store, "retained-before-failure", "chan", assistantReply("first")));
    temp.runRaw(`
      CREATE TRIGGER reject_retention_delete
      BEFORE DELETE ON request_transcripts
      BEGIN
        SELECT RAISE(ABORT, 'reject retention delete');
      END;
    `);

    const saved = saveTranscript(store, "saved-despite-failure", "chan", assistantReply("second"));

    expect(saved.status).toBe("ok");
    expect(
      temp.openRaw().query("SELECT request_id FROM request_transcripts ORDER BY request_id").all(),
    ).toEqual([{ request_id: "retained-before-failure" }, { request_id: "saved-despite-failure" }]);
    expect(lifecycle).toContainEqual({
      event: "transcript retention prune failed",
      detail: expect.objectContaining({ operation: "prune-retention" }),
    });
  });

  it("emits prune diagnostics after the save commits and releases its SQLite lock", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore(undefined, (diagnostic) => {
      temp.runRaw("INSERT INTO prune_diagnostic_observations (record_id) VALUES (?)", [
        diagnostic.recordId,
      ]);
      throw new Error("prune diagnostic observer failed");
    });
    saveTranscript(store, "malformed-prune-candidate", "chan", assistantReply("old checkpoint"), {
      contextMeta: compactionMeta,
    });
    const raw = temp.openRaw();
    raw.run("CREATE TABLE prune_diagnostic_observations (record_id TEXT NOT NULL)");
    raw.run(
      `UPDATE request_transcripts
       SET context_meta_json = ?, updated_ts = ?
       WHERE request_id = 'malformed-prune-candidate'`,
      ["{", Date.now() - 2 * 24 * 60 * 60 * 1000],
    );

    const save = saveTranscript(
      store,
      "committed-after-prune",
      "chan",
      assistantReply("committed"),
      { finalText: "committed" },
    );
    expect(save.status).toBe("ok");
    expect(
      raw.query("SELECT request_id FROM request_transcripts ORDER BY request_id").all(),
    ).toEqual([
      { request_id: "committed-after-prune" },
      { request_id: "malformed-prune-candidate" },
    ]);
    expect(raw.query("SELECT record_id FROM prune_diagnostic_observations").all()).toEqual([
      { record_id: "malformed-prune-candidate" },
    ]);
  });

  it("preserves retention Panic identity after the saved transcript commits", async () => {
    await using temp = await temporaryTranscripts();
    const retentionPanic = new Panic({ message: "retention policy invariant failed" });
    const store = temp.openStore(undefined, undefined, {
      getRetention: () => {
        throw retentionPanic;
      },
    });

    expect(() =>
      saveTranscript(store, "saved-before-panic", "chan", assistantReply("panic")),
    ).toThrow(retentionPanic);
    expect(temp.openRaw().query("SELECT request_id FROM request_transcripts").all()).toEqual([
      { request_id: "saved-before-panic" },
    ]);
  });

  it("applies configured transcript count retention independently", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore(undefined, undefined, {
      retention: {
        maxAgeMs: { kind: "unlimited" },
        maxRequests: { kind: "bounded", value: 1 },
      },
    });
    saveTranscript(store, "first", "chan", [{ role: "user", content: "first" }]);
    linkDiscordOutputs(store, "first", "chan", "deleted", "live");
    unlinkSurfaceMessage(store, discordRef("chan", "deleted"));
    temp.runRaw("UPDATE request_transcripts SET updated_ts = 0 WHERE request_id = ?", ["first"]);
    saveTranscript(store, "second", "chan", [{ role: "user", content: "second" }]);

    const raw = temp.openRaw();
    expect(raw.query("SELECT request_id FROM request_transcripts").all()).toEqual([
      { request_id: "second" },
    ]);
    expect(raw.query("SELECT message_id FROM surface_message_to_request").all()).toEqual([]);
  });

  it("applies configured transcript age retention", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore(undefined, undefined, {
      retention: {
        maxAgeMs: { kind: "bounded", value: 1_000 },
        maxRequests: { kind: "unlimited" },
      },
    });
    saveTranscript(store, "expired", "chan", [{ role: "user", content: "expired" }]);
    temp.runRaw("UPDATE request_transcripts SET updated_ts = 0 WHERE request_id = ?", ["expired"]);
    saveTranscript(store, "current", "chan", [{ role: "user", content: "current" }]);

    expect(
      temp.openRaw().query("SELECT request_id FROM request_transcripts ORDER BY request_id").all(),
    ).toEqual([{ request_id: "current" }]);
  });

  it("disables transcript age and count pruning when configured as unlimited", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore(undefined, undefined, {
      retention: { maxAgeMs: { kind: "unlimited" }, maxRequests: { kind: "unlimited" } },
    });
    saveTranscript(store, "old", "chan", [{ role: "user", content: "old" }]);
    temp.runRaw("UPDATE request_transcripts SET updated_ts = 0 WHERE request_id = ?", ["old"]);
    saveTranscript(store, "new", "chan", [{ role: "user", content: "new" }]);

    expect(
      temp.openRaw().query("SELECT request_id FROM request_transcripts ORDER BY request_id").all(),
    ).toEqual([{ request_id: "new" }, { request_id: "old" }]);
  });

  it("reads transcript retention again before each prune", async () => {
    await using temp = await temporaryTranscripts();
    let retention: {
      readonly maxAgeMs: RetentionLimit;
      readonly maxRequests: RetentionLimit;
    } = {
      maxAgeMs: { kind: "unlimited" },
      maxRequests: { kind: "unlimited" },
    };
    const store = temp.openStore(undefined, undefined, {
      getRetention: () => retention,
    });
    saveTranscript(store, "old", "chan", [{ role: "user", content: "old" }]);
    linkDiscordOutputs(store, "old", "chan", "deleted", "live");
    unlinkSurfaceMessage(store, discordRef("chan", "deleted"));
    const raw = temp.openRaw();
    raw.run("UPDATE request_transcripts SET updated_ts = 0 WHERE request_id = ?", ["old"]);

    retention = {
      maxAgeMs: { kind: "bounded", value: 1_000 },
      maxRequests: { kind: "unlimited" },
    };
    saveTranscript(store, "current", "chan", [{ role: "user", content: "current" }]);

    expect(
      raw.query("SELECT request_id FROM request_transcripts ORDER BY request_id").all(),
    ).toEqual([{ request_id: "current" }]);
    expect(raw.query("SELECT message_id FROM surface_message_to_request").all()).toEqual([]);
  });

  it("migrates existing transcript databases with ordinary metadata defaults", async () => {
    await using temp = await temporaryTranscripts();
    temp.runRaw(UNVERSIONED_SCHEMA_SQL);
    temp.runRaw(`INSERT INTO request_transcripts VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [
      "old",
      "chan",
      "discord",
      1,
      1,
      null,
      "old",
      SuperJSON.stringify([{ role: "assistant", content: "old" }]),
    ]);

    const store = temp.openStore();
    const old = getLatestTranscriptBySession(store, { sessionId: "chan" });
    expect(old?.requestId).toBe("old");
    expect(old?.contextMeta).toBeUndefined();
  });

  it("preserves split-output checkpoints until the final mapping is unlinked", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    saveTranscript(store, "checkpoint", "chan", assistantReply("checkpoint"), {
      contextMeta: compactionMeta,
    });
    linkDiscordOutputs(store, "checkpoint", "chan", "m1", "m2");

    expect(unlinkSurfaceMessage(store, discordRef("chan", "m1"))).toEqual({
      requestId: "checkpoint",
      checkpointDeleted: false,
    });
    expect(getTranscriptBySurfaceMessage(store, discordRef("chan", "m2"))?.requestId).toBe(
      "checkpoint",
    );
    expect(unlinkSurfaceMessage(store, discordRef("chan", "m2"))).toEqual({
      requestId: "checkpoint",
      checkpointDeleted: true,
    });
    expect(unlinkSurfaceMessage(store, discordRef("chan", "m2"))).toEqual({
      checkpointDeleted: false,
    });
    expect(getLatestTranscriptBySession(store, { sessionId: "chan" })).toBeNull();
  });

  it("does not delete ordinary transcripts when their final mapping is unlinked", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    saveTranscript(store, "ordinary", "chan", assistantReply("ordinary"));
    linkDiscordOutputs(store, "ordinary", "chan", "m1");

    expect(unlinkSurfaceMessage(store, discordRef("chan", "m1"))).toEqual({
      requestId: "ordinary",
      checkpointDeleted: false,
    });
    expect(getLatestTranscriptBySession(store, { sessionId: "chan" })?.requestId).toBe("ordinary");
  });

  it("retains deleted aliases for history without advertising them as live output", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const preview = discordRef("chan", "preview");
    const final = discordRef("chan", "final");
    resultValue(
      saveTranscript(store, "request", "chan", assistantReply("answer"), { finalText: "answer" }),
    );
    linkDiscordOutputs(store, "request", "chan", "preview", "final", "retracted");
    unlinkSurfaceMessage(store, preview);
    unlinkSurfaceMessage(store, discordRef("chan", "retracted"));
    linkDiscordOutputs(store, "request", "chan", "preview");
    expect(getTranscriptBySurfaceMessage(store, preview)?.requestId).toBe("request");
    expect(store.listSurfaceMessagesForRequest({ requestId: "request" })).toEqual([final]);
    expect(store.listRecentAgentWrites().map((row) => row.messageId)).toEqual(["final"]);
    expect(store.listDiscoveryRecords()[0]?.surfaceRefs).toEqual([final]);
    unlinkSurfaceMessage(store, final);
    expect(getTranscriptBySurfaceMessage(store, final)?.requestId).toBe("request");
    expect(store.listSurfaceMessagesForRequest({ requestId: "request" })).toEqual([]);
    expect(store.listRecentAgentWrites()).toEqual([]);
    expect(store.listDiscoveryRecords()[0]?.surfaceRefs).toEqual([]);
  });

  it("migrates schema 10 aliases as live and preserves tombstones across reopen", async () => {
    await using temp = await temporaryTranscripts();
    const original = temp.openStore();
    const ref = discordRef("chan", "output");
    resultValue(saveTranscript(original, "request", "chan", assistantReply("answer")));
    linkDiscordOutputs(original, "request", "chan", "output");
    original.close();
    temp.runRaw(`${DROP_SCHEMA_11_OBJECTS_SQL}
      DELETE FROM transcript_schema_migrations WHERE version >= 11;`);

    const migrated = temp.openStore();
    expect(migrated.listSurfaceMessagesForRequest({ requestId: "request" })).toEqual([ref]);
    unlinkSurfaceMessage(migrated, ref);
    migrated.close();
    const reopened = temp.openStore();
    expect(reopened.listSurfaceMessagesForRequest({ requestId: "request" })).toEqual([]);
    expect(getTranscriptBySurfaceMessage(reopened, ref)?.requestId).toBe("request");
  });

  it("expires deleted orphan aliases using the configured transcript age limit", async () => {
    await using temp = await temporaryTranscripts();
    let maxAgeMs: RetentionLimit = { kind: "unlimited" };
    const store = temp.openStore(undefined, undefined, {
      getRetention: () => ({ maxAgeMs, maxRequests: { kind: "unlimited" } }),
    });
    const save = (requestId: string) =>
      resultValue(saveTranscript(store, requestId, "chan", assistantReply("answer")));
    save("retained");
    for (const requestId of ["expired-orphan", "recent-orphan", "live-orphan", "retained"]) {
      linkDiscordOutputs(store, requestId, "chan", requestId);
      if (requestId !== "live-orphan") unlinkSurfaceMessage(store, discordRef("chan", requestId));
    }
    const raw = temp.openRaw();
    raw.run(
      "UPDATE surface_message_to_request SET deleted_ts = 1 WHERE request_id IN ('expired-orphan', 'retained')",
    );
    const aliasIds = () =>
      raw
        .query<{ request_id: string }, []>(
          "SELECT request_id FROM surface_message_to_request ORDER BY request_id",
        )
        .all()
        .map((row) => row.request_id);
    save("unlimited-prune");
    expect(aliasIds()).toEqual(["expired-orphan", "live-orphan", "recent-orphan", "retained"]);
    maxAgeMs = { kind: "bounded", value: 60_000 };
    save("bounded-prune");
    expect(aliasIds()).toEqual(["live-orphan", "recent-orphan", "retained"]);
  });

  it("cleans only unlinked checkpoint candidates", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    for (const requestId of ["unlinked", "linked"]) {
      saveTranscript(store, requestId, "chan", assistantReply(requestId), {
        contextMeta: compactionMeta,
      });
    }
    linkDiscordOutputs(store, "linked", "chan", "m1");

    expect(deleteUnlinkedCheckpointCandidate(store, { requestId: "unlinked" })).toBe(true);
    expect(deleteUnlinkedCheckpointCandidate(store, { requestId: "linked" })).toBe(false);
    expect(getLatestTranscriptBySession(store, { sessionId: "chan" })?.requestId).toBe("linked");
  });

  it("persists a canonical loaded-tool snapshot with its terminal request", async () => {
    await using temp = await temporaryTranscripts();
    const first = temp.openStore();
    saveTranscript(first, "loaded-prefix", "shared-session-id", assistantReply("done"), {
      loadedCatalogIds: ["mcp_zeta", "mcp_alpha", "mcp_zeta"],
    });
    saveTranscript(first, "empty-prefix", "shared-session-id", assistantReply("fresh"), {
      loadedCatalogIds: [],
    });
    first.close();

    const second = temp.openStore();
    expect(getRequestTranscript(second, { requestId: "loaded-prefix" })?.loadedCatalogIds).toEqual([
      "mcp_alpha",
      "mcp_zeta",
    ]);
    expect(getRequestTranscript(second, { requestId: "empty-prefix" })?.loadedCatalogIds).toEqual(
      [],
    );
  });

  it("removes legacy session-wide tool authority during migration", async () => {
    await using temp = await temporaryTranscripts();
    temp.runRaw(`
      CREATE TABLE session_loaded_tools (
        request_client TEXT NOT NULL,
        session_id TEXT NOT NULL,
        catalog_id TEXT NOT NULL,
        selected_ts INTEGER NOT NULL
      )
    `);
    temp.runRaw("INSERT INTO session_loaded_tools VALUES (?, ?, ?, ?)", [
      "discord",
      "session",
      "legacy-tool-id",
      1,
    ]);

    temp.openStore().close();

    const rawDb = temp.openRaw();
    expect(
      rawDb.query("SELECT name FROM sqlite_master WHERE name = 'session_loaded_tools'").all(),
    ).toEqual([]);
  });

  it("transactionally migrates the shipped layout with provider metadata and FK validation", async () => {
    await using temp = await temporaryTranscripts();
    temp.runRaw(UNVERSIONED_SCHEMA_SQL);
    temp.runRaw("INSERT INTO request_transcripts VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
      "legacy",
      "sub:legacy:named:audit",
      "unknown",
      1,
      1,
      "old-model",
      "old",
      SuperJSON.stringify([{ role: "assistant", content: "old" }]),
    ]);

    const store = temp.openStore();
    expect(getRequestTranscript(store, { requestId: "legacy" })?.providerState).toBeNull();
    store.close();

    const migrated = temp.openRaw();
    const version = migrated
      .query("SELECT MAX(version) AS version FROM transcript_schema_migrations")
      .get();
    expect(version).toEqual({ version: 15 });
    expect(migrated.query("PRAGMA foreign_key_check").all()).toEqual([]);
    const columns = migrated.query("PRAGMA table_info(request_transcripts)").all() as Array<{
      name: string;
    }>;
    expect(columns.map(({ name }) => name)).toContain("provider_state_json");
    expect(columns.map(({ name }) => name)).toContain("stable_named_request_client");
    expect(columns.map(({ name }) => name)).toContain("loaded_catalog_ids_json");
    expect(
      migrated
        .query(
          `SELECT name FROM sqlite_master
           WHERE type = 'table' AND name LIKE 'core_primary_claude_%' ORDER BY name`,
        )
        .all(),
    ).toEqual([{ name: "core_primary_claude_attempts" }, { name: "core_primary_claude_bindings" }]);
  });

  it("promotes a canonically verified named candidate and rejects a stale revision race", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const sessionId = "sub:parent:named:audit";
    const sourceMessages = [{ role: "user", content: "first" }] satisfies StoredMessageV1[];
    saveTranscript(store, "source", sessionId, sourceMessages, {
      requestClient: "unknown",
      providerState: { lastFamily: "claude-code", containsCrossFamilyTurns: false },
      stableNamedRequestClient: "discord",
    });
    const firstCandidate = crypto.randomUUID();
    reserveNamedAttempt(store, {
      ...claudeReservation(sessionId, "candidate-1"),
      executionScopeHash: "scope-a",
      candidateSessionId: firstCandidate,
    });
    const firstTerminal = [
      ...sourceMessages,
      { role: "assistant", content: "first answer" },
    ] satisfies StoredMessageV1[];
    saveTranscript(store, "candidate-1", sessionId, firstTerminal, { requestClient: "unknown" });
    store.publishCoreNamedClaudeSuccess({
      ...namedPublication(sessionId, "candidate-1", firstTerminal),
      lastReasoning: "low",
    });
    expect(promoteNamedBinding(store, claudeAttempt(sessionId, "candidate-1"))).toBe(true);
    const base = getNamedBinding(store, claudeOwner(sessionId));
    expect(base?.claudeSessionId).toBe(firstCandidate);
    expect(base?.revision).toBe(1);

    const reserveCompeting = (requestId: string) =>
      reserveNamedAttempt(store, {
        ...claudeReservation(sessionId, requestId),
        executionScopeHash: "scope-a",
        sourceSessionId: firstCandidate,
        expectedBindingRevision: 1,
      });
    reserveCompeting("candidate-2");
    reserveCompeting("candidate-stale");
    for (const requestId of ["candidate-2", "candidate-stale"]) {
      const terminal = [
        ...firstTerminal,
        { role: "user", content: requestId },
        { role: "assistant", content: `answer:${requestId}` },
      ] satisfies StoredMessageV1[];
      saveTranscript(store, requestId, sessionId, terminal, { requestClient: "unknown" });
      store.publishCoreNamedClaudeSuccess({
        ...namedPublication(sessionId, requestId, terminal),
        ...opusNativeSession,
      });
    }
    expect(promoteNamedBinding(store, claudeAttempt(sessionId, "candidate-2"))).toBe(true);
    expect(promoteNamedBinding(store, claudeAttempt(sessionId, "candidate-stale"))).toBe(false);
    expect(
      store.getCoreNamedClaudeSessionAttempt(claudeAttempt(sessionId, "candidate-stale"))?.state,
    ).toBe("failed");
  });

  it("classifies a named promotion SQLite failure and rolls back trigger effects", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const promotion = prepareNamedBindingPromotion(store, "promotion-failure", "named-session");
    const raw = temp.openRaw();
    raw.run(`
      CREATE TABLE named_promotion_probe (marker TEXT NOT NULL);
      CREATE TRIGGER reject_named_promotion
      BEFORE INSERT ON core_named_claude_bindings
      BEGIN
        INSERT INTO named_promotion_probe (marker) VALUES ('touched');
        SELECT RAISE(ABORT, 'reject named promotion');
      END;
    `);

    const failure = resultError(store.promoteCoreNamedClaudeSessionBinding(promotion));
    expect(failure).toBeInstanceOf(TranscriptStoreSqliteDriverFailure);
    expect(failure).toMatchObject({ operation: "promote-core-named-claude-binding" });
    expect(raw.query("SELECT * FROM named_promotion_probe").all()).toEqual([]);
    expect(raw.query("SELECT * FROM core_named_claude_bindings").all()).toEqual([]);
    expect(
      raw
        .query("SELECT state FROM core_named_claude_attempts WHERE request_id = ?")
        .get("promotion-failure"),
    ).toEqual({ state: "succeeded" });
  });

  it("preserves lifecycle Panic identity after a named recovery promotion failure", async () => {
    await using temp = await temporaryTranscripts();
    const first = temp.openStore();
    prepareNamedBindingPromotion(first, "named-recovery-panic", "named-recovery-session");
    first.close();
    temp.runRaw(`
      CREATE TRIGGER reject_named_recovery_promotion
      BEFORE INSERT ON core_named_claude_bindings
      BEGIN
        SELECT RAISE(ABORT, 'reject named recovery promotion');
      END;
    `);
    expectRecoveryPanic(
      temp,
      "core_named_claude.promotion_recovery_failed",
      "named recovery lifecycle invariant",
    );
  });

  it("recovers succeeded promotions, marks crash-left attempts uncertain, and cascades deleted heads", async () => {
    await using temp = await temporaryTranscripts();
    const sessionId = "sub:parent:named:restart";
    const first = temp.openStore();
    const terminal = [
      { role: "user", content: "restart" },
      { role: "assistant", content: "ready" },
    ] satisfies StoredMessageV1[];
    saveTranscript(first, "succeeded-pending", sessionId, terminal, { requestClient: "unknown" });
    reserveNamedAttempt(first, claudeReservation(sessionId, "succeeded-pending"));
    first.publishCoreNamedClaudeSuccess(namedPublication(sessionId, "succeeded-pending", terminal));
    reserveNamedAttempt(first, claudeReservation("sub:parent:named:crashed", "crash-left"));
    saveTranscript(first, "crash-left", "sub:parent:named:crashed", terminal, {
      requestClient: "unknown",
    });
    first.close();

    const recovered = temp.openStore();
    expect(getNamedBinding(recovered, claudeOwner(sessionId))?.terminalRequestId).toBe(
      "succeeded-pending",
    );
    expect(
      recovered.getCoreNamedClaudeSessionAttempt(
        claudeAttempt("sub:parent:named:crashed", "crash-left"),
      )?.state,
    ).toBe("uncertain");
    const recoveredAttempt = reserveNamedAttempt(
      recovered,
      claudeReservation("sub:parent:named:crashed", "crash-left"),
    );
    expect(recoveredAttempt.attemptIndex).toBe(2);
    expect(recoveredAttempt.state).toBe("active");
    expect(
      recovered.getCoreNamedClaudeSessionAttempt(
        claudeAttempt("sub:parent:named:crashed", "crash-left"),
      )?.state,
    ).toBe("uncertain");
    expect(
      getLatestCompleteNamedTranscript(recovered, {
        requestClient: "discord",
        sessionId: "sub:parent:named:crashed",
      }),
    ).toBeNull();
    const crashTranscript = getRequestTranscript(recovered, { requestId: "crash-left" });
    expect(crashTranscript?.providerState).toBeNull();
    expect(crashTranscript?.stableNamedRequestClient).toBeUndefined();

    const raw = temp.openRaw();
    raw.run("PRAGMA foreign_keys = ON");
    raw.run("DELETE FROM request_transcripts WHERE request_id = ?", ["succeeded-pending"]);
    raw.close();
    expect(getNamedBinding(recovered, claudeOwner(sessionId))).toBeNull();
  });

  it("cannot promote when the canonical terminal transcript was not durably saved", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const sessionId = "sub:parent:named:save-failure";
    reserveNamedAttempt(store, claudeReservation(sessionId, "missing-terminal"));
    expect(
      resultError(
        store.publishCoreNamedClaudeSuccess({
          ...namedPublication(sessionId, "missing-terminal", []),
          terminalCanonicalHeadHash: "not-saved",
          terminalCanonicalMessageCount: 2,
        }),
      ).message,
    ).toContain("failed publication verification");
    recordNamedAttemptOutcome(store, {
      ...claudeAttempt(sessionId, "missing-terminal"),
      state: "failed",
    });
    expect(getNamedBinding(store, claudeOwner(sessionId))).toBeNull();
  });

  it("bounds terminal attempt metadata per exact named owner", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const sessionId = "sub:parent:named:bounded";
    reserveNamedAttempt(store, claudeReservation(sessionId, "bounded-active"));
    for (let attemptIndex = 0; attemptIndex < 40; attemptIndex += 1) {
      reserveNamedAttempt(store, claudeReservation(sessionId, "bounded-request", attemptIndex));
      recordNamedAttemptOutcome(store, {
        ...claudeAttempt(sessionId, "bounded-request", attemptIndex),
        state: "failed",
      });
    }
    store.close();

    const raw = temp.openRaw();
    expect(
      raw
        .query(
          `SELECT COUNT(*) AS count FROM core_named_claude_attempts
           WHERE request_client = 'discord' AND session_id = ?`,
        )
        .get(sessionId),
    ).toEqual({ count: 33 });
    expect(
      raw
        .query(
          `SELECT state FROM core_named_claude_attempts
           WHERE request_client = 'discord' AND session_id = ? AND request_id = 'bounded-active'`,
        )
        .get(sessionId),
    ).toEqual({ state: "active" });
  });

  it("atomically rolls back transcript publication when success recording fails", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const sessionId = "sub:parent:named:atomic-publication";
    const requestId = "atomic-publication";
    const terminal = [
      { role: "user", content: "publish" },
      { role: "assistant", content: "candidate" },
    ] satisfies StoredMessageV1[];
    reserveNamedAttempt(store, claudeReservation(sessionId, requestId));
    saveTranscript(store, requestId, sessionId, terminal, { requestClient: "unknown" });
    const publicationInput = namedPublication(sessionId, requestId, terminal);
    temp.runRaw(`CREATE TRIGGER reject_core_named_success
      BEFORE UPDATE OF state ON core_named_claude_attempts
      WHEN NEW.state = 'succeeded'
      BEGIN SELECT RAISE(ABORT, 'simulated success recording failure'); END`);

    const publication = store.publishCoreNamedClaudeSuccess(publicationInput);
    expectFailure(publication, {
      _tag: "TranscriptStoreSqliteDriverFailure",
      code: "SQLITE_CONSTRAINT_TRIGGER",
    });
    const unpublished = getRequestTranscript(store, { requestId });
    expect(unpublished?.providerState).toBeNull();
    expect(unpublished?.stableNamedRequestClient).toBeUndefined();
    expect(store.getCoreNamedClaudeSessionAttempt(claudeAttempt(sessionId, requestId))?.state).toBe(
      "active",
    );

    temp.runRaw(`
      DROP TRIGGER reject_core_named_success;
      CREATE TRIGGER steal_core_named_success_fence
      AFTER UPDATE OF provider_state_json ON request_transcripts
      WHEN NEW.request_id = '${requestId}'
      BEGIN
        UPDATE core_named_claude_attempts SET state = 'failed'
        WHERE request_id = NEW.request_id AND state = 'active';
      END;
    `);
    expect(resultError(store.publishCoreNamedClaudeSuccess(publicationInput)).message).toContain(
      "lost its active attempt fence",
    );
    expect(getRequestTranscript(store, { requestId })?.providerState).toBeNull();
    expect(store.getCoreNamedClaudeSessionAttempt(claudeAttempt(sessionId, requestId))?.state).toBe(
      "active",
    );
  });

  it("rejects unmarked and cross-client named history", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const sessionId = "sub:parent:named:exact-client";
    saveTranscript(store, "unmarked", sessionId, assistantReply("generic"), {
      requestClient: "unknown",
    });
    saveTranscript(store, "discord-marked", sessionId, assistantReply("discord"), {
      requestClient: "unknown",
      stableNamedRequestClient: "discord",
      providerState: { lastFamily: "ai-sdk", containsCrossFamilyTurns: false },
    });
    saveTranscript(store, "github-marked", sessionId, assistantReply("github"), {
      requestClient: "unknown",
      stableNamedRequestClient: "github",
      providerState: { lastFamily: "ai-sdk", containsCrossFamilyTurns: false },
    });
    saveTranscript(
      store,
      "unmarked-only",
      "sub:parent:named:unmarked-only",
      assistantReply("generic only"),
      { requestClient: "unknown" },
    );

    expect(
      getLatestCompleteNamedTranscript(store, { requestClient: "discord", sessionId })?.requestId,
    ).toBe("discord-marked");
    expect(
      getLatestCompleteNamedTranscript(store, { requestClient: "github", sessionId })?.requestId,
    ).toBe("github-marked");
    expect(getLatestCompleteNamedTranscript(store, { requestClient: "web", sessionId })).toBeNull();
    expect(
      getLatestCompleteNamedTranscript(store, {
        requestClient: "discord",
        sessionId: "sub:parent:named:unmarked-only",
      }),
    ).toBeNull();
  });

  it("rejects a schema-v1 database pending the offline blob migration", async () => {
    await using temp = await temporaryTranscripts();
    temp.runRaw(SCHEMA_V1_SQL);
    const messages = [{ role: "assistant", content: "legacy" }] satisfies StoredMessageV1[];
    temp.runRaw("INSERT INTO request_transcripts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
      "legacy-v1",
      "session",
      "discord",
      1,
      1,
      null,
      "legacy",
      SuperJSON.stringify(messages),
      null,
      SuperJSON.stringify({ lastFamily: "ai-sdk", containsCrossFamilyTurns: false }),
      null,
    ]);

    expect(() => temp.openStore()).toThrow(
      "Core transcript schema 1 requires offline blob migration. Run: check out commit f2c90667 (see MIGRATIONS.md), then bun run migrate:blob-storage -- --config /path/to/core-config.yaml --data-dir /path/to/data",
    );

    const migrated = temp.openRaw();
    expect(
      migrated.query("SELECT version FROM transcript_schema_migrations ORDER BY version").all(),
    ).toEqual([{ version: 1 }]);
    expect(
      migrated
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'core_%'")
        .all(),
    ).not.toContainEqual({ name: "core_primary_lineage_manifests" });
  });

  it("rolls back the schema-v1 migration when a transcript is corrupt", async () => {
    await using temp = await temporaryTranscripts();
    temp.runRaw(SCHEMA_V1_SQL);
    temp.runRaw("INSERT INTO request_transcripts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
      "corrupt-v1",
      "session",
      "discord",
      1,
      1,
      null,
      null,
      "not-superjson",
      null,
      null,
      null,
    ]);

    expect(() => temp.openStore()).toThrow(
      "Core transcript schema 1 requires offline blob migration. Run: check out commit f2c90667 (see MIGRATIONS.md), then bun run migrate:blob-storage -- --config /path/to/core-config.yaml --data-dir /path/to/data",
    );

    const rolledBack = temp.openRaw();
    expect(
      rolledBack.query("SELECT version FROM transcript_schema_migrations ORDER BY version").all(),
    ).toEqual([{ version: 1 }]);
    expect(
      rolledBack
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'core_owned_blobs'")
        .all(),
    ).toEqual([]);
    expect(
      rolledBack
        .query("SELECT name FROM pragma_table_info('request_transcripts') WHERE name = ?")
        .all("transcript_digest"),
    ).toEqual([]);
  });

  it("keeps the first admitted surface projection and its owned blob immutable", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const blob = putCoreOwnedBlob(store, {
      blob: durableBlob("owned attachment", "owned-attachment"),
      mediaType: "text/plain",
      filename: "attachment.txt",
    });
    const key = discordProjectionKey("guild:channel", "channel", "message-1");
    const first = admitCoreSurfaceProjection(store, {
      ...key,
      canonicalMessages: [{ role: "user", content: "first text" }],
      sourceFacts: {
        author: { id: "author-1", name: "First Author" },
        reactions: ["one"],
        attachmentUrl: "https://first.invalid/attachment",
      },
      ownedBlobs: [blob],
    });
    const readmitted = admitCoreSurfaceProjection(store, {
      ...key,
      canonicalMessages: [{ role: "user", content: "edited text" }],
      sourceFacts: {
        author: { id: "author-2", name: "Edited Author" },
        reactions: ["changed"],
        attachmentUrl: "https://edited.invalid/attachment",
      },
      ownedBlobs: [],
    });

    expect(readmitted).toEqual(first);
    expect(readmitted.canonicalMessages).toEqual([{ role: "user", content: "first text" }]);
    expect(readmitted.ownedBlobs).toEqual([
      {
        ownerId: blob.ownerId,
        blob: blob.blob,
        mediaType: "text/plain",
        filename: "attachment.txt",
      },
    ]);
    store.close();

    expect(getCoreSurfaceProjection(temp.openStore(), key)).toEqual(first);
  });

  it("rolls back projection admission when the inserted projection is not retained", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const raw = temp.openRaw();
    raw.run(`
      CREATE TABLE projection_admission_audit (message_id TEXT NOT NULL);
      CREATE TRIGGER discard_admitted_projection
      AFTER INSERT ON core_surface_projections
      BEGIN
        INSERT INTO projection_admission_audit (message_id) VALUES (NEW.message_id);
        DELETE FROM core_surface_projections
        WHERE request_client = NEW.request_client
          AND surface_id = NEW.surface_id
          AND session_id = NEW.session_id
          AND message_id = NEW.message_id
          AND projection_format_version = NEW.projection_format_version;
      END;
    `);

    expect(
      resultError(
        store.admitCoreSurfaceProjection({
          ...discordProjectionKey("discord:rollback", "rollback", "discarded"),
          canonicalMessages: [{ role: "user", content: "discard me" }],
          sourceFacts: {},
          ownedBlobs: [],
        }),
      ).message,
    ).toContain("was not retained");
    expect(raw.query("SELECT COUNT(*) AS count FROM projection_admission_audit").get()).toEqual({
      count: 0,
    });
    expect(raw.query("SELECT COUNT(*) AS count FROM core_surface_projections").get()).toEqual({
      count: 0,
    });
  });

  it("reports immutable orphan projections and prunes only an explicitly selected unowned blob", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const retainedBlob = putCoreOwnedBlob(store, {
      blob: durableBlob("retained", "retained"),
      mediaType: "text/plain",
      filename: "retained.txt",
    });
    const orphanBlob = putCoreOwnedBlob(store, {
      blob: durableBlob("orphan", "orphan"),
      mediaType: "text/plain",
      filename: "orphan.txt",
    });
    const projectionKey = discordProjectionKey("discord:retention", "retention", "first-seen");
    admitCoreSurfaceProjection(store, {
      ...projectionKey,
      canonicalMessages: [{ role: "user", content: "first seen" }],
      sourceFacts: {},
      ownedBlobs: [retainedBlob],
    });
    expect(getCoreRetentionDiagnostics(store)).toMatchObject({
      unreferencedProjectionCount: 1,
      ownedBlobBytes: retainedBlob.blob.byteLength + orphanBlob.blob.byteLength,
      unreferencedOwnedBlobCount: 1,
      unreferencedOwnedBlobBytes: orphanBlob.blob.byteLength,
      orphanManifestCount: 0,
    });
    store.close();

    const reopened = temp.openStore();
    expect(getCoreSurfaceProjection(reopened, projectionKey)?.ownedBlobs).toEqual([
      {
        ownerId: retainedBlob.ownerId,
        blob: retainedBlob.blob,
        mediaType: retainedBlob.mediaType,
        filename: retainedBlob.filename,
      },
    ]);
    expect(getCoreOwnedBlob(reopened, { ownerId: orphanBlob.ownerId }).ownerId).toBe(
      orphanBlob.ownerId,
    );
    expect(reopened.deleteCoreOwnedBlobIfUnreferenced({ ownerId: orphanBlob.ownerId })).toEqual(
      orphanBlob.blob,
    );
    const missingBlob = reopened.getCoreOwnedBlob({ ownerId: orphanBlob.ownerId });
    expect(missingBlob.status).toBe("error");
    expect(getCoreRetentionDiagnostics(reopened)).toMatchObject({
      unreferencedProjectionCount: 1,
      ownedBlobBytes: retainedBlob.blob.byteLength,
      unreferencedOwnedBlobCount: 0,
      unreferencedOwnedBlobBytes: 0,
    });
    const indexed = temp.openRaw();
    expect(
      indexed
        .query(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (
             'idx_core_lineage_projection_refs_projection',
             'idx_core_surface_projection_blobs_blob'
           ) ORDER BY name`,
        )
        .all(),
    ).toEqual([
      { name: "idx_core_lineage_projection_refs_projection" },
      { name: "idx_core_surface_projection_blobs_blob" },
    ]);
  });

  it("owns transcript blob references until transcript retention releases them", async () => {
    await using uploaded = await uploadDurableBlob("local read output");
    const { blobStore, blob } = uploaded;
    await using temp = await temporaryTranscripts();
    let store = temp.openStore();

    resultValue(
      saveTranscript(store, "local-read", "session", [
        {
          role: "user",
          content: [
            {
              type: "blob",
              blob,
              mediaType: "text/plain",
              filename: "local.txt",
            },
          ],
        },
      ]),
    );
    store.close();
    temp.runRaw(`${DROP_SCHEMA_11_OBJECTS_SQL}
      DROP TABLE core_agent_run_checkpoint_blobs;
      DROP TABLE core_transcript_blob_refs;
      ALTER TABLE core_owned_blobs DROP COLUMN deletion_claim_ts;
      DELETE FROM transcript_schema_migrations WHERE version >= 8;`);
    store = temp.openStore();
    expect(store.deleteCoreOwnedBlobIfUnreferenced({ ownerId: blob.objectId })).toBeNull();

    const inspection = temp.openRaw();
    expect(
      inspection
        .query("SELECT request_id, position, blob_owner_id FROM core_transcript_blob_refs")
        .all(),
    ).toEqual([{ request_id: "local-read", position: 0, blob_owner_id: blob.objectId }]);
    inspection.run("PRAGMA foreign_keys = ON");
    inspection.run("DELETE FROM request_transcripts WHERE request_id = ?", ["local-read"]);
    inspection.close();

    expect(
      resultValue(
        await store.maintainCoreOwnedBlobs({
          blobStore,
          limit: 8,
          now: Date.now() + 10 * 60 * 1_000,
        }),
      ),
    ).toEqual({ inspected: 1, deleted: 1, retained: 0, failed: 0 });
    expect((await blobStore.open(blob)).status).toBe("error");
  });

  it("blocks new references while an unreferenced blob deletion is in progress", async () => {
    await using uploaded = await uploadDurableBlob("claimed local read");
    const { blobStore, blob } = uploaded;
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const owned = putCoreOwnedBlob(store, {
      blob,
      mediaType: "text/plain",
      filename: "claimed.txt",
    });
    let releaseDeletion: (() => void) | undefined;
    const deletionReleased = new Promise<void>((resolve) => {
      releaseDeletion = resolve;
    });
    let signalDeletionStarted: (() => void) | undefined;
    const deletionStarted = new Promise<void>((resolve) => {
      signalDeletionStarted = resolve;
    });

    const maintenance = store.maintainCoreOwnedBlobs({
      blobStore: {
        delete: async (target) => {
          signalDeletionStarted?.();
          await deletionReleased;
          return blobStore.delete(target);
        },
      },
      limit: 8,
      now: Date.now() + 10 * 60 * 1_000,
    });
    await deletionStarted;

    const transcriptFailure = resultError(
      saveTranscript(store, "claimed-transcript", "session", [
        {
          role: "user",
          content: [{ type: "blob", blob, mediaType: "text/plain", filename: "claimed.txt" }],
        },
      ]),
    );
    expect(transcriptFailure).toBeInstanceOf(CoreOwnedBlobIntegrityError);
    expect(transcriptFailure.message).toContain("pending deletion");

    const projectionFailure = resultError(
      store.admitCoreSurfaceProjection({
        ...discordProjectionKey("surface", "session", "claimed-message"),
        canonicalMessages: [{ role: "user", content: "claimed" }],
        sourceFacts: {},
        ownedBlobs: [owned],
      }),
    );
    expect(projectionFailure).toBeInstanceOf(CoreOwnedBlobIntegrityError);
    expect(projectionFailure.message).toContain("pending deletion");

    releaseDeletion?.();
    expect(resultValue(await maintenance)).toEqual({
      inspected: 1,
      deleted: 1,
      retained: 0,
      failed: 0,
    });
    expect((await blobStore.open(blob)).status).toBe("error");
  });

  it("keeps a failed deletion claimed until maintenance can retry it", async () => {
    await using uploaded = await uploadDurableBlob("fenced local read");
    const { blobStore, blob } = uploaded;
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    putCoreOwnedBlob(store, {
      blob,
      mediaType: "text/plain",
      filename: "fenced.txt",
    });
    const firstMaintenanceNow = Date.now() + 10 * 60 * 1_000;

    expect(
      resultValue(
        await store.maintainCoreOwnedBlobs({
          blobStore: {
            delete: async () =>
              Result.err(
                new BlobDeleteFailed({
                  objectId: blob.objectId,
                  failure: new BlobAdapterFailure({
                    adapter: "memory",
                    kind: "io",
                    operation: "delete",
                    message: "physical deletion failed after fencing",
                  }),
                  message: "physical deletion failed after fencing",
                }),
              ),
          },
          limit: 8,
          now: firstMaintenanceNow,
        }),
      ),
    ).toEqual({ inspected: 1, deleted: 0, retained: 0, failed: 1 });

    const referenceFailure = resultError(
      saveTranscript(store, "fenced-transcript", "session", [
        {
          role: "user",
          content: [{ type: "blob", blob, mediaType: "text/plain", filename: "fenced.txt" }],
        },
      ]),
    );
    expect(referenceFailure).toBeInstanceOf(CoreOwnedBlobIntegrityError);
    expect(referenceFailure.message).toContain("pending deletion");

    expect(
      resultValue(
        await store.maintainCoreOwnedBlobs({
          blobStore,
          limit: 8,
          now: firstMaintenanceNow + 31 * 60 * 1_000,
        }),
      ),
    ).toEqual({ inspected: 1, deleted: 1, retained: 0, failed: 0 });
  });

  it("fails explicitly for corrupt or missing owned projection blobs", async () => {
    await using temp = await temporaryTranscripts();
    const key = discordProjectionKey("surface", "session", "message");
    const first = temp.openStore();
    const blob = putCoreOwnedBlob(first, {
      blob: durableBlob("blob bytes", "corrupt-blob"),
      mediaType: "text/plain",
      filename: "blob.txt",
    });
    admitCoreSurfaceProjection(first, {
      ...key,
      canonicalMessages: [{ role: "user", content: "with blob" }],
      sourceFacts: {},
      ownedBlobs: [blob],
    });
    first.close();

    temp.runRaw("UPDATE core_owned_blobs SET blob_ref_json = ? WHERE owner_id = ?", [
      "{}",
      blob.ownerId,
    ]);
    const corrupt = temp.openStore();
    expect(() => getCoreSurfaceProjection(corrupt, key)).toThrow(CoreOwnedBlobIntegrityError);
    expect(() => getCoreSurfaceProjection(corrupt, key)).toThrow("failed validation");
    corrupt.close();

    const missing = temp.openStore();
    const remove = temp.openRaw();
    remove.run("UPDATE core_owned_blobs SET blob_ref_json = ? WHERE owner_id = ?", [
      JSON.stringify(blob.blob),
      blob.ownerId,
    ]);
    remove.run("PRAGMA foreign_keys = OFF");
    remove.run("DELETE FROM core_owned_blobs WHERE owner_id = ?", [blob.ownerId]);
    remove.close();
    expect(() => getCoreSurfaceProjection(missing, key)).toThrow(CoreOwnedBlobIntegrityError);
    expect(() => getCoreSurfaceProjection(missing, key)).toThrow("references a missing blob");
  });

  it("rejects unresolved lineage messages at the persistence boundary", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    saveTranscript(store, "stored-lineage-owner", "session", assistantReply("owner"));
    const pendingMessages = [
      {
        role: "user",
        content: [
          {
            type: "blob",
            blob: { version: 1, objectId: `b1_${"01".repeat(16)}` },
            mediaType: "image/png",
          },
        ],
      },
    ] satisfies BusMessageV2[];
    const pendingAtom = {
      kind: "surface",
      ...sessionScope,
      messageId: "pending-upload",
    } as const;
    const pendingManifest: CoreLineageManifestV2 = {
      state: "complete",
      lineageVersion: 2,
      currentCanonicalStart: 0,
      segments: [
        {
          atoms: [pendingAtom],
          canonicalMessages: pendingMessages,
          canonicalStart: 0,
          canonicalEnd: 1,
          cumulativeAtomCount: 1,
          cumulativePrefixDigest: computeCoreLineagePrefixDigestV2([pendingAtom]),
        },
      ],
    };

    const rejected = store.saveCorePrimaryLineageManifest({
      requestId: "stored-lineage-owner",
      manifest: pendingManifest,
    });
    expect(resultError(rejected)).toMatchObject({
      _tag: "TranscriptTransactionConflict",
      reason: "lineage-invalid",
    });
    expect(getCorePrimaryLineageManifest(store, { requestId: "stored-lineage-owner" })).toBeNull();
  });

  it("roundtrips aligned manifests and exposes exact request atom metadata", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const sourceResourceId = `r1_${"61".repeat(16)}` as ResourceId;
    const sourceResourceUri = `resource://${sourceResourceId}`;
    resultValue(
      store.registerOrGet({
        candidateResourceId: sourceResourceId,
        origin: {
          version: 1,
          kind: "discord-attachment",
          channelId: "session",
          messageId: "source-resource",
          ordinal: 0,
          attachmentId: "source-resource",
        },
        filename: "source.webp",
        declaredMediaType: "image/webp",
        reportedByteLength: 321,
        createdAt: 1,
      }),
    );
    const sourceMessages = [
      {
        role: "assistant",
        content: [
          {
            type: "resource",
            uri: sourceResourceUri,
            filename: "source.webp",
            mediaType: "image/webp",
            size: 321,
          },
        ],
      },
    ] satisfies StoredMessageV1[];
    saveTranscript(store, "source", "session", sourceMessages, {
      providerState: { lastFamily: "claude-code", containsCrossFamilyTurns: true },
    });
    const metadata = getCoreRequestAtomMetadata(store, { requestId: "source" });
    expect(metadata).toEqual({
      requestId: "source",
      transcriptDigest: hashCanonicalStoredMessagesV2(sourceMessages).hash,
      providerFamily: "claude-code",
      containsCrossFamilyTurns: true,
    });
    if (!metadata) throw new Error("expected request atom metadata");
    const atom = { kind: "request", ...metadata } as const;
    const requestAlias = {
      ...sessionScope,
      messageId: "source-output",
    } as const;
    admitCoreSurfaceProjection(store, {
      ...requestAlias,
      projectionFormatVersion: CORE_SURFACE_PROJECTION_FORMAT_VERSION,
      canonicalMessages: [{ role: "assistant", content: "surface output" }],
      sourceFacts: {},
      ownedBlobs: [],
    });
    linkDiscordOutputs(store, "source", "session", "source-output");
    const manifest = manifestFor([atom], sourceMessages, [requestAlias]);
    saveTranscript(store, "destination", "session", sourceMessages, {
      corePrimaryLineage: manifest,
    });
    const storedManifest = getCorePrimaryLineageManifest(store, { requestId: "destination" });
    expect(storedManifest).toEqual(manifest);
    const storedCanonicalMessages: StoredMessageV1[] =
      storedManifest?.segments.flatMap((segment) => segment.canonicalMessages) ?? [];
    expect(storedCanonicalMessages).toEqual(sourceMessages);
    const transformedMetadataMessages = [
      {
        role: "assistant",
        content: [
          {
            type: "resource",
            uri: sourceResourceUri,
            filename: "downloaded.png",
            mediaType: "image/png",
            size: 999,
          },
        ],
      },
    ] satisfies StoredMessageV1[];
    expect(
      validateCorePrimaryLineageReferences(store, {
        manifest: manifestFor([atom], transformedMetadataMessages, [requestAlias]),
        ...sessionScope,
      }),
    ).toBeNull();
    const differentResourceMessages = structuredClone(transformedMetadataMessages);
    differentResourceMessages[0]!.content[0]!.uri = `resource://r1_${"62".repeat(16)}`;
    expect(
      validateCorePrimaryLineageReferences(store, {
        manifest: manifestFor([atom], differentResourceMessages, [requestAlias]),
        ...sessionScope,
      }),
    ).toBe("transformed-request-lineage");
    const constrained = temp.openRaw();
    constrained.run("PRAGMA foreign_keys = ON");
    expect(() =>
      constrained.run("DELETE FROM core_surface_projections WHERE message_id = 'source-output'"),
    ).toThrow();
    constrained.close();

    const replacementMessages = [
      { role: "assistant", content: "different projection" },
    ] satisfies StoredMessageV1[];
    expect(
      resultError(
        store.saveCorePrimaryLineageManifest({
          requestId: "destination",
          manifest: manifestFor([atom], replacementMessages, [requestAlias]),
        }),
      ).message,
    ).toContain("is immutable");

    saveTranscript(store, "provider-mismatch", "session", sourceMessages);
    expect(
      resultError(
        store.saveCorePrimaryLineageManifest({
          requestId: "provider-mismatch",
          manifest: manifestFor(
            [
              {
                ...atom,
                providerFamily: "ai-sdk",
                containsCrossFamilyTurns: false,
              },
            ],
            sourceMessages,
            [requestAlias],
          ),
        }),
      ).message,
    ).toContain("stale-request-provider-lineage");

    expect(
      resultError(
        saveTranscript(store, "wrong-scope", "other-session", sourceMessages, {
          corePrimaryLineage: manifest,
        }),
      ).message,
    ).toContain("stale-request-lineage");
    expect(getRequestTranscript(store, { requestId: "wrong-scope" })).toBeNull();

    const ordinaryMessages = [
      { role: "assistant", content: "not a checkpoint" },
    ] satisfies StoredMessageV1[];
    saveTranscript(store, "ordinary", "session", ordinaryMessages);
    expect(
      resultError(
        saveTranscript(store, "invalid-checkpoint-owner", "session", ordinaryMessages, {
          corePrimaryLineage: buildCoreLineageManifestV2([
            checkpointSegment("ordinary", ordinaryMessages),
          ]),
        }),
      ).message,
    ).toContain("stale-checkpoint-lineage");

    saveTranscript(store, "unlinked-checkpoint", "session", ordinaryMessages, {
      contextMeta: compactionMeta,
    });
    const checkpointManifest = buildCoreLineageManifestV2([
      checkpointSegment("unlinked-checkpoint", ordinaryMessages),
    ]);
    expect(
      resultError(
        saveTranscript(store, "unlinked-checkpoint-owner", "session", ordinaryMessages, {
          corePrimaryLineage: checkpointManifest,
        }),
      ).message,
    ).toContain("stale-checkpoint-lineage");
    linkDiscordOutputs(store, "unlinked-checkpoint", "other-session", "wrong-output");
    expect(
      resultError(
        saveTranscript(store, "wrong-scope-checkpoint-owner", "session", ordinaryMessages, {
          corePrimaryLineage: checkpointManifest,
        }),
      ).message,
    ).toContain("stale-checkpoint-lineage");
  });

  it("retains transcripts, projections, and blobs referenced by complete manifests", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const checkpointMessages = [
      { role: "assistant", content: "checkpoint" },
    ] satisfies StoredMessageV1[];
    saveTranscript(store, "checkpoint", "session", checkpointMessages, {
      contextMeta: compactionMeta,
    });
    linkDiscordOutputs(store, "checkpoint", "session", "checkpoint-output");
    const blob = putCoreOwnedBlob(store, {
      blob: durableBlob("retained", "lineage-retained"),
      mediaType: "text/plain",
      filename: "retained.txt",
    });
    const projectionKey = discordProjectionKey("discord:session", "session", "surface-message");
    admitCoreSurfaceProjection(store, {
      ...projectionKey,
      canonicalMessages: [{ role: "user", content: "surface" }],
      sourceFacts: {
        segmentMessageIds: ["surface-message"],
        segmentDigest: hashCanonicalStoredMessagesV2([{ role: "user", content: "surface" }]).hash,
      },
      ownedBlobs: [blob],
    });
    const destinationMessages = [
      ...checkpointMessages,
      { role: "user", content: "surface" },
    ] satisfies StoredMessageV1[];
    const checkpoint = checkpointSegment("checkpoint", checkpointMessages);
    const surfaceAtoms = [
      {
        kind: "surface" as const,
        ...sessionScope,
        messageId: "surface-message",
      },
    ];
    const manifest = buildCoreLineageManifestV2([
      checkpoint,
      { atoms: surfaceAtoms, canonicalMessages: [{ role: "user", content: "surface" }] },
    ]);
    admitCoreSurfaceProjection(store, {
      ...projectionKey,
      messageId: "kept",
      canonicalMessages: [{ role: "user", content: "kept" }],
      sourceFacts: {
        segmentMessageIds: ["kept", "deleted"],
        segmentDigest: hashCanonicalStoredMessagesV2([{ role: "user", content: "kept\n\ndeleted" }])
          .hash,
      },
      ownedBlobs: [],
    });
    admitCoreSurfaceProjection(store, {
      ...projectionKey,
      messageId: "missing-digest",
      canonicalMessages: [{ role: "user", content: "same" }],
      sourceFacts: { segmentMessageIds: ["missing-digest"] },
      ownedBlobs: [],
    });
    const validateSurface = (messageId: string, content: string) =>
      validateCorePrimaryLineageReferences(store, {
        manifest: buildCoreLineageManifestV2([
          {
            atoms: [{ ...surfaceAtoms[0]!, messageId }],
            canonicalMessages: [{ role: "user", content }],
          },
          checkpoint,
        ]),
        ...sessionScope,
      });
    expect(validateSurface("kept", "kept")).toBe("regrouped-surface-lineage");
    expect(validateSurface("kept", "edited")).toBe("transformed-surface-lineage");
    expect(validateSurface("surface-message", "edited")).toBe("transformed-surface-lineage");
    expect(validateSurface("missing-digest", "same")).toBe("transformed-surface-lineage");
    saveTranscript(store, "destination", "session", destinationMessages, {
      corePrimaryLineage: manifest,
    });

    expect(unlinkSurfaceMessage(store, discordRef("session", "checkpoint-output"))).toEqual({
      requestId: "checkpoint",
      checkpointDeleted: false,
    });
    expect(
      validateCorePrimaryLineageReferences(store, {
        manifest,
        ...sessionScope,
      }),
    ).toBe("stale-checkpoint-lineage");
    expect(validateSurface("kept", "kept")).toBe("stale-checkpoint-lineage");
    expect(deleteUnlinkedCheckpointCandidate(store, { requestId: "checkpoint" })).toBe(false);
    const constrained = temp.openRaw();
    constrained.run("PRAGMA foreign_keys = ON");
    expect(() =>
      constrained.run("DELETE FROM request_transcripts WHERE request_id = 'checkpoint'"),
    ).toThrow();
    expect(() =>
      constrained.run("DELETE FROM core_surface_projections WHERE message_id = 'surface-message'"),
    ).toThrow();
    expect(() =>
      constrained.run("DELETE FROM core_owned_blobs WHERE owner_id = ?", [blob.ownerId]),
    ).toThrow();

    constrained.run("DELETE FROM request_transcripts WHERE request_id = 'destination'");
    expect(deleteUnlinkedCheckpointCandidate(store, { requestId: "checkpoint" })).toBe(true);
    constrained.run("DELETE FROM core_surface_projections WHERE message_id = 'surface-message'");
    constrained.run("DELETE FROM core_owned_blobs WHERE owner_id = ?", [blob.ownerId]);
    expect(constrained.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("publishes and CAS-promotes a primary head without output links", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const sessionId = "primary-channel";
    const inputMessages = [{ role: "user", content: "first" }] satisfies StoredMessageV1[];
    const manifest = buildCoreLineageManifestV2([
      syntheticManifestSegment(inputMessages, "stage7-test"),
    ]);
    const { candidateSessionId, head, publication } = preparePrimaryPublication(store, {
      sessionId,
      requestId: "primary-1",
      manifest,
      messages: assistantReply("answer"),
    });
    store.publishCorePrimaryClaudeSuccess(publication);
    expect(store.listSurfaceMessagesForRequest({ requestId: "primary-1" })).toEqual([]);
    expect(promotePrimaryBinding(store, claudeAttempt(sessionId, "primary-1"))).toBe(true);
    expect(getPrimaryBinding(store, claudeOwner(sessionId))).toMatchObject({
      claudeSessionId: candidateSessionId,
      lineageVersion: 2,
      atomCount: head.atomCount,
      prefixDigest: head.prefixDigest,
      canonicalMessageCount: 2,
      revision: 1,
    });
    expect(getRequestTranscript(store, { requestId: "primary-1" })?.providerState).toEqual(
      claudeProviderState,
    );

    const clean = getPrimaryBinding(store, claudeOwner(sessionId));
    if (!clean) throw new Error("clean binding missing");
    const reservePublished = (requestId: string) => {
      const { publication } = preparePrimaryPublication(store, {
        sessionId,
        requestId,
        manifest,
        messages: assistantReply(requestId),
        source: {
          sourceSessionId: clean.claudeSessionId,
          expectedBindingRevision: clean.revision,
        },
      });
      store.publishCorePrimaryClaudeSuccess({ ...publication, ...opusNativeSession });
    };
    reservePublished("primary-winner");
    reservePublished("primary-stale");
    expect(promotePrimaryBinding(store, claudeAttempt(sessionId, "primary-winner"))).toBe(true);
    expect(promotePrimaryBinding(store, claudeAttempt(sessionId, "primary-stale"))).toBe(false);
    expect(
      store.getCorePrimaryClaudeSessionAttempt(claudeAttempt(sessionId, "primary-stale"))?.state,
    ).toBe("failed");

    const current = getPrimaryBinding(store, claudeOwner(sessionId));
    expect(current?.terminalRequestId).toBe("primary-winner");
    temp.runRaw(
      "UPDATE core_primary_lineage_manifests SET manifest_json = 'corrupt' WHERE request_id = ?",
      ["primary-winner"],
    );
    store.close();
    const lazyVerification = temp.openStore();
    expect(getCoreRetentionDiagnostics(lazyVerification)).toMatchObject({
      primaryBindingCount: 1,
      unverifiablePrimaryBindingCount: 0,
    });
    expectCorruptBinding(
      lazyVerification.getCorePrimaryClaudeSessionBinding(claudeOwner(sessionId)),
      "primary",
    );
    expect(getCoreRetentionDiagnostics(lazyVerification)).toMatchObject({
      primaryBindingCount: 1,
      unverifiablePrimaryBindingCount: 0,
      orphanSucceededAttemptCount: 0,
    });
  });

  it("recovers primary outcomes and rejects stale promotion races", async () => {
    await using temp = await temporaryTranscripts();
    const sessionId = "primary-recovery";
    const inputMessages = [{ role: "user", content: "recover" }] satisfies StoredMessageV1[];
    const manifest = buildCoreLineageManifestV2([
      syntheticManifestSegment(inputMessages, "recovery"),
    ]);
    const first = temp.openStore();
    const publishPending = (requestId: string, expectedBindingRevision: number | null) => {
      const binding = getPrimaryBinding(first, claudeOwner(sessionId));
      const { candidateSessionId, publication } = preparePrimaryPublication(first, {
        sessionId,
        requestId,
        manifest,
        messages: assistantReply(requestId),
        source: { sourceSessionId: binding?.claudeSessionId ?? null, expectedBindingRevision },
      });
      first.publishCorePrimaryClaudeSuccess(publication);
      return candidateSessionId;
    };
    const recoveredCandidate = publishPending("recover-pending", null);
    reservePrimaryAttempt(first, claudeReservation("crashed-owner", "crashed"));
    first.close();

    const recovered = temp.openStore();
    expect(getPrimaryBinding(recovered, claudeOwner(sessionId))?.claudeSessionId).toBe(
      recoveredCandidate,
    );
    expect(getPrimaryBinding(recovered, claudeOwner(sessionId))?.revision).toBe(1);
    expect(
      recovered.getCorePrimaryClaudeSessionAttempt(claudeAttempt("crashed-owner", "crashed"))
        ?.state,
    ).toBe("uncertain");
    const recoveredAttempt = reservePrimaryAttempt(
      recovered,
      claudeReservation("crashed-owner", "crashed"),
    );
    expect(recoveredAttempt.attemptIndex).toBe(2);
    expect(recoveredAttempt.state).toBe("active");
    expect(
      recovered.getCorePrimaryClaudeSessionAttempt(claudeAttempt("crashed-owner", "crashed"))
        ?.state,
    ).toBe("uncertain");
  });

  it("preserves primary fork and fresh-fallback parity across recovery collisions", async () => {
    await using temp = await temporaryTranscripts();
    const sessionId = "primary-recovery-parity";
    const requestId = "recovered-request";
    const first = temp.openStore();
    reservePrimaryAttempt(first, claudeReservation(sessionId, requestId, 0));
    recordPrimaryAttemptOutcome(first, {
      ...claudeAttempt(sessionId, requestId, 0),
      state: "failed",
    });
    reservePrimaryAttempt(first, claudeReservation(sessionId, requestId, 1));
    first.close();

    const recovered = temp.openStore();
    expect(
      recovered.getCorePrimaryClaudeSessionAttempt(claudeAttempt(sessionId, requestId, 1))?.state,
    ).toBe("uncertain");
    const fork = reservePrimaryAttempt(recovered, claudeReservation(sessionId, requestId, 0));
    expect(fork.attemptIndex).toBe(2);
    recordPrimaryAttemptOutcome(recovered, {
      ...claudeAttempt(sessionId, requestId, fork.attemptIndex),
      state: "failed",
    });
    const freshFallback = reservePrimaryAttempt(
      recovered,
      claudeReservation(sessionId, requestId, 1),
    );
    expect(freshFallback.attemptIndex).toBe(3);
    expect(
      recovered.getCorePrimaryClaudeSessionAttempt(claudeAttempt(sessionId, requestId, 1))?.state,
    ).toBe("uncertain");
  });

  it("preserves lifecycle Panic identity after a primary recovery promotion failure", async () => {
    await using temp = await temporaryTranscripts();
    const requestId = "primary-recovery-panic";
    const sessionId = "primary-recovery-session";
    const inputMessages = [{ role: "user", content: "recover" }] satisfies StoredMessageV1[];
    const manifest = buildCoreLineageManifestV2([syntheticManifestSegment(inputMessages)]);
    const first = temp.openStore();
    const { publication } = preparePrimaryPublication(first, {
      sessionId,
      requestId,
      manifest,
      messages: assistantReply("ready"),
    });
    first.publishCorePrimaryClaudeSuccess(publication);
    first.close();
    temp.runRaw(`
      CREATE TRIGGER reject_primary_recovery_promotion
      BEFORE INSERT ON core_primary_claude_bindings
      BEGIN
        SELECT RAISE(ABORT, 'reject primary recovery promotion');
      END;
    `);
    expectRecoveryPanic(
      temp,
      "core_primary_claude.promotion_recovery_failed",
      "primary recovery lifecycle invariant",
    );
  });

  it("reports startup promotion rejection conservatively without claiming a CAS race", async () => {
    await using temp = await temporaryTranscripts();
    const sessionId = "recovery-rejected";
    const first = temp.openStore();
    const seeded = seedPrimaryBinding(first, "recovery-base", sessionId);
    const requestId = "recovery-pending";
    const inputMessages = [{ role: "user", content: "pending" }] satisfies StoredMessageV1[];
    const manifest = buildCoreLineageManifestV2([syntheticManifestSegment(inputMessages)]);
    const { publication } = preparePrimaryPublication(first, {
      sessionId,
      requestId,
      manifest,
      messages: assistantReply("pending response"),
      source: {
        sourceSessionId: seeded.binding.claudeSessionId,
        expectedBindingRevision: seeded.binding.revision,
      },
    });
    first.publishCorePrimaryClaudeSuccess({ ...publication, ...opusNativeSession });
    first.close();
    temp.runRaw(
      `UPDATE core_primary_claude_bindings SET revision = revision + 1
       WHERE request_client = 'discord' AND session_id = ? AND provider_id = 'claude-code'`,
      [sessionId],
    );
    const events: Array<{
      level: string;
      event: string;
      detail: Readonly<Record<string, unknown>>;
    }> = [];
    temp.openStore((level, event, detail) => {
      events.push({ level, event, detail });
    });

    expect(
      events.find(
        (entry) =>
          entry.event === "core_primary_claude.promotion_recovered" &&
          entry.detail["requestId"] === requestId,
      ),
    ).toMatchObject({
      level: "warn",
      detail: {
        reason: "promotion-rejected",
        outcome: "rejected",
        promoted: false,
      },
    });
    expect(events.some((entry) => entry.detail["reason"] === "binding-cas-lost")).toBe(false);
  });

  it("rolls back primary publication failures and bounds terminal attempts", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const sessionId = "primary-atomic";
    const inputMessages = [{ role: "user", content: "atomic" }] satisfies StoredMessageV1[];
    const manifest = buildCoreLineageManifestV2([syntheticManifestSegment(inputMessages)]);
    const { publication: publicationInput } = preparePrimaryPublication(store, {
      sessionId,
      requestId: "atomic-primary",
      manifest,
      messages: assistantReply("candidate"),
    });
    temp.runRaw(`CREATE TRIGGER reject_core_primary_success
      BEFORE UPDATE OF state ON core_primary_claude_attempts
      WHEN NEW.state = 'succeeded'
      BEGIN SELECT RAISE(ABORT, 'simulated primary success failure'); END`);
    const publication = store.publishCorePrimaryClaudeSuccess(publicationInput);
    expectFailure(publication, {
      _tag: "TranscriptStoreSqliteDriverFailure",
      code: "SQLITE_CONSTRAINT_TRIGGER",
    });
    expect(getRequestTranscript(store, { requestId: "atomic-primary" })?.providerState).toBeNull();
    expect(getPrimaryBinding(store, claudeOwner(sessionId))).toBeNull();

    temp.runRaw(`
      DROP TRIGGER reject_core_primary_success;
      CREATE TRIGGER steal_core_primary_success_fence
      AFTER UPDATE OF provider_state_json ON request_transcripts
      WHEN NEW.request_id = 'atomic-primary'
      BEGIN
        UPDATE core_primary_claude_attempts SET state = 'failed'
        WHERE request_id = NEW.request_id AND state = 'active';
      END;
    `);
    expect(resultError(store.publishCorePrimaryClaudeSuccess(publicationInput)).message).toContain(
      "lost its active attempt fence",
    );
    expect(getRequestTranscript(store, { requestId: "atomic-primary" })?.providerState).toBeNull();
    expect(
      store.getCorePrimaryClaudeSessionAttempt(claudeAttempt(sessionId, "atomic-primary"))?.state,
    ).toBe("active");
    recordPrimaryAttemptOutcome(store, {
      ...claudeAttempt(sessionId, "atomic-primary"),
      state: "failed",
    });
    reservePrimaryAttempt(store, claudeReservation(sessionId, "bounded-primary-active"));

    for (let attemptIndex = 1; attemptIndex <= 40; attemptIndex += 1) {
      reservePrimaryAttempt(store, claudeReservation(sessionId, "bounded-primary", attemptIndex));
      recordPrimaryAttemptOutcome(store, {
        ...claudeAttempt(sessionId, "bounded-primary", attemptIndex),
        state: "failed",
      });
    }
    store.close();
    const retained = temp.openRaw();
    expect(
      retained
        .query(
          `SELECT COUNT(*) AS count FROM core_primary_claude_attempts
           WHERE request_client = 'discord' AND session_id = ?`,
        )
        .get(sessionId),
    ).toEqual({ count: 33 });
    expect(
      retained
        .query(
          `SELECT state FROM core_primary_claude_attempts
           WHERE request_client = 'discord' AND session_id = ?
             AND request_id = 'bounded-primary-active'`,
        )
        .get(sessionId),
    ).toEqual({ state: "active" });
  });

  it("keeps corrupt named and primary bindings as immutable reservation fences", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const namedSessionId = "corrupt-named-fence";
    const primarySessionId = "corrupt-primary-fence";
    seedNamedBinding(store, "named-fence-head", namedSessionId);
    seedPrimaryBinding(store, "primary-fence-head", primarySessionId);

    const mutation = temp.openRaw();
    mutation.run(
      `UPDATE core_named_claude_bindings SET canonical_head_hash = 'corrupt'
       WHERE session_id = ?`,
      [namedSessionId],
    );
    mutation.run(
      `UPDATE core_primary_claude_bindings SET prefix_digest = 'corrupt'
       WHERE session_id = ?`,
      [primarySessionId],
    );

    expectCorruptBinding(
      store.getCoreNamedClaudeSessionBinding(claudeOwner(namedSessionId)),
      "named",
    );
    expectCorruptBinding(
      store.reserveCoreNamedClaudeSessionAttempt(
        claudeReservation(namedSessionId, "named-fence-reserve"),
      ),
      "named",
    );
    expectCorruptBinding(
      store.promoteCoreNamedClaudeSessionBinding(claudeAttempt(namedSessionId, "named-fence-head")),
      "named",
    );

    expectCorruptBinding(
      store.getCorePrimaryClaudeSessionBinding(claudeOwner(primarySessionId)),
      "primary",
    );
    expectCorruptBinding(
      store.reserveCorePrimaryClaudeSessionAttempt(
        claudeReservation(primarySessionId, "primary-fence-reserve"),
      ),
      "primary",
    );
    expectCorruptBinding(
      store.promoteCorePrimaryClaudeSessionBinding(
        claudeAttempt(primarySessionId, "primary-fence-head"),
      ),
      "primary",
    );

    expect(
      mutation
        .query("SELECT canonical_head_hash FROM core_named_claude_bindings WHERE session_id = ?")
        .get(namedSessionId),
    ).toEqual({ canonical_head_hash: "corrupt" });
    expect(
      mutation
        .query("SELECT prefix_digest FROM core_primary_claude_bindings WHERE session_id = ?")
        .get(primarySessionId),
    ).toEqual({ prefix_digest: "corrupt" });
    expect(
      mutation
        .query(
          `SELECT COUNT(*) AS count FROM core_named_claude_attempts
           WHERE session_id = ? AND request_id = ?`,
        )
        .get(namedSessionId, "named-fence-reserve"),
    ).toEqual({ count: 0 });
    expect(
      mutation
        .query(
          `SELECT COUNT(*) AS count FROM core_primary_claude_attempts
           WHERE session_id = ? AND request_id = ?`,
        )
        .get(primarySessionId, "primary-fence-reserve"),
    ).toEqual({ count: 0 });
    expect(
      mutation
        .query(
          `SELECT state FROM core_named_claude_attempts
           WHERE session_id = ? AND request_id = ?`,
        )
        .get(namedSessionId, "named-fence-head"),
    ).toEqual({ state: "succeeded" });
    expect(
      mutation
        .query(
          `SELECT state FROM core_primary_claude_attempts
           WHERE session_id = ? AND request_id = ?`,
        )
        .get(primarySessionId, "primary-fence-head"),
    ).toEqual({ state: "succeeded" });
  });

  it("rolls back a reserved named attempt when retention pruning fails", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const sessionId = "named-reserve-atomicity";
    for (let attemptIndex = 0; attemptIndex < 32; attemptIndex += 1) {
      reserveNamedAttempt(
        store,
        claudeReservation(sessionId, `terminal-${attemptIndex}`, attemptIndex),
      );
      recordNamedAttemptOutcome(store, {
        ...claudeAttempt(sessionId, `terminal-${attemptIndex}`, attemptIndex),
        state: "failed",
      });
    }

    const mutation = temp.openRaw();
    mutation.run(
      `INSERT INTO core_named_claude_attempts
       SELECT product, request_client, session_id, provider_id, source_terminal_request_id,
              source_canonical_head_hash, source_canonical_message_count,
              execution_scope_hash_version, execution_scope_hash, 'overflow', 100,
              candidate_session_id, source_session_id, expected_binding_revision, state,
              terminal_request_id, terminal_canonical_head_hash,
              terminal_canonical_message_count, native_cwd, native_last_modified,
              native_context_tokens, native_context_max_tokens, last_model_specifier,
              last_reasoning, created_ts, updated_ts
       FROM core_named_claude_attempts LIMIT 1`,
    );
    mutation.run(`
      CREATE TRIGGER fail_named_attempt_prune
      BEFORE DELETE ON core_named_claude_attempts
      BEGIN
        SELECT RAISE(ABORT, 'simulated retention prune failure');
      END
    `);

    const failedReservation = store.reserveCoreNamedClaudeSessionAttempt(
      claudeReservation(sessionId, "must-roll-back", 101),
    );
    expectFailure(failedReservation, {
      _tag: "TranscriptStoreSqliteDriverFailure",
      code: "SQLITE_CONSTRAINT_TRIGGER",
    });
    expect(
      mutation
        .query(
          "SELECT COUNT(*) AS count FROM core_named_claude_attempts WHERE request_id = 'must-roll-back'",
        )
        .get(),
    ).toEqual({ count: 0 });
  });
});
