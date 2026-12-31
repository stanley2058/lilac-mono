import { computeCoreLineagePrefixDigestV2 } from "@stanley2058/lilac-event-bus";

import {
  type PersistedCoreSurfaceProjectionRow,
  type PersistedDiscoveryRecordRow,
  type PersistedRecentAgentWriteRow,
  type PersistedResourceRecordRow,
  type PersistedSurfaceMessageLinkRow,
  type PersistedTranscriptRow,
} from "../../src/transcript-persistence-codec";

const fixtureMessages = '[{"role":"assistant","content":"fixture"}]';
const fixtureDigest = "93c6db2d3011fde9a57ceeace848a7457cd75442c516f82a7d966f60553b9614";
const fixtureResourceRow = {
  resource_id: `r1_${"12".repeat(16)}`,
  record_version: 1,
  origin_key:
    '{"attachmentId":"attachment","channelId":"channel","kind":"discord-attachment","messageId":"message","ordinal":0,"version":1}',
  origin_json:
    '{"version":1,"kind":"discord-attachment","channelId":"channel","messageId":"message","ordinal":0,"attachmentId":"attachment"}',
  filename: "fixture.txt",
  declared_media_type: "text/plain",
  detected_media_type: "text/plain",
  reported_byte_length: 7,
  created_ts: 1,
  cache_blob_ref_json: `{"version":1,"objectId":"b1_${"34".repeat(16)}","sha256":"${"56".repeat(32)}","byteLength":7}`,
  cache_cached_ts: 2,
  image_preview_json: null,
} as const satisfies PersistedResourceRecordRow;

export const resourceRecordRowCodecCases = {
  current: {
    input: { row: fixtureResourceRow, schemaVersion: 15, recordId: "current-resource" },
    outcome: "ok",
    provenance: "current",
  },
  legacy: {
    input: { row: fixtureResourceRow, schemaVersion: 6, recordId: "legacy-resource" },
    outcome: "error",
  },
  "missing-defaulted": {
    input: { row: null, schemaVersion: 9, recordId: "missing-resource" },
    outcome: "error",
  },
  "unsupported-version": {
    input: { row: fixtureResourceRow, schemaVersion: 16, recordId: "future-resource" },
    outcome: "error",
  },
  "malformed-serialization": {
    input: {
      row: { ...fixtureResourceRow, origin_json: "{" },
      schemaVersion: 9,
      recordId: "malformed-resource",
    },
    outcome: "error",
  },
  "corrupt-fields": {
    input: {
      row: { ...fixtureResourceRow, declared_media_type: "TEXT/PLAIN" },
      schemaVersion: 9,
      recordId: "corrupt-resource",
    },
    outcome: "error",
  },
} as const;

const fixtureTranscriptRow = {
  request_id: "fixture",
  session_id: "session",
  request_client: "discord",
  created_ts: 1,
  updated_ts: 2,
  model_label: null,
  final_text: null,
  messages_json: fixtureMessages,
  context_meta_json: null,
  provider_state_json: null,
  stable_named_request_client: null,
  transcript_digest: fixtureDigest,
  loaded_catalog_ids_json: null,
  prompt_composed_ts: null,
  prompt_message_ids_json: null,
} as const satisfies PersistedTranscriptRow;

const fixtureRecentAgentWriteRow = {
  request_id: "fixture",
  platform: "discord",
  channel_id: "session",
  message_id: "message",
  updated_ts: 2,
  final_text: "fixture",
} as const satisfies PersistedRecentAgentWriteRow;

const fixtureSurfaceMessageLinkRow = {
  request_id: "fixture",
  platform: "discord",
  channel_id: "session",
  message_id: "message",
} as const satisfies PersistedSurfaceMessageLinkRow;

