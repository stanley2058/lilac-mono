import { describe, expect, it, setSystemTime } from "bun:test";
import { Database } from "bun:sqlite";

import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { Panic, Result, type Result as ResultType } from "better-result";
import { HEARTBEAT_SESSION_ID } from "@stanley2058/lilac-surface-contracts/heartbeat-session";
import {
  buildCoreLineageManifestV2,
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

import type { ResourceId } from "../src/resource/contracts";
import { migratedTranscriptDb } from "./helpers/migrated-transcript-db";
import {
  CORE_SURFACE_PROJECTION_FORMAT_VERSION,
  computeCorePrimaryClaudeTerminalHead,
  CoreOwnedBlobIntegrityError,
  type CoreStoredLineageManifestV2,
  type CoreClaudeAttemptMutationError,
  type CoreClaudeBindingReadError,
  SqliteTranscriptStore,
  TranscriptStoreSqliteDriverFailure,
} from "../src/transcript-store";
import {
  hashCanonicalStoredMessagesV2,
  normalizeStoredMessagesV1,
} from "../src/transcript-persistence-codec";

function resultError<T, E>(result: ResultType<T, E>): E {
  if (result.status === "ok") throw new Error("expected Result error");
  return result.error;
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
        messageDigest: hashCanonicalStoredMessagesV2(messages).unwrap().hash,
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
  const blobStore = (await createMemoryBlobStore()).unwrap();
  const upload = (
    await blobStore.startUpload({
      source: new TextEncoder().encode(text),
      retention: { kind: "durable" },
    })
  ).unwrap();
  const blob = (await upload.completion).unwrap();
  return {
    blobStore,
    blob,
    async [Symbol.asyncDispose]() {
      (await blobStore.close({ deadlineAtMs: Date.now() + 1_000 })).unwrap();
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
    terminalCanonicalHeadHash: hashCanonicalStoredMessagesV2(terminal).unwrap().hash,
    terminalCanonicalMessageCount: terminal.length,
    providerState: claudeProviderState,
    ...sonnetNativeSession,
  };
}

/** The caller publishes the result. */
function preparePrimaryPublication(
  store: SqliteTranscriptStore,
  input: {
    sessionId: string;
    requestId: string;
    manifest: CoreLineageManifestV2;
    messages: readonly StoredMessageV1[];
    source?: { sourceSessionId: string | null; expectedBindingRevision: number | null };
  },
) {
  const { sessionId, requestId, manifest, messages, source } = input;
  const reservation = { ...claudeReservation(sessionId, requestId), ...source };
  store.reserveCorePrimaryClaudeSessionAttempt(reservation).unwrap();
  saveTranscript(store, requestId, sessionId, messages, { corePrimaryLineage: manifest });
  const transcript = store.getRequestTranscript({ requestId }).unwrap();
  if (!transcript?.transcriptDigest) throw new Error(`terminal transcript missing: ${requestId}`);
  const head = computeCorePrimaryClaudeTerminalHead({
    manifest,
    requestId,
    transcriptDigest: transcript.transcriptDigest,
    responseMessageCount: messages.length,
    providerState: claudeProviderState,
  }).unwrap();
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
  const manifest = buildCoreLineageManifestV2([syntheticManifestSegment(inputMessages)]).unwrap();
  const responseMessages = assistantReply(`response:${requestId}`);
  const { publication } = preparePrimaryPublication(store, {
    sessionId,
    requestId,
    manifest,
    messages: responseMessages,
  });
  store.publishCorePrimaryClaudeSuccess(publication);
  expect(
    store.promoteCorePrimaryClaudeSessionBinding(claudeAttempt(sessionId, requestId)).unwrap(),
  ).toBe(true);
  const binding = store.getCorePrimaryClaudeSessionBinding(claudeOwner(sessionId)).unwrap();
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
  store.reserveCoreNamedClaudeSessionAttempt(claudeReservation(sessionId, requestId)).unwrap();
  saveTranscript(store, requestId, sessionId, messages, { requestClient: "unknown" }).unwrap();
  store.publishCoreNamedClaudeSuccess(namedPublication(sessionId, requestId, messages)).unwrap();
  return claudeAttempt(sessionId, requestId);
}

function checkpointSegment(requestId: string, messages: readonly StoredMessageV1[]) {
  return {
    atoms: [
      {
        kind: "checkpoint" as const,
        requestId,
        transcriptDigest: hashCanonicalStoredMessagesV2(messages).unwrap().hash,
      },
    ],
    canonicalMessages: messages,
  };
}

function seedNamedBinding(store: SqliteTranscriptStore, requestId: string, sessionId: string) {
  expect(
    store
      .promoteCoreNamedClaudeSessionBinding(
        prepareNamedBindingPromotion(store, requestId, sessionId),
      )
      .unwrap(),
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

  it("roundtrips transcripts without mutating tool inputs or outputs", async () => {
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
          {
            type: "tool-call",
            toolCallId: "call-2",
            toolName: "edit_file",
            input: '{"path":"note.txt"',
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
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "bash",
            output: { type: "error-text", value: "second result" },
          },
        ],
      },
      { role: "assistant", content: "a1" },
    ] satisfies StoredMessageV1[];
    const expected = structuredClone(messages);
    saveTranscript(store, "r1", "chan", messages, { finalText: "done", modelLabel: "test-model" });
    linkDiscordOutputs(store, "r1", "chan", "bot-1");

    const snapshot = store.getTranscriptBySurfaceMessage(discordRef("chan", "bot-1")).unwrap();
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
    saveTranscript(store, "undefined-tool-fields", "chan", messages).unwrap();

    const normalized = normalizeStoredMessagesV1(messages);
    if (!normalized) throw new Error("expected valid normalized stored messages");
    expect(
      store.getRequestTranscript({ requestId: "undefined-tool-fields" }).unwrap()?.messages,
    ).toEqual(normalized);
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

    expect(store.getTranscriptBySurfaceMessage(ref).unwrap()?.requestId).toBe("first");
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

    const latest = store.getLatestTranscriptBySession({ sessionId: "sub:s:1:r1" }).unwrap();
    expect(latest).not.toBeNull();
    expect(latest?.requestId).toBe("r2");
    expect(latest?.finalText).toBe("second");
    expect(
      store
        .getLatestTranscriptBySession({ sessionId: "sub:s:1:r1", excludeRequestId: "r2" })
        .unwrap()?.requestId,
    ).toBe("r1");
  });

  it("leaves a request out of the latest named transcript", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const named = { requestClient: "discord", sessionId: "sub:s:named:audit" } as const;
    for (const requestId of ["earlier", "own"]) {
      saveTranscript(store, requestId, named.sessionId, assistantReply(requestId), {
        stableNamedRequestClient: named.requestClient,
      });
    }
    const latest = (excludeRequestId?: string) =>
      store
        .getLatestCompleteNamedTranscript({
          ...named,
          ...(excludeRequestId ? { excludeRequestId } : {}),
        })
        .unwrap()?.requestId;
    expect(latest()).toBe("own");
    expect(latest("own")).toBe("earlier");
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
    expect(store.getTranscriptBySurfaceMessage(output).unwrap()?.contextMeta).toEqual(
      compactionMeta,
    );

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

  it("keeps one transcript of a session that holds its whole history in the newest", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const read = (requestId: string) => store.getRequestTranscript({ requestId }).unwrap();
    saveTranscript(store, "elsewhere", "chan", assistantReply("other"));
    for (const requestId of ["wake-1", "wake-2", "held"])
      saveTranscript(store, requestId, "heartbeat", assistantReply(requestId));
    linkDiscordOutputs(store, "wake-1", "chan", "sent");
    const raw = temp.openRaw();
    raw.run("PRAGMA foreign_keys = OFF");
    raw.run(
      "INSERT INTO core_lineage_request_refs VALUES ('elsewhere', 0, 0, 'request', 'held', 'digest')",
    );

    saveTranscript(store, "handoff", "chan", assistantReply("sent"));
    const sent = discordRef("chan", "sent");
    store.linkSurfaceMessagesToRequest({
      requestId: "handoff",
      created: [sent],
      last: sent,
      fromRequestId: "wake-1",
    });
    saveTranscript(store, "wake-3", "heartbeat", assistantReply("wake-3"), {
      replacesSessionHistory: true,
    });

    expect([read("wake-1"), read("wake-2")]).toEqual([null, null]);
    for (const requestId of ["elsewhere", "held", "handoff", "wake-3"])
      expect(read(requestId)?.requestId).toBe(requestId);
    expect(store.getTranscriptBySurfaceMessage(sent).unwrap()?.requestId).toBe("handoff");

    // Only the request that has a link can give it away.
    store.linkSurfaceMessagesToRequest({
      requestId: "wake-3",
      created: [sent],
      last: sent,
      fromRequestId: "wake-2",
    });
    expect(store.getTranscriptBySurfaceMessage(sent).unwrap()?.requestId).toBe("handoff");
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
    const manifest = buildCoreLineageManifestV2([
      syntheticManifestSegment(manifestMessages),
    ]).unwrap();
    saveTranscript(store, "lineage-owner", "chan", assistantReply("before lineage"), {
      finalText: "before lineage",
      corePrimaryLineage: manifest,
    });
    saveTranscript(store, "provider-owner", "chan", assistantReply("before provider"), {
      finalText: "before provider",
      providerState: { lastFamily: "ai-sdk", containsCrossFamilyTurns: false },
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

    const lineageSave = saveTranscript(
      store,
      "lineage-owner",
      "chan",
      assistantReply("after lineage"),
      { finalText: "after lineage", corePrimaryLineage: manifest },
    );
    expectFailure(lineageSave, { _tag: "MalformedSerialization" });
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
    ).toEqual([{ record_id: "lineage-owner", field: "manifest_json" }]);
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
      corePrimaryLineage: buildCoreLineageManifestV2([syntheticManifestSegment(messages)]).unwrap(),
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
    saveTranscript(store, "overwrite", "session", assistantReply("first")).unwrap();
    temp.runRaw("UPDATE request_transcripts SET messages_json = '{' WHERE request_id = ?", [
      "overwrite",
    ]);

    saveTranscript(store, "overwrite", "session", assistantReply("second")).unwrap();
    expect(store.getRequestTranscript({ requestId: "overwrite" }).unwrap()?.messages).toEqual(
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
    saveTranscript(store, "retained-before-failure", "chan", assistantReply("first")).unwrap();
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
    store.unlinkSurfaceMessage(discordRef("chan", "deleted")).unwrap();
    temp.runRaw("UPDATE request_transcripts SET updated_ts = 0 WHERE request_id = ?", ["first"]);
    saveTranscript(store, "second", "chan", [{ role: "user", content: "second" }]);

    const raw = temp.openRaw();
    expect(raw.query("SELECT request_id FROM request_transcripts").all()).toEqual([
      { request_id: "second" },
    ]);
    expect(raw.query("SELECT message_id FROM surface_message_to_request").all()).toEqual([]);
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
    store.unlinkSurfaceMessage(discordRef("chan", "deleted")).unwrap();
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

  it.each(["age", "count"])(
    "keeps the heartbeat's latest row past the limit of %s",
    async (limit) => {
      await using temp = await temporaryTranscripts();
      const unlimited = { kind: "unlimited" } as const;
      const store = temp.openStore(undefined, undefined, {
        retention: {
          maxAgeMs: limit === "age" ? { kind: "bounded", value: 1_000 } : unlimited,
          maxRequests: limit === "count" ? { kind: "bounded", value: 1 } : unlimited,
        },
      });
      const raw = temp.openRaw();
      const age = () => raw.run("UPDATE request_transcripts SET updated_ts = updated_ts - 10000");
      for (const requestId of ["older-wake", "latest-wake"]) {
        saveTranscript(store, requestId, HEARTBEAT_SESSION_ID, assistantReply(requestId));
        age();
      }
      saveTranscript(store, "elsewhere", "chan", assistantReply("other"));

      expect(
        raw.query("SELECT request_id FROM request_transcripts ORDER BY request_id").all(),
      ).toEqual([{ request_id: "elsewhere" }, { request_id: "latest-wake" }]);
    },
  );

  it("preserves another answer's mapping when a stale relay discards its reference", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    saveTranscript(store, "owner", "chan", assistantReply("retained"), {
      contextMeta: compactionMeta,
    });
    linkDiscordOutputs(store, "owner", "chan", "shared");
    const ref = discordRef("chan", "shared");
    store.unlinkSurfaceMessage({ ...ref, requestId: "stale" }).unwrap();
    expect(store.getTranscriptBySurfaceMessage(ref).unwrap()?.requestId).toBe("owner");
  });

  it("preserves split-output checkpoints until the final mapping is unlinked", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    saveTranscript(store, "checkpoint", "chan", assistantReply("checkpoint"), {
      contextMeta: compactionMeta,
    });
    linkDiscordOutputs(store, "checkpoint", "chan", "m1", "m2");

    expect(store.unlinkSurfaceMessage(discordRef("chan", "m1")).unwrap()).toEqual({
      requestId: "checkpoint",
      checkpointDeleted: false,
    });
    expect(store.getTranscriptBySurfaceMessage(discordRef("chan", "m2")).unwrap()?.requestId).toBe(
      "checkpoint",
    );
    expect(store.unlinkSurfaceMessage(discordRef("chan", "m2")).unwrap()).toEqual({
      requestId: "checkpoint",
      checkpointDeleted: true,
    });
    expect(store.unlinkSurfaceMessage(discordRef("chan", "m2")).unwrap()).toEqual({
      checkpointDeleted: false,
    });
    expect(store.getLatestTranscriptBySession({ sessionId: "chan" }).unwrap()).toBeNull();
  });

  it("reads the row that was stored before the one of a request", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const before = (beforeRequestId?: string) =>
      store.getLatestTranscriptBySession({ sessionId: "chan", beforeRequestId }).unwrap()
        ?.requestId;
    saveTranscript(store, "first", "chan", assistantReply("first"));
    saveTranscript(store, "elsewhere", "other", assistantReply("elsewhere"));
    saveTranscript(store, "second", "chan", assistantReply("second"));

    expect(before()).toBe("second");
    expect(before("second")).toBe("first");
    expect(before("first")).toBeUndefined();
  });

  it("does not delete ordinary transcripts when their final mapping is unlinked", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    saveTranscript(store, "ordinary", "chan", assistantReply("ordinary"));
    linkDiscordOutputs(store, "ordinary", "chan", "m1");

    expect(store.unlinkSurfaceMessage(discordRef("chan", "m1")).unwrap()).toEqual({
      requestId: "ordinary",
      checkpointDeleted: false,
    });
    expect(store.getLatestTranscriptBySession({ sessionId: "chan" }).unwrap()?.requestId).toBe(
      "ordinary",
    );
  });

  it("retains deleted aliases for history without advertising them as live output", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const preview = discordRef("chan", "preview");
    const final = discordRef("chan", "final");
    saveTranscript(store, "request", "chan", assistantReply("answer"), {
      finalText: "answer",
    }).unwrap();
    linkDiscordOutputs(store, "request", "chan", "preview", "final", "retracted");
    store.unlinkSurfaceMessage(preview).unwrap();
    store.unlinkSurfaceMessage(discordRef("chan", "retracted")).unwrap();
    linkDiscordOutputs(store, "request", "chan", "preview");
    expect(store.getTranscriptBySurfaceMessage(preview).unwrap()?.requestId).toBe("request");
    expect(store.listSurfaceMessagesForRequest({ requestId: "request" })).toEqual([final]);
    expect(store.listRecentAgentWrites().map((row) => row.messageId)).toEqual(["final"]);
    expect(store.listDiscoveryRecords()[0]?.surfaceRefs).toEqual([final]);
    store.unlinkSurfaceMessage(final).unwrap();
    expect(store.getTranscriptBySurfaceMessage(final).unwrap()?.requestId).toBe("request");
    expect(store.listSurfaceMessagesForRequest({ requestId: "request" })).toEqual([]);
    expect(store.listRecentAgentWrites()).toEqual([]);
    expect(store.listDiscoveryRecords()[0]?.surfaceRefs).toEqual([]);
  });

  it("preserves deleted aliases across reopen", async () => {
    await using temp = await temporaryTranscripts();
    const original = temp.openStore();
    const ref = discordRef("chan", "output");
    saveTranscript(original, "request", "chan", assistantReply("answer")).unwrap();
    linkDiscordOutputs(original, "request", "chan", "output");
    original.unlinkSurfaceMessage(ref).unwrap();
    original.close();
    const reopened = temp.openStore();
    expect(reopened.listSurfaceMessagesForRequest({ requestId: "request" })).toEqual([]);
    expect(reopened.getTranscriptBySurfaceMessage(ref).unwrap()?.requestId).toBe("request");
  });

  it("expires deleted orphan aliases using the configured transcript age limit", async () => {
    await using temp = await temporaryTranscripts();
    let maxAgeMs: RetentionLimit = { kind: "unlimited" };
    const store = temp.openStore(undefined, undefined, {
      getRetention: () => ({ maxAgeMs, maxRequests: { kind: "unlimited" } }),
    });
    const save = (requestId: string) =>
      saveTranscript(store, requestId, "chan", assistantReply("answer")).unwrap();
    save("retained");
    for (const requestId of ["expired-orphan", "recent-orphan", "live-orphan", "retained"]) {
      linkDiscordOutputs(store, requestId, "chan", requestId);
      if (requestId !== "live-orphan")
        store.unlinkSurfaceMessage(discordRef("chan", requestId)).unwrap();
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

    expect(store.deleteUnlinkedCheckpointCandidate({ requestId: "unlinked" }).unwrap()).toBe(true);
    expect(store.deleteUnlinkedCheckpointCandidate({ requestId: "linked" }).unwrap()).toBe(false);
    expect(store.getLatestTranscriptBySession({ sessionId: "chan" }).unwrap()?.requestId).toBe(
      "linked",
    );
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
    expect(
      second.getRequestTranscript({ requestId: "loaded-prefix" }).unwrap()?.loadedCatalogIds,
    ).toEqual(["mcp_alpha", "mcp_zeta"]);
    expect(
      second.getRequestTranscript({ requestId: "empty-prefix" }).unwrap()?.loadedCatalogIds,
    ).toEqual([]);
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
    store
      .reserveCoreNamedClaudeSessionAttempt({
        ...claudeReservation(sessionId, "candidate-1"),
        executionScopeHash: "scope-a",
        candidateSessionId: firstCandidate,
      })
      .unwrap();
    const firstTerminal = [
      ...sourceMessages,
      { role: "assistant", content: "first answer" },
    ] satisfies StoredMessageV1[];
    saveTranscript(store, "candidate-1", sessionId, firstTerminal, { requestClient: "unknown" });
    store.publishCoreNamedClaudeSuccess({
      ...namedPublication(sessionId, "candidate-1", firstTerminal),
      lastReasoning: "low",
    });
    expect(
      store.promoteCoreNamedClaudeSessionBinding(claudeAttempt(sessionId, "candidate-1")).unwrap(),
    ).toBe(true);
    const base = store.getCoreNamedClaudeSessionBinding(claudeOwner(sessionId)).unwrap();
    expect(base?.claudeSessionId).toBe(firstCandidate);
    expect(base?.revision).toBe(1);

    const reserveCompeting = (requestId: string) =>
      store
        .reserveCoreNamedClaudeSessionAttempt({
          ...claudeReservation(sessionId, requestId),
          executionScopeHash: "scope-a",
          sourceSessionId: firstCandidate,
          expectedBindingRevision: 1,
        })
        .unwrap();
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
    expect(
      store.promoteCoreNamedClaudeSessionBinding(claudeAttempt(sessionId, "candidate-2")).unwrap(),
    ).toBe(true);
    expect(
      store
        .promoteCoreNamedClaudeSessionBinding(claudeAttempt(sessionId, "candidate-stale"))
        .unwrap(),
    ).toBe(false);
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
    first
      .reserveCoreNamedClaudeSessionAttempt(claudeReservation(sessionId, "succeeded-pending"))
      .unwrap();
    first.publishCoreNamedClaudeSuccess(namedPublication(sessionId, "succeeded-pending", terminal));
    first
      .reserveCoreNamedClaudeSessionAttempt(
        claudeReservation("sub:parent:named:crashed", "crash-left"),
      )
      .unwrap();
    saveTranscript(first, "crash-left", "sub:parent:named:crashed", terminal, {
      requestClient: "unknown",
    });
    first.close();

    const recovered = temp.openStore();
    expect(
      recovered.getCoreNamedClaudeSessionBinding(claudeOwner(sessionId)).unwrap()
        ?.terminalRequestId,
    ).toBe("succeeded-pending");
    expect(
      recovered.getCoreNamedClaudeSessionAttempt(
        claudeAttempt("sub:parent:named:crashed", "crash-left"),
      )?.state,
    ).toBe("uncertain");
    const recoveredAttempt = recovered
      .reserveCoreNamedClaudeSessionAttempt(
        claudeReservation("sub:parent:named:crashed", "crash-left"),
      )
      .unwrap();
    expect(recoveredAttempt.attemptIndex).toBe(2);
    expect(recoveredAttempt.state).toBe("active");
    expect(
      recovered.getCoreNamedClaudeSessionAttempt(
        claudeAttempt("sub:parent:named:crashed", "crash-left"),
      )?.state,
    ).toBe("uncertain");
    expect(
      recovered
        .getLatestCompleteNamedTranscript({
          requestClient: "discord",
          sessionId: "sub:parent:named:crashed",
        })
        .unwrap(),
    ).toBeNull();
    const crashTranscript = recovered.getRequestTranscript({ requestId: "crash-left" }).unwrap();
    expect(crashTranscript?.providerState).toBeNull();
    expect(crashTranscript?.stableNamedRequestClient).toBeUndefined();

    const raw = temp.openRaw();
    raw.run("PRAGMA foreign_keys = ON");
    raw.run("DELETE FROM request_transcripts WHERE request_id = ?", ["succeeded-pending"]);
    raw.close();
    expect(recovered.getCoreNamedClaudeSessionBinding(claudeOwner(sessionId)).unwrap()).toBeNull();
  });

  it("cannot promote when the canonical terminal transcript was not durably saved", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const sessionId = "sub:parent:named:save-failure";
    store
      .reserveCoreNamedClaudeSessionAttempt(claudeReservation(sessionId, "missing-terminal"))
      .unwrap();
    expect(
      resultError(
        store.publishCoreNamedClaudeSuccess({
          ...namedPublication(sessionId, "missing-terminal", []),
          terminalCanonicalHeadHash: "not-saved",
          terminalCanonicalMessageCount: 2,
        }),
      ).message,
    ).toContain("failed publication verification");
    store
      .recordCoreNamedClaudeSessionAttemptOutcome({
        ...claudeAttempt(sessionId, "missing-terminal"),
        state: "failed",
      })
      .unwrap();
    expect(store.getCoreNamedClaudeSessionBinding(claudeOwner(sessionId)).unwrap()).toBeNull();
  });

  it("bounds terminal attempt metadata per exact named owner", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const sessionId = "sub:parent:named:bounded";
    store
      .reserveCoreNamedClaudeSessionAttempt(claudeReservation(sessionId, "bounded-active"))
      .unwrap();
    for (let attemptIndex = 0; attemptIndex < 40; attemptIndex += 1) {
      store
        .reserveCoreNamedClaudeSessionAttempt(
          claudeReservation(sessionId, "bounded-request", attemptIndex),
        )
        .unwrap();
      store
        .recordCoreNamedClaudeSessionAttemptOutcome({
          ...claudeAttempt(sessionId, "bounded-request", attemptIndex),
          state: "failed",
        })
        .unwrap();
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
    store.reserveCoreNamedClaudeSessionAttempt(claudeReservation(sessionId, requestId)).unwrap();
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
    const unpublished = store.getRequestTranscript({ requestId }).unwrap();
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
    expect(store.getRequestTranscript({ requestId }).unwrap()?.providerState).toBeNull();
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
      store.getLatestCompleteNamedTranscript({ requestClient: "discord", sessionId }).unwrap()
        ?.requestId,
    ).toBe("discord-marked");
    expect(
      store.getLatestCompleteNamedTranscript({ requestClient: "github", sessionId }).unwrap()
        ?.requestId,
    ).toBe("github-marked");
    expect(
      store.getLatestCompleteNamedTranscript({ requestClient: "web", sessionId }).unwrap(),
    ).toBeNull();
    expect(
      store
        .getLatestCompleteNamedTranscript({
          requestClient: "discord",
          sessionId: "sub:parent:named:unmarked-only",
        })
        .unwrap(),
    ).toBeNull();
  });

  it.each([
    ["an unversioned", UNVERSIONED_SCHEMA_SQL],
    ["a schema 1", SCHEMA_V1_SQL],
  ])("refuses %s database without changing it", async (_, schema) => {
    await using temp = await temporaryTranscripts();
    temp.runRaw(schema);
    const dump = () => {
      const raw = temp.openRaw();
      return raw.query("SELECT name, sql FROM sqlite_master ORDER BY name").all();
    };
    const before = dump();

    expect(() => temp.openStore()).toThrow(
      /agent-transcripts\.db was written by a Lilac release from before 2026-11-30.*MIGRATIONS\.md/u,
    );
    expect(dump()).toEqual(before);
  });

  it("refuses a schema 14 database and keeps its transcripts", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    saveTranscript(store, "request", "chan", assistantReply("answer")).unwrap();
    store.close();
    temp.runRaw("UPDATE transcript_schema_migrations SET version = 14");

    expect(() => temp.openStore()).toThrow("build-36f8bfddc577-46383573740-1");
    expect(temp.openRaw().query("SELECT request_id FROM request_transcripts").all()).toEqual([
      { request_id: "request" },
    ]);
  });

  it("tells the messages of the first run from later ones, also in a file from before the column", async () => {
    await using temp = await temporaryTranscripts();
    const created = temp.openStore();
    linkDiscordOutputs(created, "request", "chan", "older-build");
    created.close();
    temp.runRaw("ALTER TABLE surface_message_to_request DROP COLUMN output_start");

    const store = temp.openStore();
    const later = discordRef("chan", "later-run");
    store.linkSurfaceMessagesToRequest({
      requestId: "request",
      created: [later],
      last: later,
      outputStart: "100-0",
    });
    linkDiscordOutputs(store, "request", "chan", "first-run");
    const ids = (firstRunOnly?: boolean) =>
      store
        .listSurfaceMessagesForRequest({ requestId: "request", firstRunOnly })
        .map((ref) => ref.messageId);

    expect(ids()).toEqual(["older-build", "later-run", "first-run"]);
    expect(ids(true)).toEqual(["older-build", "first-run"]);
  });

  it("lists the messages that a request had at an earlier time", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const linkAt = (at: number, messageId: string) => {
      setSystemTime(at);
      linkDiscordOutputs(store, "request", "chan", messageId);
    };
    linkAt(1_000, "preview");
    linkAt(3_000, "answer");
    store.unlinkSurfaceMessage(discordRef("chan", "preview")).unwrap();
    setSystemTime();
    const ids = (linkedAt?: number) =>
      store
        .listSurfaceMessagesForRequest({ requestId: "request", linkedAt })
        .map((ref) => ref.messageId);

    expect(ids(500)).toEqual([]);
    expect(ids(2_000)).toEqual(["preview"]);
    expect(ids(4_000)).toEqual(["answer"]);
    expect(ids()).toEqual(["answer"]);
  });

  it("keeps the time of a result that a repeated run stores again", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const saveAt = (at: number, text: string, extra: Parameters<typeof saveTranscript>[4] = {}) => {
      setSystemTime(at);
      saveTranscript(store, "request", "chan", assistantReply(text), {
        finalText: "Cancelled.",
        promptComposedTs: 500,
        ...extra,
      }).unwrap();
      setSystemTime();
      return store.getRequestTranscript({ requestId: "request" }).unwrap()?.updatedTs;
    };

    expect(saveAt(1_000, "answer")).toBe(1_000);
    expect(saveAt(2_000, "answer")).toBe(1_000);
    expect(saveAt(3_000, "longer answer")).toBe(3_000);
    expect(saveAt(4_000, "longer answer", { finalText: "Done." })).toBe(4_000);
    expect(saveAt(5_000, "longer answer", { finalText: "Done.", promptComposedTs: 4_500 })).toBe(
      5_000,
    );
  });

  it("keeps when a prompt was put together, also in a file from before the column", async () => {
    await using temp = await temporaryTranscripts();
    const created = temp.openStore();
    saveTranscript(created, "older-build", "chan", assistantReply("answer")).unwrap();
    created.close();
    temp.runRaw("ALTER TABLE request_transcripts DROP COLUMN prompt_composed_ts");

    const store = temp.openStore();
    const save = (promptComposedTs?: number) =>
      store
        .saveRequestTranscript({
          requestId: "request",
          sessionId: "chan",
          requestClient: "discord",
          messages: assistantReply("answer"),
          promptComposedTs,
        })
        .unwrap();
    const composedAt = (requestId: string) =>
      store.getRequestTranscript({ requestId }).unwrap()?.promptComposedTs;

    save(5);
    expect(composedAt("request")).toBe(5);
    save();
    expect(composedAt("request")).toBeUndefined();
    expect(composedAt("older-build")).toBeUndefined();
  });

  it("keeps which messages a prompt covered, also in a file from before the column", async () => {
    await using temp = await temporaryTranscripts();
    const created = temp.openStore();
    saveTranscript(created, "older-build", "chan", assistantReply("answer")).unwrap();
    created.close();
    temp.runRaw("ALTER TABLE request_transcripts DROP COLUMN prompt_message_ids_json");

    const store = temp.openStore();
    const save = (promptMessageIds?: readonly string[]) =>
      store
        .saveRequestTranscript({
          requestId: "request",
          sessionId: "chan",
          requestClient: "discord",
          messages: assistantReply("answer"),
          promptMessageIds,
        })
        .unwrap();
    const covered = (requestId: string) =>
      store.getRequestTranscript({ requestId }).unwrap()?.promptMessageIds;

    save(["1", "2"]);
    expect(covered("request")).toEqual(["1", "2"]);
    save([]);
    expect(covered("request")).toEqual([]);
    save();
    expect(covered("request")).toBeUndefined();
    expect(covered("older-build")).toBeUndefined();
  });

  it("returns the failure of an owned blob that SQLite refuses", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    temp.runRaw(
      "CREATE TRIGGER refuse BEFORE INSERT ON core_owned_blobs BEGIN SELECT RAISE(ABORT, 'database is full'); END",
    );
    expect(
      store.putCoreOwnedBlob({
        blob: durableBlob("refused", "refused"),
        mediaType: "text/plain",
        filename: "refused.txt",
      }),
    ).toMatchObject({
      status: "error",
      error: { _tag: "TranscriptStoreSqliteDriverFailure", operation: "put-core-owned-blob" },
    });
  });

  it("returns the failure of an owned blob that cannot be read", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    temp.runRaw("PRAGMA foreign_keys = OFF");
    temp.runRaw("ALTER TABLE core_owned_blobs RENAME TO unreadable");
    const blob = durableBlob("unread", "unread");
    const read = Result.gen(function* () {
      return Result.ok(yield* store.readCoreOwnedBlob(blob.objectId));
    });
    const failure = {
      status: "error",
      error: { _tag: "TranscriptStoreSqliteDriverFailure" },
    };
    expect(read).toMatchObject(failure);
    expect(
      store.putCoreOwnedBlob({ blob, mediaType: "text/plain", filename: "unread.txt" }),
    ).toMatchObject(failure);
  });

  it("keeps the first admitted surface projection and its owned blob immutable", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const blob = store
      .putCoreOwnedBlob({
        blob: durableBlob("owned attachment", "owned-attachment"),
        mediaType: "text/plain",
        filename: "attachment.txt",
      })
      .unwrap();
    const key = discordProjectionKey("guild:channel", "channel", "message-1");
    const first = store
      .admitCoreSurfaceProjection({
        ...key,
        canonicalMessages: [{ role: "user", content: "first text" }],
        sourceFacts: {
          author: { id: "author-1", name: "First Author" },
          reactions: ["one"],
          attachmentUrl: "https://first.invalid/attachment",
        },
        ownedBlobs: [blob],
      })
      .unwrap();
    const readmitted = store
      .admitCoreSurfaceProjection({
        ...key,
        canonicalMessages: [{ role: "user", content: "edited text" }],
        sourceFacts: {
          author: { id: "author-2", name: "Edited Author" },
          reactions: ["changed"],
          attachmentUrl: "https://edited.invalid/attachment",
        },
        ownedBlobs: [],
      })
      .unwrap();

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

    expect(temp.openStore().getCoreSurfaceProjection(key).unwrap()).toEqual(first);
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
    const retainedBlob = store
      .putCoreOwnedBlob({
        blob: durableBlob("retained", "retained"),
        mediaType: "text/plain",
        filename: "retained.txt",
      })
      .unwrap();
    const orphanBlob = store
      .putCoreOwnedBlob({
        blob: durableBlob("orphan", "orphan"),
        mediaType: "text/plain",
        filename: "orphan.txt",
      })
      .unwrap();
    const projectionKey = discordProjectionKey("discord:retention", "retention", "first-seen");
    store
      .admitCoreSurfaceProjection({
        ...projectionKey,
        canonicalMessages: [{ role: "user", content: "first seen" }],
        sourceFacts: {},
        ownedBlobs: [retainedBlob],
      })
      .unwrap();
    store.close();

    const reopened = temp.openStore();
    expect(reopened.getCoreSurfaceProjection(projectionKey).unwrap()?.ownedBlobs).toEqual([
      {
        ownerId: retainedBlob.ownerId,
        blob: retainedBlob.blob,
        mediaType: retainedBlob.mediaType,
        filename: retainedBlob.filename,
      },
    ]);
    expect(reopened.deleteCoreOwnedBlobIfUnreferenced({ ownerId: orphanBlob.ownerId })).toEqual(
      orphanBlob.blob,
    );
    const raw = temp.openRaw();
    expect(raw.query("SELECT owner_id FROM core_owned_blobs").all()).toEqual([
      { owner_id: retainedBlob.ownerId },
    ]);
    expect(raw.query("SELECT message_id FROM core_surface_projections").all()).toEqual([
      { message_id: "first-seen" },
    ]);
  });

  it("owns transcript blob references until transcript retention releases them", async () => {
    await using uploaded = await uploadDurableBlob("local read output");
    const { blobStore, blob } = uploaded;
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();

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
    ]).unwrap();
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
      (
        await store.maintainCoreOwnedBlobs({
          blobStore,
          limit: 8,
          now: Date.now() + 10 * 60 * 1_000,
        })
      ).unwrap(),
    ).toEqual({ inspected: 1, deleted: 1, retained: 0, failed: 0 });
    expect((await blobStore.open(blob)).status).toBe("error");
  });

  it("blocks new references while an unreferenced blob deletion is in progress", async () => {
    await using uploaded = await uploadDurableBlob("claimed local read");
    const { blobStore, blob } = uploaded;
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const owned = store
      .putCoreOwnedBlob({
        blob,
        mediaType: "text/plain",
        filename: "claimed.txt",
      })
      .unwrap();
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
    expect((await maintenance).unwrap()).toEqual({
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
    store
      .putCoreOwnedBlob({
        blob,
        mediaType: "text/plain",
        filename: "fenced.txt",
      })
      .unwrap();
    const firstMaintenanceNow = Date.now() + 10 * 60 * 1_000;

    expect(
      (
        await store.maintainCoreOwnedBlobs({
          blobStore: {
            delete: async () =>
              Result.err(
                new BlobDeleteFailed({
                  failure: new BlobAdapterFailure({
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
        })
      ).unwrap(),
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
      (
        await store.maintainCoreOwnedBlobs({
          blobStore,
          limit: 8,
          now: firstMaintenanceNow + 31 * 60 * 1_000,
        })
      ).unwrap(),
    ).toEqual({ inspected: 1, deleted: 1, retained: 0, failed: 0 });
  });

  it("fails explicitly for corrupt or missing owned projection blobs", async () => {
    await using temp = await temporaryTranscripts();
    const key = discordProjectionKey("surface", "session", "message");
    const first = temp.openStore();
    const blob = first
      .putCoreOwnedBlob({
        blob: durableBlob("blob bytes", "corrupt-blob"),
        mediaType: "text/plain",
        filename: "blob.txt",
      })
      .unwrap();
    first
      .admitCoreSurfaceProjection({
        ...key,
        canonicalMessages: [{ role: "user", content: "with blob" }],
        sourceFacts: {},
        ownedBlobs: [blob],
      })
      .unwrap();
    first.close();

    temp.runRaw("UPDATE core_owned_blobs SET blob_ref_json = ? WHERE owner_id = ?", [
      "{}",
      blob.ownerId,
    ]);
    const corrupt = temp.openStore();
    const corruptFailure = resultError(corrupt.getCoreSurfaceProjection(key));
    expect(corruptFailure).toBeInstanceOf(CoreOwnedBlobIntegrityError);
    expect(corruptFailure.message).toContain("failed validation");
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
    const missingFailure = resultError(missing.getCoreSurfaceProjection(key));
    expect(missingFailure).toBeInstanceOf(CoreOwnedBlobIntegrityError);
    expect(missingFailure.message).toContain("references a missing blob");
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

    const rejected = saveTranscript(
      store,
      "stored-lineage-owner",
      "session",
      assistantReply("owner"),
      { corePrimaryLineage: pendingManifest },
    );
    expect(resultError(rejected)).toMatchObject({
      _tag: "TranscriptTransactionConflict",
      reason: "lineage-invalid",
    });
    expect(
      store.getCorePrimaryLineageManifest({ requestId: "stored-lineage-owner" }).unwrap(),
    ).toBeNull();
  });

  it("computes missing request digests and rejects stale ones before returning atom metadata", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore(undefined, () => {});
    const messages = assistantReply("original");
    const digest = hashCanonicalStoredMessagesV2(messages).unwrap().hash;
    const request = { requestId: "source" };
    saveTranscript(store, request.requestId, "session", messages, {
      providerState: { lastFamily: "ai-sdk", containsCrossFamilyTurns: false },
    }).unwrap();
    temp.runRaw(
      "UPDATE request_transcripts SET transcript_digest = NULL WHERE request_id = 'source'",
    );
    expect(store.getCoreRequestAtomMetadata(request).unwrap()?.transcriptDigest).toBe(digest);

    temp.runRaw(
      "UPDATE request_transcripts SET transcript_digest = ?, messages_json = ? WHERE request_id = 'source'",
      [digest, JSON.stringify(assistantReply("changed"))],
    );
    expectFailure(store.getCoreRequestAtomMetadata(request), {
      _tag: "CorruptPersistedFields",
      issueCode: "digest-mismatch",
    });
  });

  it("roundtrips aligned manifests and exposes exact request atom metadata", async () => {
    await using temp = await temporaryTranscripts();
    const store = temp.openStore();
    const sourceResourceId = `r1_${"61".repeat(16)}` as ResourceId;
    const sourceResourceUri = `resource://${sourceResourceId}`;
    store
      .registerOrGet({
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
      })
      .unwrap();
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
    const metadata = store.getCoreRequestAtomMetadata({ requestId: "source" }).unwrap();
    expect(metadata).toEqual({
      requestId: "source",
      transcriptDigest: hashCanonicalStoredMessagesV2(sourceMessages).unwrap().hash,
      providerFamily: "claude-code",
      containsCrossFamilyTurns: true,
    });
    if (!metadata) throw new Error("expected request atom metadata");
    const atom = { kind: "request", ...metadata } as const;
    const requestAlias = {
      ...sessionScope,
      messageId: "source-output",
    } as const;
    store
      .admitCoreSurfaceProjection({
        ...requestAlias,
        projectionFormatVersion: CORE_SURFACE_PROJECTION_FORMAT_VERSION,
        canonicalMessages: [{ role: "assistant", content: "surface output" }],
        sourceFacts: {},
        ownedBlobs: [],
      })
      .unwrap();
    linkDiscordOutputs(store, "source", "session", "source-output");
    const manifest = manifestFor([atom], sourceMessages, [requestAlias]);
    saveTranscript(store, "destination", "session", sourceMessages, {
      corePrimaryLineage: manifest,
    });
    const storedManifest = store
      .getCorePrimaryLineageManifest({ requestId: "destination" })
      .unwrap();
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
      store
        .validateCorePrimaryLineageReferences({
          manifest: manifestFor([atom], transformedMetadataMessages, [requestAlias]),
          ...sessionScope,
        })
        .unwrap(),
    ).toBeNull();
    const differentResourceMessages = structuredClone(transformedMetadataMessages);
    differentResourceMessages[0]!.content[0]!.uri = `resource://r1_${"62".repeat(16)}`;
    expect(
      store
        .validateCorePrimaryLineageReferences({
          manifest: manifestFor([atom], differentResourceMessages, [requestAlias]),
          ...sessionScope,
        })
        .unwrap(),
    ).toBe("transformed-request-lineage");
    temp.runRaw("ALTER TABLE surface_message_to_request RENAME TO unreadable");
    expect(
      store.validateCorePrimaryLineageReferences({
        manifest: manifestFor([atom], transformedMetadataMessages, [requestAlias]),
        ...sessionScope,
      }),
    ).toMatchObject({
      status: "error",
      error: { _tag: "TranscriptStoreSqliteDriverFailure" },
    });
    temp.runRaw("ALTER TABLE unreadable RENAME TO surface_message_to_request");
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
        saveTranscript(store, "destination", "session", replacementMessages, {
          corePrimaryLineage: manifestFor([atom], replacementMessages, [requestAlias]),
        }),
      ).message,
    ).toContain("is immutable");

    expect(
      resultError(
        saveTranscript(store, "provider-mismatch", "session", sourceMessages, {
          corePrimaryLineage: manifestFor(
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
    expect(store.getRequestTranscript({ requestId: "wrong-scope" }).unwrap()).toBeNull();

    const ordinaryMessages = [
      { role: "assistant", content: "not a checkpoint" },
    ] satisfies StoredMessageV1[];
    saveTranscript(store, "ordinary", "session", ordinaryMessages);
    expect(
      resultError(
        saveTranscript(store, "invalid-checkpoint-owner", "session", ordinaryMessages, {
          corePrimaryLineage: buildCoreLineageManifestV2([
            checkpointSegment("ordinary", ordinaryMessages),
          ]).unwrap(),
        }),
      ).message,
    ).toContain("stale-checkpoint-lineage");

    saveTranscript(store, "unlinked-checkpoint", "session", ordinaryMessages, {
      contextMeta: compactionMeta,
    });
    const checkpointManifest = buildCoreLineageManifestV2([
      checkpointSegment("unlinked-checkpoint", ordinaryMessages),
    ]).unwrap();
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
    const blob = store
      .putCoreOwnedBlob({
        blob: durableBlob("retained", "lineage-retained"),
        mediaType: "text/plain",
        filename: "retained.txt",
      })
      .unwrap();
    const projectionKey = discordProjectionKey("discord:session", "session", "surface-message");
    store
      .admitCoreSurfaceProjection({
        ...projectionKey,
        canonicalMessages: [{ role: "user", content: "surface" }],
        sourceFacts: {
          segmentMessageIds: ["surface-message"],
          segmentDigest: hashCanonicalStoredMessagesV2([
            { role: "user", content: "surface" },
          ]).unwrap().hash,
        },
        ownedBlobs: [blob],
      })
      .unwrap();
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
    ]).unwrap();
    store
      .admitCoreSurfaceProjection({
        ...projectionKey,
        messageId: "kept",
        canonicalMessages: [{ role: "user", content: "kept" }],
        sourceFacts: {
          segmentMessageIds: ["kept", "deleted"],
          segmentDigest: hashCanonicalStoredMessagesV2([
            { role: "user", content: "kept\n\ndeleted" },
          ]).unwrap().hash,
        },
        ownedBlobs: [],
      })
      .unwrap();
    store
      .admitCoreSurfaceProjection({
        ...projectionKey,
        messageId: "missing-digest",
        canonicalMessages: [{ role: "user", content: "same" }],
        sourceFacts: { segmentMessageIds: ["missing-digest"] },
        ownedBlobs: [],
      })
      .unwrap();
    const validateSurface = (messageId: string, content: string) =>
      store
        .validateCorePrimaryLineageReferences({
          manifest: buildCoreLineageManifestV2([
            {
              atoms: [{ ...surfaceAtoms[0]!, messageId }],
              canonicalMessages: [{ role: "user", content }],
            },
            checkpoint,
          ]).unwrap(),
          ...sessionScope,
        })
        .unwrap();
    expect(validateSurface("kept", "kept")).toBe("regrouped-surface-lineage");
    expect(validateSurface("kept", "edited")).toBe("transformed-surface-lineage");
    expect(validateSurface("surface-message", "edited")).toBe("transformed-surface-lineage");
    expect(validateSurface("missing-digest", "same")).toBe("transformed-surface-lineage");
    saveTranscript(store, "destination", "session", destinationMessages, {
      corePrimaryLineage: manifest,
    });

    expect(store.unlinkSurfaceMessage(discordRef("session", "checkpoint-output")).unwrap()).toEqual(
      {
        requestId: "checkpoint",
        checkpointDeleted: false,
      },
    );
    expect(
      store
        .validateCorePrimaryLineageReferences({
          manifest,
          ...sessionScope,
        })
        .unwrap(),
    ).toBe("stale-checkpoint-lineage");
    expect(validateSurface("kept", "kept")).toBe("stale-checkpoint-lineage");
    expect(store.deleteUnlinkedCheckpointCandidate({ requestId: "checkpoint" }).unwrap()).toBe(
      false,
    );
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
    expect(store.deleteUnlinkedCheckpointCandidate({ requestId: "checkpoint" }).unwrap()).toBe(
      true,
    );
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
    ]).unwrap();
    const { candidateSessionId, head, publication } = preparePrimaryPublication(store, {
      sessionId,
      requestId: "primary-1",
      manifest,
      messages: assistantReply("answer"),
    });
    store.publishCorePrimaryClaudeSuccess(publication);
    expect(store.listSurfaceMessagesForRequest({ requestId: "primary-1" })).toEqual([]);
    expect(
      store.promoteCorePrimaryClaudeSessionBinding(claudeAttempt(sessionId, "primary-1")).unwrap(),
    ).toBe(true);
    expect(store.getCorePrimaryClaudeSessionBinding(claudeOwner(sessionId)).unwrap()).toMatchObject(
      {
        claudeSessionId: candidateSessionId,
        lineageVersion: 2,
        atomCount: head.atomCount,
        prefixDigest: head.prefixDigest,
        canonicalMessageCount: 2,
        revision: 1,
      },
    );
    expect(store.getRequestTranscript({ requestId: "primary-1" }).unwrap()?.providerState).toEqual(
      claudeProviderState,
    );

    const clean = store.getCorePrimaryClaudeSessionBinding(claudeOwner(sessionId)).unwrap();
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
    expect(
      store
        .promoteCorePrimaryClaudeSessionBinding(claudeAttempt(sessionId, "primary-winner"))
        .unwrap(),
    ).toBe(true);
    expect(
      store
        .promoteCorePrimaryClaudeSessionBinding(claudeAttempt(sessionId, "primary-stale"))
        .unwrap(),
    ).toBe(false);
    expect(
      store.getCorePrimaryClaudeSessionAttempt(claudeAttempt(sessionId, "primary-stale"))?.state,
    ).toBe("failed");

    const current = store.getCorePrimaryClaudeSessionBinding(claudeOwner(sessionId)).unwrap();
    expect(current?.terminalRequestId).toBe("primary-winner");
    temp.runRaw(
      "UPDATE core_primary_lineage_manifests SET manifest_json = 'corrupt' WHERE request_id = ?",
      ["primary-winner"],
    );
    store.close();
    const lazyVerification = temp.openStore();
    expectCorruptBinding(
      lazyVerification.getCorePrimaryClaudeSessionBinding(claudeOwner(sessionId)),
      "primary",
    );
    expect(
      temp.openRaw().query("SELECT terminal_request_id FROM core_primary_claude_bindings").all(),
    ).toEqual([{ terminal_request_id: "primary-winner" }]);
  });

  it("recovers primary outcomes and rejects stale promotion races", async () => {
    await using temp = await temporaryTranscripts();
    const sessionId = "primary-recovery";
    const inputMessages = [{ role: "user", content: "recover" }] satisfies StoredMessageV1[];
    const manifest = buildCoreLineageManifestV2([
      syntheticManifestSegment(inputMessages, "recovery"),
    ]).unwrap();
    const first = temp.openStore();
    const publishPending = (requestId: string, expectedBindingRevision: number | null) => {
      const binding = first.getCorePrimaryClaudeSessionBinding(claudeOwner(sessionId)).unwrap();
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
    first
      .reserveCorePrimaryClaudeSessionAttempt(claudeReservation("crashed-owner", "crashed"))
      .unwrap();
    first.close();

    const recovered = temp.openStore();
    expect(
      recovered.getCorePrimaryClaudeSessionBinding(claudeOwner(sessionId)).unwrap()
        ?.claudeSessionId,
    ).toBe(recoveredCandidate);
    expect(
      recovered.getCorePrimaryClaudeSessionBinding(claudeOwner(sessionId)).unwrap()?.revision,
    ).toBe(1);
    expect(
      recovered.getCorePrimaryClaudeSessionAttempt(claudeAttempt("crashed-owner", "crashed"))
        ?.state,
    ).toBe("uncertain");
    const recoveredAttempt = recovered
      .reserveCorePrimaryClaudeSessionAttempt(claudeReservation("crashed-owner", "crashed"))
      .unwrap();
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
    first
      .reserveCorePrimaryClaudeSessionAttempt(claudeReservation(sessionId, requestId, 0))
      .unwrap();
    first
      .recordCorePrimaryClaudeSessionAttemptOutcome({
        ...claudeAttempt(sessionId, requestId, 0),
        state: "failed",
      })
      .unwrap();
    first
      .reserveCorePrimaryClaudeSessionAttempt(claudeReservation(sessionId, requestId, 1))
      .unwrap();
    first.close();

    const recovered = temp.openStore();
    expect(
      recovered.getCorePrimaryClaudeSessionAttempt(claudeAttempt(sessionId, requestId, 1))?.state,
    ).toBe("uncertain");
    const fork = recovered
      .reserveCorePrimaryClaudeSessionAttempt(claudeReservation(sessionId, requestId, 0))
      .unwrap();
    expect(fork.attemptIndex).toBe(2);
    recovered
      .recordCorePrimaryClaudeSessionAttemptOutcome({
        ...claudeAttempt(sessionId, requestId, fork.attemptIndex),
        state: "failed",
      })
      .unwrap();
    const freshFallback = recovered
      .reserveCorePrimaryClaudeSessionAttempt(claudeReservation(sessionId, requestId, 1))
      .unwrap();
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
    const manifest = buildCoreLineageManifestV2([syntheticManifestSegment(inputMessages)]).unwrap();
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
    const manifest = buildCoreLineageManifestV2([syntheticManifestSegment(inputMessages)]).unwrap();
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
    const manifest = buildCoreLineageManifestV2([syntheticManifestSegment(inputMessages)]).unwrap();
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
    expect(
      store.getRequestTranscript({ requestId: "atomic-primary" }).unwrap()?.providerState,
    ).toBeNull();
    expect(store.getCorePrimaryClaudeSessionBinding(claudeOwner(sessionId)).unwrap()).toBeNull();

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
    expect(
      store.getRequestTranscript({ requestId: "atomic-primary" }).unwrap()?.providerState,
    ).toBeNull();
    expect(
      store.getCorePrimaryClaudeSessionAttempt(claudeAttempt(sessionId, "atomic-primary"))?.state,
    ).toBe("active");
    store
      .recordCorePrimaryClaudeSessionAttemptOutcome({
        ...claudeAttempt(sessionId, "atomic-primary"),
        state: "failed",
      })
      .unwrap();
    store
      .reserveCorePrimaryClaudeSessionAttempt(
        claudeReservation(sessionId, "bounded-primary-active"),
      )
      .unwrap();

    for (let attemptIndex = 1; attemptIndex <= 40; attemptIndex += 1) {
      store
        .reserveCorePrimaryClaudeSessionAttempt(
          claudeReservation(sessionId, "bounded-primary", attemptIndex),
        )
        .unwrap();
      store
        .recordCorePrimaryClaudeSessionAttemptOutcome({
          ...claudeAttempt(sessionId, "bounded-primary", attemptIndex),
          state: "failed",
        })
        .unwrap();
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
      store
        .reserveCoreNamedClaudeSessionAttempt(
          claudeReservation(sessionId, `terminal-${attemptIndex}`, attemptIndex),
        )
        .unwrap();
      store
        .recordCoreNamedClaudeSessionAttemptOutcome({
          ...claudeAttempt(sessionId, `terminal-${attemptIndex}`, attemptIndex),
          state: "failed",
        })
        .unwrap();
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
