import type { Database } from "bun:sqlite";
import type { PersistedDataError } from "@stanley2058/lilac-utils";
import { storedSchemaTooOld } from "@stanley2058/lilac-utils/sqlite";
import { Panic, Result } from "better-result";

import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import type {
  DecodedTranscriptForeignKeyFailureRow,
  DecodedTranscriptMigrationVersionRow,
} from "./transcript-persistence-codec";
import {
  CoreOwnedBlobIntegrityError,
  decodeTranscriptRow,
  TRANSCRIPT_SCHEMA_VERSION,
} from "./transcript-store";

const TRANSCRIPT_BASELINE_VERSION = 15;

const TRANSCRIPT_BASELINE_STATEMENTS = [
  `CREATE TABLE request_transcripts (
      request_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      request_client TEXT NOT NULL,
      created_ts INTEGER NOT NULL,
      updated_ts INTEGER NOT NULL,
      model_label TEXT,
      final_text TEXT,
      messages_json TEXT NOT NULL,
      context_meta_json TEXT,
      provider_state_json TEXT,
      stable_named_request_client TEXT,
      transcript_digest TEXT,
      loaded_catalog_ids_json TEXT
    )`,
  `CREATE TABLE surface_message_to_request (
      platform TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      created_ts INTEGER NOT NULL, deleted_ts INTEGER,
      PRIMARY KEY (platform, channel_id, message_id)
    )`,
  `CREATE TABLE core_named_claude_bindings (
        request_client TEXT NOT NULL,
        session_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        binding_protocol_version INTEGER NOT NULL CHECK (binding_protocol_version = 1),
        provider_family TEXT NOT NULL CHECK (provider_family = 'claude-code'),
        terminal_request_id TEXT NOT NULL REFERENCES request_transcripts(request_id) ON DELETE CASCADE,
        canonical_hash_version INTEGER NOT NULL CHECK (canonical_hash_version = 2),
        canonical_head_hash TEXT NOT NULL,
        canonical_message_count INTEGER NOT NULL CHECK (canonical_message_count >= 0),
        execution_scope_hash_version INTEGER NOT NULL CHECK (execution_scope_hash_version = 1),
        execution_scope_hash TEXT NOT NULL,
        claude_session_id TEXT NOT NULL,
        native_cwd TEXT NOT NULL,
        native_last_modified REAL NOT NULL CHECK (native_last_modified >= 0),
        native_context_tokens INTEGER NOT NULL CHECK (native_context_tokens >= 0),
        native_context_max_tokens INTEGER NOT NULL CHECK (native_context_max_tokens > 0),
        last_model_specifier TEXT NOT NULL,
        last_reasoning TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision > 0),
        updated_ts INTEGER NOT NULL,
        PRIMARY KEY (request_client, session_id, provider_id)
      )`,
  `CREATE TABLE core_named_claude_attempts (
        product TEXT NOT NULL CHECK (product = 'core-named'),
        request_client TEXT NOT NULL,
        session_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        source_terminal_request_id TEXT REFERENCES request_transcripts(request_id) ON DELETE SET NULL,
        source_canonical_head_hash TEXT,
        source_canonical_message_count INTEGER CHECK (source_canonical_message_count >= 0),
        execution_scope_hash_version INTEGER NOT NULL CHECK (execution_scope_hash_version = 1),
        execution_scope_hash TEXT NOT NULL,
        request_id TEXT NOT NULL,
        attempt_index INTEGER NOT NULL CHECK (attempt_index >= 0),
        candidate_session_id TEXT NOT NULL,
        source_session_id TEXT,
        expected_binding_revision INTEGER CHECK (expected_binding_revision > 0),
        state TEXT NOT NULL CHECK (state IN ('active', 'succeeded', 'failed', 'cancelled', 'uncertain')),
        terminal_request_id TEXT REFERENCES request_transcripts(request_id) ON DELETE CASCADE,
        terminal_canonical_head_hash TEXT,
        terminal_canonical_message_count INTEGER CHECK (terminal_canonical_message_count >= 0),
        native_cwd TEXT,
        native_last_modified REAL CHECK (native_last_modified >= 0),
        native_context_tokens INTEGER CHECK (native_context_tokens >= 0),
        native_context_max_tokens INTEGER CHECK (native_context_max_tokens > 0),
        last_model_specifier TEXT,
        last_reasoning TEXT,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL,
        PRIMARY KEY (request_client, session_id, provider_id, request_id, attempt_index)
      )`,
  `CREATE TABLE core_owned_blobs (
          owner_id TEXT PRIMARY KEY CHECK (length(owner_id) > 0),
          blob_ref_json TEXT NOT NULL,
          media_type TEXT NOT NULL CHECK (length(media_type) > 0),
          filename TEXT NOT NULL CHECK (length(filename) > 0),
          byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
          created_ts INTEGER NOT NULL
        , deletion_claim_ts INTEGER CHECK (deletion_claim_ts >= 0))`,
  `CREATE TABLE core_surface_projections (
          request_client TEXT NOT NULL,
          surface_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          projection_format_version INTEGER NOT NULL
            CHECK (projection_format_version = 1),
          canonical_messages_json TEXT NOT NULL,
          source_facts_json TEXT NOT NULL,
          created_ts INTEGER NOT NULL,
          PRIMARY KEY (
            request_client, surface_id, session_id, message_id, projection_format_version
          )
        )`,
  `CREATE TABLE core_surface_projection_blobs (
          request_client TEXT NOT NULL,
          surface_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          projection_format_version INTEGER NOT NULL,
          position INTEGER NOT NULL CHECK (position >= 0),
          blob_owner_id TEXT NOT NULL REFERENCES core_owned_blobs(owner_id) ON DELETE RESTRICT,
          PRIMARY KEY (
            request_client, surface_id, session_id, message_id,
            projection_format_version, position
          ),
          FOREIGN KEY (
            request_client, surface_id, session_id, message_id, projection_format_version
          ) REFERENCES core_surface_projections (
            request_client, surface_id, session_id, message_id, projection_format_version
          ) ON DELETE CASCADE
        )`,
  `CREATE TABLE core_primary_lineage_manifests (
          request_id TEXT PRIMARY KEY
            REFERENCES request_transcripts(request_id) ON DELETE CASCADE,
          lineage_version INTEGER NOT NULL CHECK (lineage_version = 2),
          manifest_json TEXT NOT NULL,
          created_ts INTEGER NOT NULL
        )`,
  `CREATE TABLE core_lineage_projection_refs (
          request_id TEXT NOT NULL
            REFERENCES core_primary_lineage_manifests(request_id) ON DELETE CASCADE,
          segment_index INTEGER NOT NULL CHECK (segment_index >= 0),
          atom_index INTEGER NOT NULL CHECK (atom_index >= 0),
          request_client TEXT NOT NULL,
          surface_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          projection_format_version INTEGER NOT NULL,
          PRIMARY KEY (request_id, segment_index, atom_index),
          FOREIGN KEY (
            request_client, surface_id, session_id, message_id, projection_format_version
          ) REFERENCES core_surface_projections (
            request_client, surface_id, session_id, message_id, projection_format_version
          ) ON DELETE RESTRICT
        )`,
  `CREATE TABLE core_lineage_request_refs (
          request_id TEXT NOT NULL
            REFERENCES core_primary_lineage_manifests(request_id) ON DELETE CASCADE,
          segment_index INTEGER NOT NULL CHECK (segment_index >= 0),
          atom_index INTEGER NOT NULL CHECK (atom_index >= 0),
          reference_kind TEXT NOT NULL CHECK (reference_kind IN ('request', 'checkpoint')),
          referenced_request_id TEXT NOT NULL
            REFERENCES request_transcripts(request_id) ON DELETE RESTRICT,
          transcript_digest TEXT NOT NULL,
          PRIMARY KEY (request_id, segment_index, atom_index)
        )`,
  `CREATE TABLE core_lineage_request_alias_refs (
          request_id TEXT NOT NULL
            REFERENCES core_primary_lineage_manifests(request_id) ON DELETE CASCADE,
          segment_index INTEGER NOT NULL CHECK (segment_index >= 0),
          alias_index INTEGER NOT NULL CHECK (alias_index >= 0),
          referenced_request_id TEXT NOT NULL
            REFERENCES request_transcripts(request_id) ON DELETE RESTRICT,
          request_client TEXT NOT NULL,
          surface_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          projection_format_version INTEGER NOT NULL,
          PRIMARY KEY (request_id, segment_index, alias_index),
          FOREIGN KEY (
            request_client, surface_id, session_id, message_id, projection_format_version
          ) REFERENCES core_surface_projections (
            request_client, surface_id, session_id, message_id, projection_format_version
          ) ON DELETE RESTRICT
        )`,
  `CREATE TABLE core_primary_claude_bindings (
          request_client TEXT NOT NULL CHECK (request_client = 'discord'),
          session_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          binding_protocol_version INTEGER NOT NULL CHECK (binding_protocol_version = 1),
          provider_family TEXT NOT NULL CHECK (provider_family = 'claude-code'),
          lineage_version INTEGER NOT NULL CHECK (lineage_version = 2),
          atom_count INTEGER NOT NULL CHECK (atom_count > 0),
          prefix_digest TEXT NOT NULL,
          canonical_message_count INTEGER NOT NULL CHECK (canonical_message_count > 0),
          execution_scope_hash_version INTEGER NOT NULL CHECK (execution_scope_hash_version = 1),
          execution_scope_hash TEXT NOT NULL,
          claude_session_id TEXT NOT NULL,
          native_cwd TEXT NOT NULL,
          native_last_modified REAL NOT NULL CHECK (native_last_modified >= 0),
          native_context_tokens INTEGER NOT NULL CHECK (native_context_tokens >= 0),
          native_context_max_tokens INTEGER NOT NULL CHECK (native_context_max_tokens > 0),
          last_model_specifier TEXT NOT NULL,
          last_reasoning TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK (revision > 0),
          updated_ts INTEGER NOT NULL, terminal_request_id TEXT
           REFERENCES request_transcripts(request_id) ON DELETE CASCADE,
          PRIMARY KEY (request_client, session_id, provider_id)
        )`,
  `CREATE TABLE core_primary_claude_attempts (
          product TEXT NOT NULL CHECK (product = 'core-primary'),
          request_client TEXT NOT NULL CHECK (request_client = 'discord'),
          session_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          source_lineage_version INTEGER CHECK (source_lineage_version = 2),
          source_atom_count INTEGER CHECK (source_atom_count > 0),
          source_prefix_digest TEXT,
          source_canonical_message_count INTEGER CHECK (source_canonical_message_count > 0),
          execution_scope_hash_version INTEGER NOT NULL CHECK (execution_scope_hash_version = 1),
          execution_scope_hash TEXT NOT NULL,
          request_id TEXT NOT NULL,
          attempt_index INTEGER NOT NULL CHECK (attempt_index >= 0),
          candidate_session_id TEXT NOT NULL,
          source_session_id TEXT,
          expected_binding_revision INTEGER CHECK (expected_binding_revision > 0),
          state TEXT NOT NULL CHECK (state IN ('active', 'succeeded', 'failed', 'cancelled', 'uncertain')),
          terminal_request_id TEXT REFERENCES request_transcripts(request_id) ON DELETE CASCADE,
          terminal_lineage_version INTEGER CHECK (terminal_lineage_version = 2),
          terminal_atom_count INTEGER CHECK (terminal_atom_count > 0),
          terminal_prefix_digest TEXT,
          terminal_canonical_message_count INTEGER CHECK (terminal_canonical_message_count > 0),
          native_cwd TEXT,
          native_last_modified REAL CHECK (native_last_modified >= 0),
          native_context_tokens INTEGER CHECK (native_context_tokens >= 0),
          native_context_max_tokens INTEGER CHECK (native_context_max_tokens > 0),
          last_model_specifier TEXT,
          last_reasoning TEXT,
          created_ts INTEGER NOT NULL,
          updated_ts INTEGER NOT NULL,
          PRIMARY KEY (request_client, session_id, provider_id, request_id, attempt_index)
        )`,
  `CREATE TABLE core_resources (
          resource_id TEXT PRIMARY KEY
            CHECK (
              length(resource_id) = 35
              AND substr(resource_id, 1, 3) = 'r1_'
              AND substr(resource_id, 4) NOT GLOB '*[^0-9a-f]*'
            ),
          record_version INTEGER NOT NULL CHECK (record_version = 1),
          origin_key TEXT NOT NULL UNIQUE CHECK (length(origin_key) > 0),
          origin_json TEXT NOT NULL,
          filename TEXT,
          declared_media_type TEXT,
          detected_media_type TEXT,
          reported_byte_length INTEGER CHECK (reported_byte_length >= 0),
          created_ts INTEGER NOT NULL,
          cache_blob_ref_json TEXT,
          cache_cached_ts INTEGER, image_preview_json TEXT,
          CHECK (
            (cache_blob_ref_json IS NULL AND cache_cached_ts IS NULL)
            OR (cache_blob_ref_json IS NOT NULL AND cache_cached_ts IS NOT NULL)
          )
        )`,
  `CREATE TABLE core_transcript_resource_refs (
          request_id TEXT NOT NULL
            REFERENCES request_transcripts(request_id) ON DELETE CASCADE,
          resource_id TEXT NOT NULL
            REFERENCES core_resources(resource_id) ON DELETE RESTRICT,
          PRIMARY KEY (request_id, resource_id)
        )`,
  `CREATE TABLE core_surface_projection_resource_refs (
          request_client TEXT NOT NULL,
          surface_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          projection_format_version INTEGER NOT NULL,
          resource_id TEXT NOT NULL
            REFERENCES core_resources(resource_id) ON DELETE RESTRICT,
          PRIMARY KEY (
            request_client, surface_id, session_id, message_id,
            projection_format_version, resource_id
          ),
          FOREIGN KEY (
            request_client, surface_id, session_id, message_id, projection_format_version
          ) REFERENCES core_surface_projections (
            request_client, surface_id, session_id, message_id, projection_format_version
          ) ON DELETE CASCADE
        )`,
  `CREATE TABLE core_transcript_blob_refs (
          request_id TEXT NOT NULL
            REFERENCES request_transcripts(request_id) ON DELETE CASCADE,
          position INTEGER NOT NULL CHECK (position >= 0),
          blob_owner_id TEXT NOT NULL
            REFERENCES core_owned_blobs(owner_id) ON DELETE RESTRICT,
          PRIMARY KEY (request_id, position),
          UNIQUE (request_id, blob_owner_id)
        )`,
  `CREATE TABLE core_agent_run_checkpoint_blobs (
          request_delivery_id TEXT NOT NULL CHECK (length(request_delivery_id) > 0),
          blob_owner_id TEXT NOT NULL
            REFERENCES core_owned_blobs(owner_id) ON DELETE RESTRICT,
          PRIMARY KEY (request_delivery_id, blob_owner_id)
        )`,
  `CREATE TABLE core_native_resource_refs (
        upload_id TEXT PRIMARY KEY CHECK (length(upload_id) > 0),
        thread_id TEXT NOT NULL CHECK (length(thread_id) > 0),
        resource_id TEXT NOT NULL REFERENCES core_resources(resource_id) ON DELETE RESTRICT
      )`,
  `CREATE TABLE core_native_transcript_refs (
        session_id TEXT NOT NULL CHECK (length(session_id) > 0),
        request_id TEXT PRIMARY KEY REFERENCES request_transcripts(request_id) ON DELETE CASCADE
      )`,
  `CREATE TABLE discord_skipped_replies (
        channel_id TEXT NOT NULL, message_id TEXT NOT NULL, request_id TEXT NOT NULL,
        tool_call_id TEXT NOT NULL, reason TEXT NOT NULL, updated_ts INTEGER NOT NULL,
        PRIMARY KEY(channel_id, message_id)
      ) STRICT`,
  `CREATE INDEX idx_request_transcripts_session
    ON request_transcripts(session_id, updated_ts)`,
  `CREATE INDEX idx_request_transcripts_client_session
    ON request_transcripts(request_client, session_id)`,
  `CREATE INDEX idx_surface_message_to_request_request
    ON surface_message_to_request(request_id)`,
  `CREATE INDEX idx_core_named_claude_attempts_owner
      ON core_named_claude_attempts(request_client, session_id, provider_id, updated_ts)
    `,
  `CREATE INDEX idx_core_lineage_request_refs_referenced
        ON core_lineage_request_refs(referenced_request_id)
      `,
  `CREATE INDEX idx_core_lineage_request_alias_refs_projection
        ON core_lineage_request_alias_refs(
          request_client, surface_id, session_id, message_id, projection_format_version
        )
      `,
  `CREATE INDEX idx_core_primary_claude_attempts_owner
        ON core_primary_claude_attempts(request_client, session_id, provider_id, updated_ts)
      `,
  `CREATE INDEX idx_core_lineage_projection_refs_projection
      ON core_lineage_projection_refs(
        request_client, surface_id, session_id, message_id, projection_format_version
      )
    `,
  `CREATE INDEX idx_core_surface_projection_blobs_blob
      ON core_surface_projection_blobs(blob_owner_id)
    `,
  `CREATE INDEX idx_core_transcript_resource_refs_resource
        ON core_transcript_resource_refs(resource_id)
      `,
  `CREATE INDEX idx_core_surface_projection_resource_refs_resource
        ON core_surface_projection_resource_refs(resource_id)
      `,
  `CREATE INDEX idx_core_transcript_blob_refs_blob
        ON core_transcript_blob_refs(blob_owner_id)
      `,
  `CREATE INDEX idx_core_agent_run_checkpoint_blobs_blob
        ON core_agent_run_checkpoint_blobs(blob_owner_id)
      `,
  `CREATE INDEX idx_core_native_resource_refs_resource ON core_native_resource_refs(resource_id)`,
  `CREATE INDEX idx_core_native_transcript_refs_session ON core_native_transcript_refs(session_id)`,
  `CREATE INDEX idx_discord_skipped_replies_age ON discord_skipped_replies(updated_ts)`,
  // Retention pruning filters by age; without these indexes it scans every transcript row.
  `CREATE INDEX idx_request_transcripts_updated
      ON request_transcripts(updated_ts)
    `,
  `CREATE INDEX idx_request_transcripts_checkpoint_candidates
      ON request_transcripts(updated_ts) WHERE context_meta_json IS NOT NULL
    `,
  `CREATE INDEX idx_surface_message_to_request_deleted
      ON surface_message_to_request(deleted_ts) WHERE deleted_ts IS NOT NULL
    `,
  `CREATE TRIGGER delete_transcript_surface_aliases
        AFTER DELETE ON request_transcripts
        BEGIN
          DELETE FROM surface_message_to_request WHERE request_id = OLD.request_id;
        END`,
];