export const surfaceMessageLinkRowCodecCases = {
  current: {
    input: { row: fixtureSurfaceMessageLinkRow, schemaVersion: 15, recordId: "current" },
    outcome: "ok",
    provenance: "current",
  },
  legacy: {
    input: { row: fixtureSurfaceMessageLinkRow, schemaVersion: 1, recordId: "legacy" },
    outcome: "ok",
    provenance: "migrated",
  },
  "missing-defaulted": {
    input: { row: null, schemaVersion: 9, recordId: "missing" },
    outcome: "error",
  },
  "unsupported-version": {
    input: { row: fixtureSurfaceMessageLinkRow, schemaVersion: 16, recordId: "unsupported" },
    outcome: "error",
  },
  "malformed-serialization": {
    input: {
      row: { ...fixtureSurfaceMessageLinkRow, request_id: 1 },
      schemaVersion: 9,
      recordId: "malformed",
    },
    outcome: "error",
  },
  "corrupt-fields": {
    input: {
      row: { ...fixtureSurfaceMessageLinkRow, platform: "future" },
      schemaVersion: 9,
      recordId: "corrupt",
    },
    outcome: "error",
  },
} as const;

export const recentAgentWriteRowCodecCases = {
  current: {
    input: { row: fixtureRecentAgentWriteRow, schemaVersion: 15, recordId: "current" },
    outcome: "ok",
    provenance: "current",
  },
  legacy: {
    input: { row: fixtureRecentAgentWriteRow, schemaVersion: 1, recordId: "legacy" },
    outcome: "ok",
    provenance: "migrated",
  },
  "missing-defaulted": {
    input: { row: null, schemaVersion: 9, recordId: "missing" },
    outcome: "error",
  },
  "unsupported-version": {
    input: { row: fixtureRecentAgentWriteRow, schemaVersion: 16, recordId: "unsupported" },
    outcome: "error",
  },
  "malformed-serialization": {
    input: {
      row: { ...fixtureRecentAgentWriteRow, updated_ts: "{" },
      schemaVersion: 9,
      recordId: "malformed",
    },
    outcome: "error",
  },
  "corrupt-fields": {
    input: {
      row: { ...fixtureRecentAgentWriteRow, platform: "future" },
      schemaVersion: 9,
      recordId: "corrupt",
    },
    outcome: "error",
  },
} as const;

const fixtureDiscoveryRecordRow = {
  request_id: "fixture",
  session_id: "session",
  request_client: "slack",
  updated_ts: 2,
  final_text: "fixture",
  surface_platform: "github",
  surface_channel_id: "owner/repo#1",
  surface_message_id: "1",
  surface_created_ts: 1,
} as const satisfies PersistedDiscoveryRecordRow;

export const discoveryRecordRowCodecCases = {
  current: {
    input: { row: fixtureDiscoveryRecordRow, schemaVersion: 15, recordId: "current" },
    outcome: "ok",
    provenance: "current",
  },
  legacy: {
    input: { row: fixtureDiscoveryRecordRow, schemaVersion: 1, recordId: "legacy" },
    outcome: "ok",
    provenance: "migrated",
  },
  "missing-defaulted": {
    input: { row: null, schemaVersion: 9, recordId: "missing" },
    outcome: "error",
  },
  "unsupported-version": {
    input: { row: fixtureDiscoveryRecordRow, schemaVersion: 16, recordId: "unsupported" },
    outcome: "error",
  },
  "malformed-serialization": {
    input: {
      row: { ...fixtureDiscoveryRecordRow, updated_ts: "{" },
      schemaVersion: 9,
      recordId: "malformed",
    },
    outcome: "error",
  },
  "corrupt-fields": {
    input: {
      row: { ...fixtureDiscoveryRecordRow, surface_message_id: null },
      schemaVersion: 9,
      recordId: "corrupt",
    },
    outcome: "error",
  },
} as const;

