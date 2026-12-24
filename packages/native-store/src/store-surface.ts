import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  MAX_REPLAY_BATCH_BYTES,
  type DisplayMessage,
  type DisplayPart,
} from "@stanley2058/lilac-client-protocol";
import { createLogger } from "@stanley2058/lilac-utils";
import { Result } from "better-result";
import { SQL_WHITESPACE } from "@stanley2058/lilac-utils/sqlite";
import type {
  LimitOpts,
  SurfaceReactionDetail,
  SurfaceSessionParticipantsResult,
} from "@stanley2058/lilac-surface-contracts/types";
import type { ThreadTimelineView } from "@stanley2058/lilac-surface-contracts/thread-control";
import { decodeNativeRecord, type NativePersistedRow } from "./codec";
import { nativeFailure } from "./errors";
import { NativeStore, nativeStoreTransaction, WINDOW_BYTES, type NativeStoreResult } from "./store";

export type NativeActionInput = {
  threadId: string;
  messageId: string;
  actionId: string;
  requestId: string;
  revision: number;
  commandId: string;
};
export type NativeActionDispatch = (
  actorId: string,
  input: NativeActionInput,
) => Promise<NativeStoreResult<void>>;

export type NativeSurfaceMessage = { message: DisplayMessage; position: number; index: number };
type MessageRow = NativePersistedRow & { position: number; message_index: number };
function selectMessages(turns: string) {
  return `SELECT r.position,CAST(m.key AS INTEGER) AS message_index,1 AS format_version,json_object('kind','message','value',json(m.value)) AS data_json FROM ${turns},json_each(r.data_json,'$.value.messages') m WHERE r.kind='turn' AND r.thread_id=?1`;
}
const MESSAGE_SELECT = selectMessages("native_records r");
const MESSAGE_LOOKUPS = [
  selectMessages("json_each(?2) ids CROSS JOIN native_records r ON r.id=ids.key"),
  selectMessages(`(SELECT DISTINCT value FROM json_each(?2)) requests
    CROSS JOIN native_records i ON i.kind='input' AND json_extract(i.data_json,'$.value.requestId')=requests.value
    CROSS JOIN native_records r ON r.id=json_extract(i.data_json,'$.value.turnId') AND r.thread_id=i.thread_id`),
  MESSAGE_SELECT,
];

const HAS_TEXT_OR_FILE = `json_extract(p.value,'$.type')='data-resource' OR (json_extract(p.value,'$.type')='text' AND trim(json_extract(p.value,'$.text'),${SQL_WHITESPACE})<>'')`;
/** Matches the messages that `projectThreadTimeline` gives an item in each view. */
const SHOWN_IN_VIEW: Record<ThreadTimelineView, string> = {
  messages: ` AND EXISTS (SELECT 1 FROM json_each(m.value,'$.parts') p WHERE ${HAS_TEXT_OR_FILE})`,
  activity: ` AND EXISTS (SELECT 1 FROM json_each(m.value,'$.parts') p WHERE ${HAS_TEXT_OR_FILE} OR json_extract(p.value,'$.type')='data-activity')`,
};

const logger = createLogger({ module: "surface:native:store-surface" });
const REPLY_ENVELOPE_BYTES = 8 * 1024;

function jsonBytes(value: object): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/**
 * Reactor names join a reply after the store has filled it, so all names of one reply share what
 * is left of its byte limit. A reaction without names still shows its count.
 */
export class ReactorNameBudget {
  private left = MAX_REPLAY_BATCH_BYTES - WINDOW_BYTES - REPLY_ENVELOPE_BYTES;
  private exceeded = false;

  take(bytes: number): boolean {
    if (bytes <= this.left) {
      this.left -= bytes;
      return true;
    }
    if (!this.exceeded) logger.warn("native reply leaves out reactor names over its byte limit");
    this.exceeded = true;
    return false;
  }
}

function decodeMessageRow(row: MessageRow): NativeStoreResult<NativeSurfaceMessage> {
  return decodeNativeRecord(row).andThen(({ value }) =>
    value.kind === "message"
      ? Result.ok({ message: value.value, position: row.position, index: row.message_index })
      : Result.err(nativeFailure("invalid", "Stored surface message has another record kind")),
  );
}

export class NativeSurfaceStore {
  constructor(
    private readonly db: Database,
    readonly store: NativeStore,
    private readonly dispatchAction?: NativeActionDispatch,
  ) {}

