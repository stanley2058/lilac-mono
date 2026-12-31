import { rethrowPanic } from "@stanley2058/lilac-utils/mcp-error-format";
import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { Result, TaggedError } from "better-result";
import { Database } from "bun:sqlite";
import { createLogger, formatTaggedErrorForLog } from "@stanley2058/lilac-utils";
import {
  type SurfaceCacheBurstProvider,
  type SurfaceAdapter,
  type SurfaceBurstCacheInput,
} from "@stanley2058/lilac-surface-contracts/adapter";
import { projectDiscordMessage } from "./discord-message-projection";
import {
  hashIndexedDiscordAttachments,
  toIndexedDiscordAttachments,
  type DiscordIndexedAttachmentMeta,
} from "./discord-attachment";
import type {
  DiscordMsgRef,
  DiscordSessionRef,
  MsgRef,
  SessionRef,
  SurfaceMessage,
  SurfacePlatform,
} from "@stanley2058/lilac-surface-contracts/types";
import { configureSqliteConnection, requireSupportedTable } from "@stanley2058/lilac-utils/sqlite";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";

export const DISCORD_SEARCH_NEW_MESSAGE_HEAL_LIMIT = 50;
export const DISCORD_SEARCH_HEAL_CAP = 300;
export const DISCORD_SEARCH_HEAL_COOLDOWN_MS = 30 * 60 * 1000;

export type DiscordSearchIndexedMessage = {
  ref: DiscordMsgRef;
  session: DiscordSessionRef;
  userId: string;
  userName?: string;
  text: string;
  ts: number;
  editedTs?: number;
  deleted: boolean;
  updatedTs: number;
  attachments: DiscordIndexedAttachmentMeta[];
};

export type DiscordMessageCacheAccess = {
  getIndexedMessage(input: {
    channelId: string;
    messageId: string;
  }): DiscordSearchIndexedMessage | null;
  listIndexedMessagesBefore(input: {
    channelId: string;
    before: { messageId: string; ts: number };
    limit: number;
  }): DiscordSearchIndexedMessage[];
};

export type DiscordSearchMessageMutation = {
  before: DiscordSearchIndexedMessage | null;
  after: DiscordSearchIndexedMessage | null;
  changed: boolean;
};

export type DiscordDiscoveryCursor = {
  updatedTs: number;
  channelId: string;
  messageId: string;
};

export type DiscordDiscoveryTotals = { messages: number; timeSum: number };

// A plain sum of millisecond times would overflow SQLite's integer in a large history.
export const DISCOVERY_TIME_SUM_MODULUS = 1_000_003;

export type DiscordSearchHealResult = {
  attempted: boolean;
  skipped: boolean;
  reason?: "cooldown";
  limit: number;
  fetched: number;
  indexed: number;
};

class DiscordSearchHealFailed extends TaggedError("DiscordSearchHealFailed")<{
  readonly message: string;
}> {}

function asDiscordSessionRef(input: {
  channelId: string;
  guildId?: string | null;
}): DiscordSessionRef {
  return {
    platform: "discord",
    channelId: input.channelId,
    guildId: input.guildId ?? undefined,
  };
}

function asDiscordMsgRef(channelId: string, messageId: string): DiscordMsgRef {
  return { platform: "discord", channelId, messageId };
}

function isDiscordMessage(msg: SurfaceMessage): msg is SurfaceMessage & {
  session: DiscordSessionRef;
  ref: DiscordMsgRef;
} {
  return msg.session.platform === "discord" && msg.ref.platform === "discord";
}

type RawIndexedRow = {
  channel_id: string;
  guild_id: string | null;
  message_id: string;
  user_id: string;
  user_name: string | null;
  text: string;
  ts: number;
  edited_ts: number | null;
  deleted: number;
  updated_ts: number;
  attachments_hash: string | null;
};

type RawIndexedAttachmentRow = {
  attachment_id: string | null;
  filename: string | null;
  mime_type: string | null;
  size: number | null;
};