export const transcriptCompactionContextCodecCases = {
  current: {
    input: {
      raw: '{"type":"compaction","formatVersion":1}',
      schemaVersion: 15,
      recordId: "current",
    },
    outcome: "ok",
    provenance: "current",
  },
  legacy: {
    input: { raw: '{"type":"compaction","formatVersion":1}', schemaVersion: 1, recordId: "legacy" },
    outcome: "ok",
    provenance: "migrated",
  },
  "missing-defaulted": {
    input: { raw: null, schemaVersion: 9, recordId: "missing" },
    outcome: "ok",
    provenance: "missing-defaulted",
  },
  "unsupported-version": {
    input: { raw: null, schemaVersion: 16, recordId: "unsupported" },
    outcome: "error",
  },
  "malformed-serialization": {
    input: { raw: "{", schemaVersion: 9, recordId: "malformed" },
    outcome: "error",
  },
  "corrupt-fields": {
    input: {
      raw: '{"type":"compaction","formatVersion":2}',
      schemaVersion: 9,
      recordId: "corrupt",
    },
    outcome: "error",
  },
} as const;

export const transcriptProviderStateCodecCases = {
  current: {
    input: {
      raw: '{"lastFamily":"ai-sdk","containsCrossFamilyTurns":false}',
      schemaVersion: 15,
      recordId: "current",
    },
    outcome: "ok",
    provenance: "current",
  },
  legacy: {
    input: {
      raw: '{"lastFamily":"ai-sdk","containsCrossFamilyTurns":false}',
      schemaVersion: 1,
      recordId: "legacy",
    },
    outcome: "ok",
    provenance: "migrated",
  },
  "missing-defaulted": {
    input: { raw: null, schemaVersion: 9, recordId: "missing" },
    outcome: "ok",
    provenance: "missing-defaulted",
  },
  "unsupported-version": {
    input: { raw: null, schemaVersion: 16, recordId: "unsupported" },
    outcome: "error",
  },
  "malformed-serialization": {
    input: { raw: "{", schemaVersion: 9, recordId: "malformed" },
    outcome: "error",
  },
  "corrupt-fields": {
    input: { raw: '{"lastFamily":"future"}', schemaVersion: 9, recordId: "corrupt" },
    outcome: "error",
  },
} as const;

export const transcriptRowCodecCases = {
  current: {
    input: {
      row: {
        ...fixtureTranscriptRow,
        context_meta_json: '{"type":"compaction","formatVersion":1}',
        provider_state_json: '{"lastFamily":"ai-sdk","containsCrossFamilyTurns":false}',
        loaded_catalog_ids_json: '["mcp_docs_search"]',
      },
      schemaVersion: 15,
    },
    outcome: "ok",
    provenance: "current",
  },
  legacy: {
    input: { row: { ...fixtureTranscriptRow, transcript_digest: null }, schemaVersion: 1 },
    outcome: "ok",
    provenance: "migrated",
  },
  "missing-defaulted": {
    input: { row: fixtureTranscriptRow, schemaVersion: 15 },
    outcome: "ok",
    provenance: "missing-defaulted",
  },
  "unsupported-version": {
    input: { row: fixtureTranscriptRow, schemaVersion: 16 },
    outcome: "error",
  },
  "malformed-serialization": {
    input: { row: { ...fixtureTranscriptRow, messages_json: "{" }, schemaVersion: 9 },
    outcome: "error",
  },
  "corrupt-fields": {
    input: {
      row: { ...fixtureTranscriptRow, transcript_digest: "00".repeat(32) },
      schemaVersion: 9,
    },
    outcome: "error",
  },
} as const;

const fixtureNamedBindingRow = {
  request_client: "discord",
  session_id: "session",
  provider_id: "claude-code",
  binding_protocol_version: 1,
  provider_family: "claude-code",
  terminal_request_id: "request",
  canonical_hash_version: 2,
  canonical_head_hash: "11".repeat(32),
  canonical_message_count: 1,
  execution_scope_hash_version: 1,
  execution_scope_hash: "scope",
  claude_session_id: "00000000-0000-4000-8000-000000000001",
  native_cwd: "/workspace",
  native_last_modified: 1,
  native_context_tokens: 1,
  native_context_max_tokens: 2,
  last_model_specifier: "claude",
  last_reasoning: "medium",
  revision: 1,
  updated_ts: 1,
} as const;