  initialize(): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () => {
      this.db
        .run(`CREATE TABLE IF NOT EXISTS native_surface_reactions (thread_id TEXT NOT NULL,message_id TEXT NOT NULL,actor_id TEXT NOT NULL,emoji TEXT NOT NULL,PRIMARY KEY(thread_id,message_id,actor_id,emoji));
        CREATE TABLE IF NOT EXISTS native_surface_actions (actor_id TEXT NOT NULL,command_id TEXT NOT NULL,fingerprint TEXT NOT NULL,PRIMARY KEY(actor_id,command_id));`);
      return Result.ok(undefined);
    });
  }

  pruneDeleted(): NativeStoreResult<number> {
    return nativeStoreTransaction(this.db, () => {
      const inactive =
        "thread_id NOT IN (SELECT id FROM native_records WHERE kind='thread' AND json_extract(data_json,'$.value.deleted')=0)";
      const reactions = this.db.run(
        `DELETE FROM native_surface_reactions WHERE ${inactive}`,
      ).changes;
      const reads = this.db.run(`DELETE FROM native_surface_read WHERE ${inactive}`).changes;
      return Result.ok(reactions + reads);
    });
  }

  missingMessageIds(
    actorId: string,
    threadId: string,
    owners: ReadonlyMap<string, string>,
  ): NativeStoreResult<Set<string>> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.store.authorizeThread(actorId, threadId);
        const missing = new Map(owners);
        for (const lookup of MESSAGE_LOOKUPS) {
          if (!missing.size) break;
          const rows = this.db
            .query<MessageRow, [string, string]>(
              `${lookup} AND json_extract(m.value,'$.id') IN (SELECT key FROM json_each(?2))`,
            )
            .all(threadId, JSON.stringify(Object.fromEntries(missing)));
          for (const row of rows) {
            const found = yield* decodeMessageRow(row);
            missing.delete(found.message.id);
          }
        }
        return Result.ok(new Set(missing.keys()));
      }, this),
    );
  }

  /** With `view`, a message that view would not show reads as missing. */
  readMessage(
    actorId: string,
    threadId: string,
    messageId: string,
    view?: ThreadTimelineView,
  ): NativeStoreResult<NativeSurfaceMessage | null> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.store.authorizeThread(actorId, threadId);
        const row = this.db
          .query<MessageRow, [string, string]>(
            `${MESSAGE_SELECT} AND json_extract(m.value,'$.id')=?${view ? SHOWN_IN_VIEW[view] : ""} LIMIT 1`,
          )
          .get(threadId, messageId);
        return row ? decodeMessageRow(row) : Result.ok(null);
      }, this),
    );
  }

  /** With `view`, only messages that view shows are listed, so they alone count toward the limit. */
  listMessages(
    actorId: string,
    threadId: string,
    options: LimitOpts & { readonly view?: ThreadTimelineView } = {},
  ): NativeStoreResult<NativeSurfaceMessage[]> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.store.authorizeThread(actorId, threadId);
        const limit = Math.min(200, Math.max(1, Math.floor(options.limit ?? 50)));
        const cursorId = options.beforeMessageId ?? options.afterMessageId;
        const cursor = cursorId ? yield* this.readMessage(actorId, threadId, cursorId) : null;
        if (cursorId && !cursor)
          return Result.err(nativeFailure("not-found", "Message cursor is unavailable"));
        const ascending = options.afterMessageId !== undefined;
        const comparison = ascending ? ">" : "<";
        const condition = cursor
          ? ` AND (r.position,CAST(m.key AS INTEGER)) ${comparison} (?,?)`
          : "";
        const shown = options.view ? SHOWN_IN_VIEW[options.view] : "";
        const order = ascending ? "ASC" : "DESC";
        const rows = this.db
          .query<MessageRow, (string | number)[]>(
            `${MESSAGE_SELECT}${condition}${shown} ORDER BY r.position ${order},CAST(m.key AS INTEGER) ${order} LIMIT ? OFFSET ?`,
          )
          .all(
            threadId,
            ...(cursor ? [cursor.position, cursor.index] : []),
            limit,
            Math.max(0, (options.page ?? 1) - 1) * limit,
          );
        const messages = yield* Result.all(rows.map(decodeMessageRow));
        return Result.ok(ascending ? messages : messages.reverse());
      }, this),
    );
  }

  participants(
    actorId: string,
    threadId: string,
    limit = 100,
  ): NativeStoreResult<SurfaceSessionParticipantsResult> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.store.authorizeThread(actorId, threadId);
        const rows = this.db
          .query<{ id: string }, [string, string, number]>(
            "SELECT id FROM native_user_identity WHERE role IN ('owner','service') OR id=? OR id IN (SELECT user_id FROM native_grants WHERE thread_id=?) ORDER BY id LIMIT ?",
          )
          .all(thread.starterId, threadId, Math.min(200, Math.max(1, limit)));
        const users = yield* Result.all(rows.map((row) => this.store.getUser(row.id)));
        return Result.ok({
          source: "thread_members" as const,
          participants: users.map((user) => ({
            userId: user.id,
            userName: user.displayName,
            displayName: user.displayName,
          })),
        });
      }, this),
    );
  }

  setReaction(
    actorId: string,
    threadId: string,
    messageId: string,
    emoji: string,
    active: boolean,
    reactionActorId = actorId,
  ): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.store.authorizeThread(actorId, threadId, true);
        const message = yield* this.readMessage(actorId, threadId, messageId);
        if (!message) return Result.err(nativeFailure("not-found", "Message is unavailable"));
        if (!emoji.trim() || emoji.length > 128)
          return Result.err(nativeFailure("invalid", "Reaction must contain 1 to 128 characters"));
        if (active) {
          this.db
            .query(
              "INSERT OR IGNORE INTO native_surface_reactions(thread_id,message_id,actor_id,emoji) VALUES(?,?,?,?)",
            )
            .run(threadId, messageId, reactionActorId, emoji);
          return this.refreshReactions(actorId, threadId, message.message);
        }
        this.db
          .query(
            "DELETE FROM native_surface_reactions WHERE thread_id=? AND message_id=? AND actor_id=? AND emoji=?",
          )
          .run(threadId, messageId, reactionActorId, emoji);
        return this.refreshReactions(actorId, threadId, message.message);
      }, this),
    );
  }

  private refreshReactions(
    actorId: string,
    threadId: string,
    message: DisplayMessage,
  ): NativeStoreResult<void> {
    return Result.gen(function* () {
      const details = yield* this.reactions(actorId, threadId, message.id);
      if (details.length > 64)
        return Result.err(
          nativeFailure("invalid", "A message can have at most 64 different reactions"),
        );
      const part: DisplayMessage["parts"][number] = {
        type: "data-reactions",
        id: `reactions_${message.id}`,
        data: {
          items: details.map((detail) => ({
            emoji: detail.emoji,
            count: detail.count,
            reacted: false,
          })),
        },
      };
      return this.store.updateSurfaceMessage(actorId, threadId, message.id, {
        ...message,
        parts: [...message.parts.filter((item) => item.type !== "data-reactions"), part],
      });
    }, this);
  }

  reactions(
    actorId: string,
    threadId: string,
    messageId: string,
  ): NativeStoreResult<SurfaceReactionDetail[]> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const message = yield* this.readMessage(actorId, threadId, messageId);
        if (!message) return Result.err(nativeFailure("not-found", "Message is unavailable"));
        const rows = this.db
          .query<{ emoji: string; actor_id: string }, [string, string]>(
            "SELECT emoji,actor_id FROM native_surface_reactions WHERE thread_id=? AND message_id=? ORDER BY emoji,actor_id",
          )
          .all(threadId, messageId);
        const details = new Map<string, SurfaceReactionDetail>();
        for (const row of rows) {
          const detail = details.get(row.emoji) ?? { emoji: row.emoji, count: 0, users: [] };
          detail.count++;
          detail.users.push({ userId: row.actor_id });
          details.set(row.emoji, detail);
        }
        return Result.ok([...details.values()]);
      }, this),
    );
  }

  markRead(
    actorId: string,
    threadId: string,
    readerId: string,
    messageId?: string,
  ): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        const thread = yield* this.store.authorizeThread(actorId, threadId);
        const message = messageId
          ? yield* this.readMessage(actorId, threadId, messageId)
          : (yield* this.listMessages(actorId, threadId, { limit: 1 }))[0];
        if (messageId && !message)
          return Result.err(nativeFailure("not-found", "Message is unavailable"));
        if (!message) return Result.ok(undefined);
        const changed = this.db
          .query(
            "INSERT INTO native_surface_read(thread_id,reader_id,position,message_index,generation) VALUES(?,?,?,?,?) ON CONFLICT(thread_id,reader_id) DO UPDATE SET position=excluded.position,message_index=excluded.message_index,generation=excluded.generation WHERE generation != excluded.generation OR (position,message_index) < (excluded.position,excluded.message_index)",
          )
          .run(threadId, readerId, message.position, message.index, thread.historyGeneration);
        if (changed.changes > 0) this.store.notifyDisplayChanged(threadId);
        return Result.ok(undefined);
      }, this),
    );
  }

  personalizePart(
    actorId: string,
    threadId: string,
    messageId: string,
    part: DisplayPart,
    budget: ReactorNameBudget,
  ): NativeStoreResult<DisplayPart> {
    if (part.type !== "data-reactions") return Result.ok(part);

    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.store.authorizeThread(actorId, threadId);
        const rows = this.db
          .query<{ emoji: string; actor_id: string }, [string, string]>(
            "SELECT emoji,actor_id FROM native_surface_reactions WHERE thread_id=? AND message_id=? ORDER BY emoji,actor_id",
          )
          .all(threadId, messageId);
        const reacted = new Set<string>();
        const names = new Map<string, string[]>();
        const displayNames = new Map<string, string>();
        for (const row of rows) {
          if (row.actor_id === actorId) reacted.add(row.emoji);
          const users = names.get(row.emoji) ?? [];
          if (users.length >= 5) continue;
          let displayName = displayNames.get(row.actor_id);
          if (displayName === undefined) {
            const user = yield* this.store.getUser(row.actor_id);
            displayName = user.displayName;
            displayNames.set(row.actor_id, displayName);
          }
          users.push(displayName);
          names.set(row.emoji, users);
        }
        return Result.ok({
          ...part,
          data: {
            items: part.data.items.map((item) => {
              const own = { ...item, reacted: reacted.has(item.emoji) };
              const userNames = names.get(item.emoji) ?? [];
              const named = {
                ...own,
                userNames,
                overflowCount: Math.max(0, item.count - userNames.length),
              };
              return budget.take(jsonBytes(named) - jsonBytes(item)) ? named : own;
            }),
          },
        });
      }, this),
    );
  }

  personalizeMessage(
    actorId: string,
    threadId: string,
    message: DisplayMessage,
    budget: ReactorNameBudget,
  ): NativeStoreResult<DisplayMessage> {
    return Result.all(
      message.parts.map((part) =>
        this.personalizePart(actorId, threadId, message.id, part, budget),
      ),
    ).map((parts) => ({ ...message, parts }));
  }

  markTurnRead(actorId: string, threadId: string, turnId: string): NativeStoreResult<void> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.store.authorizeThread(actorId, threadId);
        const row = this.db
          .query<MessageRow, [string, string]>(
            `${MESSAGE_SELECT} AND json_extract(r.data_json,'$.value.turnId')=? ORDER BY CAST(m.key AS INTEGER) DESC LIMIT 1`,
          )
          .get(threadId, turnId);
        if (!row) return Result.err(nativeFailure("not-found", "Turn is unavailable"));
        const message = yield* decodeMessageRow(row);
        return this.markRead(actorId, threadId, actorId, message.message.id);
      }, this),
    );
  }

  private actionStatus(
    actorId: string,
    input: NativeActionInput,
  ): NativeStoreResult<"ready" | "already-applied" | "stale"> {
    return nativeStoreTransaction(this.db, () =>
      Result.gen(function* () {
        yield* this.store.authorizeThread(actorId, input.threadId, true);
        const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
        const receipt = this.db
          .query<{ fingerprint: string }, [string, string]>(
            "SELECT fingerprint FROM native_surface_actions WHERE actor_id=? AND command_id=?",
          )
          .get(actorId, input.commandId);
        if (receipt)
          return receipt.fingerprint === fingerprint
            ? Result.ok("already-applied" as const)
            : Result.err(nativeFailure("conflict", "Action command ID was reused"));
        const row = yield* this.readMessage(actorId, input.threadId, input.messageId);
        const actions = row?.message.parts.find((part) => part.type === "data-actions");
        if (
          !actions ||
          actions.data.requestId !== input.requestId ||
          actions.data.revision !== input.revision
        )
          return Result.ok("stale" as const);
        if (
          !actions.data.actions.some(
            (action) => action.actionId === input.actionId && !action.disabled,
          )
        )
          return Result.ok("stale" as const);
        return Result.ok("ready" as const);
      }, this),
    );
  }

  async invokeAction(
    actorId: string,
    input: NativeActionInput,
  ): Promise<NativeStoreResult<{ outcome: "accepted" | "already-applied" | "stale" }>> {
    return Result.gen(async function* () {
      const status = yield* this.actionStatus(actorId, input);
      if (status !== "ready") return Result.ok({ outcome: status });
      if (!this.dispatchAction)
        return Result.err(nativeFailure("invalid", "Native action delivery is unavailable"));
      yield* Result.await(this.dispatchAction(actorId, input));
      yield* nativeStoreTransaction(this.db, () => {
        this.db
          .query(
            "INSERT OR IGNORE INTO native_surface_actions(actor_id,command_id,fingerprint) VALUES(?,?,?)",
          )
          .run(
            actorId,
            input.commandId,
            createHash("sha256").update(JSON.stringify(input)).digest("hex"),
          );
        return Result.ok(undefined);
      });
      return Result.ok({ outcome: "accepted" as const });
    }, this);
  }
}