export function migrateTranscriptSchema(
  db: Database,
  reportPersistenceError: (error: PersistedDataError) => void,
): void {
  db.run("PRAGMA foreign_keys = ON");
  const migrate = db.transaction(() => {
    db.run(`
      CREATE TABLE IF NOT EXISTS transcript_schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_ts INTEGER NOT NULL
      )
    `);
    if (!hasTranscriptTables(db)) createTranscriptBaseline(db);
    const versionRow = decodeTranscriptRow({
      storeKind: "migration-version",
      row: db
        .query<DecodedTranscriptMigrationVersionRow, []>(
          "SELECT COALESCE(MAX(version), 0) AS version FROM transcript_schema_migrations",
        )
        .get(),
      schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
      recordId: "schema-version",
    });
    if (versionRow.isErr()) {
      reportPersistenceError(versionRow.error);
      return adaptToolResultToHost<never, Panic>(
        Result.err(
          new Panic({
            message: "Invalid transcript schema migration row",
            cause: versionRow.error,
          }),
        ),
      );
    }
    const version = versionRow.value.value.version;
    if (version > TRANSCRIPT_SCHEMA_VERSION) {
      throw new Error(`Unsupported transcript schema version ${version}`);
    }
    if (version < TRANSCRIPT_BASELINE_VERSION) {
      adaptToolResultToHost(Result.err(storedSchemaTooOld("agent-transcripts.db")));
    }

    if (!hasColumn(db, "surface_message_to_request", "output_start"))
      db.run("ALTER TABLE surface_message_to_request ADD COLUMN output_start TEXT");
    if (!hasColumn(db, "request_transcripts", "prompt_composed_ts"))
      db.run("ALTER TABLE request_transcripts ADD COLUMN prompt_composed_ts INTEGER");
    if (!hasColumn(db, "request_transcripts", "prompt_message_ids_json"))
      db.run("ALTER TABLE request_transcripts ADD COLUMN prompt_message_ids_json TEXT");
    // Without these, SQLite scans each table for every transcript that retention deletes.
    db.run(`
      CREATE INDEX IF NOT EXISTS idx_core_lineage_request_alias_refs_referenced
      ON core_lineage_request_alias_refs(referenced_request_id)
    `);
    db.run(`
      CREATE INDEX IF NOT EXISTS idx_core_named_claude_attempts_source
      ON core_named_claude_attempts(source_terminal_request_id)
    `);
    db.run(`
      CREATE INDEX IF NOT EXISTS idx_core_named_claude_attempts_terminal
      ON core_named_claude_attempts(terminal_request_id)
    `);
    db.run(`
      CREATE INDEX IF NOT EXISTS idx_core_primary_claude_attempts_terminal
      ON core_primary_claude_attempts(terminal_request_id)
    `);
    db.run(`
      CREATE INDEX IF NOT EXISTS idx_core_named_claude_bindings_terminal
      ON core_named_claude_bindings(terminal_request_id)
    `);
    db.run(`
      CREATE INDEX IF NOT EXISTS idx_core_primary_claude_bindings_terminal
      ON core_primary_claude_bindings(terminal_request_id)
    `);
    const foreignKeyFailures = db
      .query<DecodedTranscriptForeignKeyFailureRow, []>("PRAGMA foreign_key_check")
      .all()
      .map((row, index) => {
        const decoded = decodeTranscriptRow({
          storeKind: "foreign-key-failure",
          row,
          schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
          recordId: `foreign-key:${index}`,
        });
        if (decoded.isErr()) {
          reportPersistenceError(decoded.error);
          return adaptToolResultToHost<never, Panic>(
            Result.err(
              new Panic({
                message: "Invalid transcript foreign-key check row",
                cause: decoded.error,
              }),
            ),
          );
        }
        return decoded.value.value;
      });
    if (foreignKeyFailures.length > 0) {
      if (foreignKeyFailures.some((failure) => failure.parent === "core_owned_blobs")) {
        throw new CoreOwnedBlobIntegrityError(
          "Transcript schema validation found a missing Core-owned blob",
        );
      }
      throw new Error("Transcript schema migration failed foreign-key validation");
    }
  });
  migrate.immediate();
}

function hasTranscriptTables(db: Database): boolean {
  return (
    db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'request_transcripts'")
      .get() !== null
  );
}

function hasColumn(db: Database, table: string, column: string): boolean {
  return db.query("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column) !== null;
}

function createTranscriptBaseline(db: Database): void {
  for (const statement of TRANSCRIPT_BASELINE_STATEMENTS) db.run(statement);
  db.run("INSERT INTO transcript_schema_migrations (version, applied_ts) VALUES (?, ?)", [
    TRANSCRIPT_BASELINE_VERSION,
    Date.now(),
  ]);
}