export const transcriptStoreRowFixtures = {
  current: {
    input: {
      storeKind: "named-binding",
      row: fixtureNamedBindingRow,
      schemaVersion: 15,
      recordId: "current-binding",
    },
    outcome: "ok",
    provenance: "current",
  },
  legacy: {
    input: {
      storeKind: "named-binding",
      row: fixtureNamedBindingRow,
      schemaVersion: 4,
      recordId: "legacy-binding",
    },
    outcome: "ok",
    provenance: "migrated",
  },
  corrupt: {
    input: {
      storeKind: "named-binding",
      row: { ...fixtureNamedBindingRow, provider_family: "future-provider" },
      schemaVersion: 9,
      recordId: "corrupt-binding",
    },
    outcome: "error",
  },
} as const;

const fixtureProjectionRow = {
  request_client: "discord",
  surface_id: "discord:session",
  session_id: "session",
  message_id: "message",
  projection_format_version: 1,
  canonical_messages_json: fixtureMessages,
  source_facts_json: "{}",
  created_ts: 1,
} as const satisfies PersistedCoreSurfaceProjectionRow;

export const coreSurfaceProjectionRowCodecCases = {
  current: {
    input: { row: fixtureProjectionRow, schemaVersion: 15 },
    outcome: "ok",
    provenance: "current",
  },
  legacy: {
    input: { row: fixtureProjectionRow, schemaVersion: 2 },
    outcome: "ok",
    provenance: "migrated",
  },
  "missing-defaulted": {
    input: { row: null, schemaVersion: 9 },
    outcome: "ok",
    provenance: "missing-defaulted",
  },
  "unsupported-version": {
    input: { row: fixtureProjectionRow, schemaVersion: 16 },
    outcome: "error",
  },
  "malformed-serialization": {
    input: { row: { ...fixtureProjectionRow, source_facts_json: "{" }, schemaVersion: 9 },
    outcome: "error",
  },
  "corrupt-fields": {
    input: {
      row: {
        ...fixtureProjectionRow,
        source_facts_json: '{"bad":null,"nested":{"bad":null}}',
        projection_format_version: 2,
      },
      schemaVersion: 9,
    },
    outcome: "error",
  },
} as const;

const fixtureLineageAtom = {
  kind: "synthetic",
  source: "fixture",
  messageDigest: fixtureDigest,
} as const;
const fixtureManifest = {
  state: "complete",
  lineageVersion: 2,
  currentCanonicalStart: 0,
  segments: [
    {
      atoms: [fixtureLineageAtom],
      canonicalMessages: [{ role: "assistant", content: "fixture" }],
      canonicalStart: 0,
      canonicalEnd: 1,
      cumulativeAtomCount: 1,
      cumulativePrefixDigest: computeCoreLineagePrefixDigestV2([fixtureLineageAtom]),
    },
  ],
} as const;
const fixtureLineageRow = {
  request_id: "fixture",
  lineage_version: 2,
  manifest_json: JSON.stringify(fixtureManifest),
} as const;

export const coreLineageManifestRowCodecCases = {
  current: {
    input: { row: fixtureLineageRow, schemaVersion: 15 },
    outcome: "ok",
    provenance: "current",
  },
  legacy: {
    input: { row: fixtureLineageRow, schemaVersion: 2 },
    outcome: "ok",
    provenance: "migrated",
  },
  "missing-defaulted": {
    input: { row: null, schemaVersion: 9 },
    outcome: "ok",
    provenance: "missing-defaulted",
  },
  "unsupported-version": { input: { row: fixtureLineageRow, schemaVersion: 16 }, outcome: "error" },
  "malformed-serialization": {
    input: { row: { ...fixtureLineageRow, manifest_json: "{" }, schemaVersion: 9 },
    outcome: "error",
  },
  "corrupt-fields": {
    input: { row: { ...fixtureLineageRow, manifest_json: "{}" }, schemaVersion: 9 },
    outcome: "error",
  },
} as const;