function asDiscordSearchIndexedMessage(
  row: RawIndexedRow,
  attachments: DiscordIndexedAttachmentMeta[],
): DiscordSearchIndexedMessage {
  return {
    ref: asDiscordMsgRef(row.channel_id, row.message_id),
    session: asDiscordSessionRef({
      channelId: row.channel_id,
      guildId: row.guild_id,
    }),
    userId: row.user_id,
    userName: row.user_name ?? undefined,
    text: row.text,
    ts: row.ts,
    editedTs: row.edited_ts ?? undefined,
    deleted: row.deleted !== 0,
    updatedTs: row.updated_ts,
    attachments,
  };
}

export class DiscordSearchStore {
  private readonly db: Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    configureSqliteConnection(this.db);
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS discord_search_messages (
        channel_id TEXT NOT NULL,
        guild_id TEXT,
        message_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        user_name TEXT,
        text TEXT NOT NULL,
        ts INTEGER NOT NULL,
        edited_ts INTEGER,
        deleted INTEGER NOT NULL DEFAULT 0,
        updated_ts INTEGER NOT NULL,
        attachments_hash TEXT,
        PRIMARY KEY (channel_id, message_id)
      );
    `);

    adaptToolResultToHost(
      requireSupportedTable(this.db, {
        file: "discord-search.db",
        table: "discord_search_messages",
        definition: "attachments_hash TEXT",
      }),
    );

    this.db.run(`
      CREATE TABLE IF NOT EXISTS discord_search_message_attachments (
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        attachment_id TEXT,
        filename TEXT,
        mime_type TEXT,
        size INTEGER,
        blob_ref_version INTEGER,
        blob_object_id TEXT,
        blob_sha256 TEXT,
        blob_byte_length INTEGER,
        blob_expires_at INTEGER,
        blob_cached_at INTEGER,
        PRIMARY KEY (channel_id, message_id, ordinal),
        FOREIGN KEY (channel_id, message_id)
          REFERENCES discord_search_messages(channel_id, message_id)
          ON DELETE CASCADE
      );
    `);

    adaptToolResultToHost(
      requireSupportedTable(this.db, {
        file: "discord-search.db",
        table: "discord_search_message_attachments",
        definition: "blob_cached_at INTEGER",
      }),
    );

    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_discord_search_messages_channel_ts
      ON discord_search_messages(channel_id, ts DESC);
    `);

    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_discord_search_messages_updated_ts
      ON discord_search_messages(updated_ts ASC, channel_id ASC, message_id ASC);
    `);

    const hadFts =
      this.db
        .query("SELECT 1 FROM sqlite_master WHERE name='discord_search_messages_fts'")
        .get() !== null;
    this.db.run(`
      CREATE VIRTUAL TABLE IF NOT EXISTS discord_search_messages_fts
      USING fts5(
        text,
        content='discord_search_messages',
        content_rowid='rowid',
        tokenize='unicode61 remove_diacritics 2'
      );
    `);

    this.db.run(`
      CREATE TRIGGER IF NOT EXISTS discord_search_messages_ai
      AFTER INSERT ON discord_search_messages
      BEGIN
        INSERT INTO discord_search_messages_fts(rowid, text)
        VALUES (new.rowid, new.text);
      END;
    `);

    this.db.run(`
      CREATE TRIGGER IF NOT EXISTS discord_search_messages_ad
      AFTER DELETE ON discord_search_messages
      BEGIN
        INSERT INTO discord_search_messages_fts(discord_search_messages_fts, rowid, text)
        VALUES ('delete', old.rowid, old.text);
      END;
    `);

    this.db.run(`
      CREATE TRIGGER IF NOT EXISTS discord_search_messages_au
      AFTER UPDATE ON discord_search_messages
      BEGIN
        INSERT INTO discord_search_messages_fts(discord_search_messages_fts, rowid, text)
        VALUES ('delete', old.rowid, old.text);
        INSERT INTO discord_search_messages_fts(rowid, text)
        VALUES (new.rowid, new.text);
      END;
    `);

    const rowCountRow = this.db
      .query<{ c: number }, []>("SELECT COUNT(1) AS c FROM discord_search_messages")
      .get();
    const ftsCountRow = this.db
      .query<{ c: number }, []>("SELECT COUNT(1) AS c FROM discord_search_messages_fts")
      .get();

    const rowCount = typeof rowCountRow?.c === "number" ? rowCountRow.c : 0;
    const ftsCount = typeof ftsCountRow?.c === "number" ? ftsCountRow.c : 0;
    if (rowCount > 0 && (!hadFts || ftsCount === 0)) {
      this.db.run(
        "INSERT INTO discord_search_messages_fts(discord_search_messages_fts) VALUES ('rebuild')",
      );
    }
  }

  /**
   * `readStartedAt` marks messages that were read from Discord, which a gateway event can overtake.
   * Leave it out for a gateway event.
   */
  upsertMessages(messages: readonly SurfaceMessage[], readStartedAt?: number): number {
    const now = Date.now();
    let wrote = 0;

    const tx = this.db.transaction((input: readonly SurfaceMessage[]) => {
      for (const message of input) {
        if (!isDiscordMessage(message)) continue;
        const projection = projectDiscordMessage(message);
        const attachments = toIndexedDiscordAttachments(projection.attachments);
        const attachmentsHash = hashIndexedDiscordAttachments(attachments);
        const existingAttachmentHash = this.db
          .query<{ attachments_hash: string | null }, [string, string]>(
            `
            SELECT attachments_hash
            FROM discord_search_messages
            WHERE channel_id = ? AND message_id = ?
            `,
          )
          .get(message.session.channelId, message.ref.messageId)?.attachments_hash;

        const result = this.db.run(
          `
          INSERT INTO discord_search_messages (
            channel_id,
            guild_id,
            message_id,
            user_id,
            user_name,
            text,
            ts,
            edited_ts,
            deleted,
            updated_ts,
            attachments_hash
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(channel_id, message_id) DO UPDATE SET
            guild_id=excluded.guild_id,
            user_id=excluded.user_id,
            user_name=excluded.user_name,
            text=excluded.text,
            ts=excluded.ts,
            edited_ts=excluded.edited_ts,
            deleted=excluded.deleted,
            updated_ts=excluded.updated_ts,
            attachments_hash=excluded.attachments_hash
          WHERE discord_search_messages.deleted = 0
            AND COALESCE(excluded.edited_ts, 0) >= COALESCE(discord_search_messages.edited_ts, 0)
            -- An embed update keeps the edit time. discord.js can also give old text the new edit
            -- time, because it applies a read to a copy of the cached message.
            AND (
              COALESCE(excluded.edited_ts, 0) > COALESCE(discord_search_messages.edited_ts, 0)
              OR discord_search_messages.updated_ts < COALESCE(?, discord_search_messages.updated_ts + 1)
            )
            AND (discord_search_messages.guild_id IS NOT excluded.guild_id
             OR discord_search_messages.user_id IS NOT excluded.user_id
             OR discord_search_messages.user_name IS NOT excluded.user_name
             OR discord_search_messages.text IS NOT excluded.text
             OR discord_search_messages.ts IS NOT excluded.ts
             OR discord_search_messages.edited_ts IS NOT excluded.edited_ts
             OR discord_search_messages.deleted IS NOT excluded.deleted
             OR discord_search_messages.attachments_hash IS NOT excluded.attachments_hash);
          `,
          [
            message.session.channelId,
            message.session.guildId ?? null,
            message.ref.messageId,
            message.userId,
            message.userName ?? null,
            projection.displayText,
            message.ts,
            message.editedTs ?? null,
            message.deleted ? 1 : 0,
            now,
            attachmentsHash,
            readStartedAt ?? null,
          ],
        );
        if (result.changes > 0 && existingAttachmentHash !== attachmentsHash) {
          this.db.run(
            "DELETE FROM discord_search_message_attachments WHERE channel_id = ? AND message_id = ?",
            [message.session.channelId, message.ref.messageId],
          );
          attachments.forEach((attachment, ordinal) => {
            this.db.run(
              `
              INSERT INTO discord_search_message_attachments (
                channel_id, message_id, ordinal, attachment_id, filename, mime_type, size
              ) VALUES (?, ?, ?, ?, ?, ?, ?)
              `,
              [
                message.session.channelId,
                message.ref.messageId,
                ordinal,
                attachment.id ?? null,
                attachment.filename ?? null,
                attachment.mimeType ?? null,
                attachment.size ?? null,
              ],
            );
          });
        }
        // FTS trigger writes are included in SQLite's change count, but each upsert affects one message.
        wrote += result.changes > 0 ? 1 : 0;
      }
    });

    // SQLite does not wait for a lock when a transaction that has already read starts to write.
    tx.immediate(messages);
    return wrote;
  }

  /** Discord never restores a message, so a message that is not indexed yet also gets a deleted row. */
  markDeleted(input: { channelId: string; messageId: string }): void {
    this.db.run(
      `
      INSERT INTO discord_search_messages (
        channel_id, message_id, user_id, text, ts, deleted, updated_ts
      ) VALUES (?, ?, '', '', 0, 1, ?)
      ON CONFLICT(channel_id, message_id) DO UPDATE SET
        deleted=excluded.deleted,
        updated_ts=excluded.updated_ts;
      `,
      [input.channelId, input.messageId, Date.now()],
    );
  }

  getIndexedMessage(input: {
    channelId: string;
    messageId: string;
  }): DiscordSearchIndexedMessage | null {
    const row = this.db
      .query<RawIndexedRow, [string, string]>(
        `
        SELECT
          channel_id,
          guild_id,
          message_id,
          user_id,
          user_name,
          text,
          ts,
          edited_ts,
          deleted,
          updated_ts
          , attachments_hash
        FROM discord_search_messages
        WHERE channel_id = ? AND message_id = ?
        `,
      )
      .get(input.channelId, input.messageId);

    return row
      ? asDiscordSearchIndexedMessage(
          row,
          this.listMessageAttachments(row.channel_id, row.message_id),
        )
      : null;
  }

  listIndexedMessagesBefore(input: {
    channelId: string;
    before: { messageId: string; ts: number };
    limit: number;
  }): DiscordSearchIndexedMessage[] {
    const safeLimit = Math.min(500, Math.max(1, Math.floor(input.limit)));
    const rows = this.db
      .query<RawIndexedRow, [string, number, number, string, number]>(
        `
        SELECT
          channel_id,
          guild_id,
          message_id,
          user_id,
          user_name,
          text,
          ts,
          edited_ts,
          deleted,
          updated_ts,
          attachments_hash
        FROM discord_search_messages
        WHERE channel_id = ?
          AND deleted = 0
          AND (ts < ? OR (ts = ? AND message_id < ?))
        ORDER BY ts DESC, message_id DESC
        LIMIT ?
        `,
      )
      .all(input.channelId, input.before.ts, input.before.ts, input.before.messageId, safeLimit);

    rows.reverse();
    return rows.map((row) =>
      asDiscordSearchIndexedMessage(
        row,
        this.listMessageAttachments(row.channel_id, row.message_id),
      ),
    );
  }

  getDiscoveryVersion(): string {
    const local = this.db.query<{ changes: number }, []>("SELECT total_changes() AS changes").get();
    const external = this.db.query<{ data_version: number }, []>("PRAGMA data_version").get();
    return `${local?.changes ?? 0}:${external?.data_version ?? 0}`;
  }

  getDiscoveryTotals(): DiscordDiscoveryTotals {
    return this.db
      .query<DiscordDiscoveryTotals, [number]>(
        `
        SELECT COUNT(*) AS messages, COALESCE(SUM(updated_ts % ?), 0) AS timeSum
        FROM discord_search_messages
        `,
      )
      .get(DISCOVERY_TIME_SUM_MODULUS)!;
  }

  /** Lists messages in the order of their last change. */
  listMessagesForDiscovery(
    input: {
      after?: DiscordDiscoveryCursor;
      limit?: number;
      includeAttachments?: boolean;
    } = {},
  ): DiscordSearchIndexedMessage[] {
    const after = input.after ?? { updatedTs: 0, channelId: "", messageId: "" };
    const rows = this.db
      .query<RawIndexedRow, [number, string, string, number]>(
        `
        SELECT
          channel_id,
          guild_id,
          message_id,
          user_id,
          user_name,
          text,
          ts,
          edited_ts,
          deleted,
          updated_ts,
          attachments_hash
        FROM discord_search_messages
        WHERE (updated_ts, channel_id, message_id) > (?, ?, ?)
        ORDER BY updated_ts ASC, channel_id ASC, message_id ASC
        LIMIT ?
        `,
      )
      .all(after.updatedTs, after.channelId, after.messageId, input.limit ?? -1);

    const includeAttachments = input.includeAttachments ?? true;
    return rows.map((row) =>
      asDiscordSearchIndexedMessage(
        row,
        includeAttachments ? this.listMessageAttachments(row.channel_id, row.message_id) : [],
      ),
    );
  }

  listMessageAttachments(channelId: string, messageId: string): DiscordIndexedAttachmentMeta[] {
    const rows = this.db
      .query<RawIndexedAttachmentRow, [string, string]>(
        `
        SELECT
          attachment_id,
          filename,
          mime_type,
          size
        FROM discord_search_message_attachments
        WHERE channel_id = ? AND message_id = ?
        ORDER BY ordinal ASC
        `,
      )
      .all(channelId, messageId);
    return rows.map((row) => ({
      ...(row.attachment_id ? { id: row.attachment_id } : {}),
      ...(row.filename ? { filename: row.filename } : {}),
      ...(row.mime_type ? { mimeType: row.mime_type } : {}),
      ...(row.size !== null ? { size: row.size } : {}),
    }));
  }
}

type DiscordSearchAdapter = Pick<SurfaceAdapter, "listMsg"> & Partial<SurfaceCacheBurstProvider>;

function hasBurstCache(
  adapter: DiscordSearchAdapter,
): adapter is DiscordSearchAdapter & SurfaceCacheBurstProvider {
  return typeof adapter.burstCache === "function";
}

export class DiscordSearchService {
  private readonly logger = createLogger({
    module: "surface:discord-search",
  });

  private readonly healTimestampsByChannel = new Map<string, number>();

  constructor(
    private readonly params: {
      adapter: DiscordSearchAdapter;
      store: DiscordSearchStore;
      onMessagesIndexed?: (channelId: string) => void;
    },
  ) {}

  observeToolMessages(
    session: SessionRef,
    messages: readonly SurfaceMessage[],
    readStartedAt: number,
  ): void {
    if (session.platform !== "discord") return;
    this.recordToolCall(session.channelId, () =>
      this.indexMessages(session.channelId, messages, readStartedAt),
    );
  }

  async refreshToolMessage(adapter: SurfaceAdapter, ref: MsgRef): Promise<void> {
    if (ref.platform !== "discord") return;
    if (hasBurstCache(adapter)) {
      const burst = await Result.tryPromise({
        try: () => adapter.burstCache!({ msgRef: ref, reason: "surface_tool" }),
        catch: captureError,
      });
      if (burst.isErr()) {
        rethrowPanic(burst.error.cause);
        this.logger.warn("surface tool message refresh cache invalidation failed");
        return;
      }
    }
    const readStartedAt = Date.now();
    const result = await adapter.readMsg(ref);
    const message = result.match({
      ok: (value) => value,
      err: (error) => {
        this.logger.warn("surface tool message refresh failed", {
          ...formatTaggedErrorForLog(error),
        });
        return null;
      },
    });
    if (!message) return;
    this.observeToolMessages(message.session, [message], readStartedAt);
  }

  observeToolDeletion(ref: MsgRef): void {
    if (ref.platform !== "discord") return;
    this.recordToolCall(ref.channelId, () => this.onMessageDeleted(ref));
  }

  /** The tool call is done in Discord, so an index that refuses the write must not fail it. */
  private recordToolCall(channelId: string, write: () => void): void {
    const written = Result.try({ try: write, catch: captureError });
    if (written.isErr()) {
      const { cause } = written.error;
      rethrowPanic(cause);
      this.logger.warn("surface tool index write failed", {
        channelId,
        errorMessage: cause.message,
      });
      return;
    }
    this.params.onMessagesIndexed?.(channelId);
  }

  async onMessageCreated(message: SurfaceMessage): Promise<void> {
    if (!isDiscordMessage(message)) return;

    this.indexMessages(message.session.channelId, [message]);

    await this.maybeHealChannel({
      sessionRef: message.session,
      limit: DISCORD_SEARCH_NEW_MESSAGE_HEAL_LIMIT,
    });
  }

  onMessageUpdated(message: SurfaceMessage): DiscordSearchMessageMutation | null {
    if (!isDiscordMessage(message)) return null;

    const input = {
      channelId: message.session.channelId,
      messageId: message.ref.messageId,
    };
    const before = this.params.store.getIndexedMessage(input);
    const changed = this.indexMessages(input.channelId, [message]) > 0;
    const after = this.params.store.getIndexedMessage(input);

    return { before, after, changed };
  }

  onMessageDeleted(input: {
    platform: SurfacePlatform;
    channelId: string;
    messageId: string;
  }): void {
    if (input.platform !== "discord") return;
    this.params.store.markDeleted({
      channelId: input.channelId,
      messageId: input.messageId,
    });
  }

  /** A write that throws leaves the channel without a repair time, so its next message repairs it. */
  private indexMessages(
    channelId: string,
    messages: readonly SurfaceMessage[],
    readStartedAt?: number,
  ): number {
    const healedAt = this.healTimestampsByChannel.get(channelId);
    this.healTimestampsByChannel.delete(channelId);
    const indexed = this.params.store.upsertMessages(messages, readStartedAt);
    if (healedAt !== undefined) this.healTimestampsByChannel.set(channelId, healedAt);
    return indexed;
  }

  private async maybeHealChannel(input: {
    sessionRef: DiscordSessionRef;
    limit: number;
  }): Promise<DiscordSearchHealResult> {
    const limit = Math.min(DISCORD_SEARCH_HEAL_CAP, Math.max(1, input.limit));

    const now = Date.now();
    const lastHealTs = this.healTimestampsByChannel.get(input.sessionRef.channelId);
    if (typeof lastHealTs === "number" && now - lastHealTs < DISCORD_SEARCH_HEAL_COOLDOWN_MS) {
      return {
        attempted: false,
        skipped: true,
        reason: "cooldown",
        limit,
        fetched: 0,
        indexed: 0,
      };
    }

    this.healTimestampsByChannel.set(input.sessionRef.channelId, now);

    if (hasBurstCache(this.params.adapter)) {
      const cacheInput: SurfaceBurstCacheInput = {
        sessionRef: input.sessionRef,
        reason: "other",
      };
      {
        const attempt = await Result.tryPromise({
          try: async () => {
            await this.params.adapter.burstCache!(cacheInput);
          },
          catch: captureError,
        });

        if (attempt.isErr()) {
          const cause = attempt.error.cause;
          rethrowPanic(cause);
        }
      }
    }

    {
      const attempt = await Result.tryPromise({
        try: async () => {
          const readStartedAt = Date.now();
          const messages = await this.params.adapter.listMsg(input.sessionRef, {
            limit,
          });
          return messages.match({
            err: (error) => () => {
              this.logger.error("search heal failed", {
                channelId: input.sessionRef.channelId,
                limit,
                ...formatTaggedErrorForLog(error),
              });
              return {
                attempted: true,
                skipped: false,
                limit,
                fetched: 0,
                indexed: 0,
              };
            },
            ok: (value) => () => {
              const indexed = this.indexMessages(input.sessionRef.channelId, value, readStartedAt);
              if (indexed > 0) this.params.onMessagesIndexed?.(input.sessionRef.channelId);
              return {
                attempted: true,
                skipped: false,
                limit,
                fetched: value.length,
                indexed,
              };
            },
          })();
        },
        catch: captureError,
      });

      if (attempt.isErr()) {
        const e = attempt.error.cause;
        rethrowPanic(e);
        this.logger.error("search heal failed", {
          channelId: input.sessionRef.channelId,
          limit,
          ...formatTaggedErrorForLog(
            new DiscordSearchHealFailed({
              message: "Discord search heal failed",
            }),
          ),
        });
        return {
          attempted: true,
          skipped: false,
          limit,
          fetched: 0,
          indexed: 0,
        };
      }
      return attempt.value;
    }
  }
}
