import {
  installNativeConversationSource,
  readNativeConversationContentRevision,
  readNativeConversationThreads,
  readNativeConversationMessages,
  readNativeConversationAttachments,
  readNativeConversationTurnTimings,
  readNativeDmContextGapMs,
} from "@stanley2058/lilac-native-store/conversation-source";
import { startsContextWindow } from "@stanley2058/lilac-client-protocol/outline";
import {
  countAutoInjectRankingTokens,
  type AutoInjectRankingCorpus,
} from "./thread-auto-inject-ranking";
import { SUMMARY_QUIET_MS } from "./thread-summary-policy";
import { CONVERSATION_FACET_WEIGHTS as FACET_WEIGHTS } from "./thread-search-weights";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import * as sqliteVec from "sqlite-vec";
import type { CoreConfig } from "@stanley2058/lilac-utils/core-config/types";
import { createLogger } from "@stanley2058/lilac-utils/logging";
import {
  classifyBunSqliteError,
  CorruptPersistedFields,
  MalformedSerialization,
  runBunSqliteTransaction,
  UnsupportedVersion,
  type PersistedDataError,
  type PersistedDataIssueCode,
} from "@stanley2058/lilac-utils/persistence";
import { resolveRouterSessionConfig } from "@stanley2058/lilac-utils/router-session-config";
import { formatTaggedErrorForLog } from "@stanley2058/lilac-utils/tagged-error-log";
import { Panic, Result, TaggedError, type Result as ResultType } from "better-result";

import type {
  ConversationThreadEmbeddingFacet,
  ConversationThreadFacetInput,
} from "./thread-embedding";
import {
  CONVERSATION_THREAD_SUMMARY_FORMAT_VERSION,
  decodeConversationThreadSummaryRow,
  type ConversationThreadAboutness,
  type ConversationThreadImportance,
  type DecodedConversationThreadSummaryRow,
  type PersistedConversationThreadSummaryRow,
} from "./thread-summary-persistence-codec";
import { isDiscordSessionDividerText } from "@stanley2058/lilac-discord-store/discord-session-divider";
import { splitByDiscordWindowOldestToNewest } from "@stanley2058/lilac-discord-store/merge-window";
import { parseLeadingContinueDirective } from "@stanley2058/lilac-discord-store/directives";
import { configureSqliteConnection } from "@stanley2058/lilac-utils/sqlite";
import {
  CJK_RE,
  parseTextSearchQuery,
  type TextSearchQuery,
} from "@stanley2058/lilac-utils/text-search-query";
import type { DiscordSearchIndexedMessage } from "@stanley2058/lilac-discord-store/discord-search-store";
import type { DiscordIndexedAttachmentMeta } from "@stanley2058/lilac-discord-store/discord-attachment";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";

const SEARCH_LIMIT_MAX = 50;
const THREAD_DISCOVERY_GAP_MS = 60 * 60 * 1000;
const threadStoreLogger = createLogger({ module: "conversation-thread-store" });

function resultErrorOrNull<T, E>(result: ResultType<T, E>): E | null {
  const select = result.match<() => E | null>({
    ok: () => () => null,
    err: (error) => () => error,
  });
  return select();
}

function selectResultValue<T, E extends Error>(result: ResultType<T, E>): T {
  const select = result.match<() => T>({
    ok: (value) => () => value,
    err: (error) => () => adaptToolResultToHost(Result.err(error)),
  });
  return select();
}

export const CONVERSATION_THREAD_SUMMARY_VERSION = 6;
export const CONVERSATION_THREAD_EMBEDDING_VERSION = 1;

export type ConversationThreadKind = "discord_thread" | "inferred_channel_thread" | "native_thread";

export type ConversationThreadRepairKind = "content" | "topology";

export type ConversationThreadRefreshResult = {
  channels: number;
  threads: number;
  messages: number;
};

export type ConversationThreadContentInvalidationResult = {
  messages: number;
  threads: number;
};

type ConversationThreadGroupingMode = "mention" | "active";

export type ConversationThreadRow = {
  thread_id: string;
  channel_id: string;
  guild_id: string | null;
  parent_channel_id: string | null;
  kind: ConversationThreadKind;
  start_message_id: string;
  end_message_id: string;
  start_ts: number;
  end_ts: number;
  message_count: number;
  updated_at: number;
  last_summarized_at: number | null;
  last_embedded_at: number | null;
  summary_input_hash: string | null;
  summary_prompt_context_hash: string | null;
  embedding_input_hash: string | null;
  summary_version: number;
  embedding_version: number;
  maintenance_attempted_at: number | null;
  maintenance_retry_after: number | null;
};

export type ConversationThreadSummarizationEligibilityReason =
  | "forced"
  | "never-summarized"
  | "content-changed"
  | "summary-version"
  | "embedding-missing"
  | "embedding-outdated"
  | "embedding-version"
  | "embedding-model";

export type ConversationThreadSummarizationEligibility = {
  thread: ConversationThreadRow;
  reasons: ConversationThreadSummarizationEligibilityReason[];
  summaryIsStale: boolean;
  embeddingIsStale: boolean;
};

export type ConversationThreadSummaryRow = PersistedConversationThreadSummaryRow;

export type ConversationThreadMessage = {
  surface?: "discord" | "native";
  channelId: string;
  messageId: string;
  ordinal: number;
  userId: string;
  userName?: string;
  text: string;
  ts: number;
  attachments: DiscordIndexedAttachmentMeta[];
};

export type { ConversationThreadAboutness, ConversationThreadImportance };

export type ConversationThreadAboutnessInput = {
  domains?: string[];
  situations?: string[];
  complaintTargets?: string[];
  entities?: string[];
  userWouldAskForThisAs?: string[];
};

export type ConversationThreadSummaryInput = {
  title: string;
  brief: string;
  topics: string[];
  retrievalHints?: string[];
  aboutness?: ConversationThreadAboutnessInput;
  importance?: ConversationThreadImportance;
  importanceReasons?: string[];
  /** Unknown ids are dropped. */
  anchorMessageId?: string;
};

export type ConversationThreadSummary = {
  title: string;
  brief: string;
  topics: string[];
  retrievalHints: string[];
  aboutness: ConversationThreadAboutness;
  importance: ConversationThreadImportance;
  importanceReasons: string[];
};

export type ConversationThreadSummaryEntry = ConversationThreadSummary & {
  entryOrdinal: number;
  anchorOrdinal?: number;
};

export type ConversationThreadEntryFacet = ConversationThreadFacetInput & {
  entryOrdinal: number;
};

export function conversationThreadEntryId(threadId: string, entryOrdinal: number): string {
  return entryOrdinal === 0 ? threadId : `${threadId}#${entryOrdinal}`;
}

export type ConversationThreadSearchHit = {
  threadId: string;
  entryOrdinal: number;
  anchorOrdinal?: number;
  /** Set only while the thread still has the message. */
  anchorMessageId?: string;
  /** A re-summary replaces every entry, so this detects stale hits. */
  summaryUpdatedAt: number;
  channelId: string;
  guildId?: string;
  parentChannelId?: string;
  kind: ConversationThreadKind;
  sourceRevision?: string;
  title: string;
  brief: string;
  topics: string[];
  retrievalHints: string[];
  aboutness: ConversationThreadAboutness;
  importance: ConversationThreadImportance;
  importanceReasons: string[];
  startTs: number;
  endTs: number;
  messageCount: number;
  score: number;
  lexicalScore: number;
  semanticScore: number;
  startMessageId: string;
  endMessageId: string;
  summarized: boolean;
  stale: boolean;
};

export type ConversationThreadSearchFilters = {
  surface?: "discord" | "native";
  participantSurface?: "discord" | "native";
  sessionId?: string;
  participantId?: string;
  participantIdsAny?: readonly string[];
  beforeTs?: number;
  afterTs?: number;
};

export type ConversationThreadSearchAllowlist = {
  channelIds: readonly string[];
  guildIds: readonly string[];
};

export type ConversationThreadReadResult = {
  thread: ConversationThreadRow;
  summary: ConversationThreadSummary | null;
  entries: ConversationThreadSummaryEntry[];
  messages: ConversationThreadMessage[];
  totalMessages: number;
};

type IndexedMessageRow = {
  channel_id: string;
  guild_id: string | null;
  parent_channel_id: string | null;
  session_type: string | null;
  message_id: string;
  user_id: string;
  user_name: string | null;
  text: string;
  ts: number;
  edited_ts: number | null;
  updated_ts: number;
  attachments_hash: string | null;
  is_chat: number;
  reply_to_channel_id: string | null;
  reply_to_message_id: string | null;
};

// The summary's `updated_at` shadows the thread's in a joined row, so the thread's is aliased.
type ThreadEntryRow = ConversationThreadRow & SummaryEntryRow & { thread_updated_at: number };

type SummaryEntryRow = PersistedConversationThreadSummaryRow & {
  entry_ordinal: number;
  summary_updated_at: number;
  anchor_ordinal: number | null;
  anchor_message_id: string | null;
};

type ThreadSearchRow = ThreadEntryRow & {
  lexical_score: number;
};

type ThreadSemanticSearchRow = ThreadEntryRow & {
  semantic_score: number;
};

type NativeDmState = { changeKey: string; windows: string };
/** Without a hash, the thread has a turn that does not decode. */
type NativeThreadState = { changeKey: string; hash: string | null };
type NativeRefresh = {
  threadStates: Map<string, NativeThreadState>;
  dmStates: Map<string, NativeDmState>;
};

type FacetRow = {
  entry_ordinal: number;
  facet: ConversationThreadEmbeddingFacet;
  text: string;
};

const SUMMARY_ENTRY_COLUMNS = `
          s.title,
          s.brief,
          s.topics_json,
          s.retrieval_hints_json,
          s.aboutness_json,
          s.importance,
          s.importance_reasons_json,
          s.created_at,
          s.updated_at,
          s.summary_format_version,
          s.entry_ordinal,
          s.updated_at AS summary_updated_at,
          am.ordinal AS anchor_ordinal,
          am.message_id AS anchor_message_id`;

const SUMMARY_ENTRY_ANCHOR_JOIN = `
        LEFT JOIN conversation_thread_messages am
          ON am.thread_id = s.thread_id
         AND am.message_id = s.anchor_message_id`;

const SEMANTIC_SIMILARITY_FLOOR = 0.15;

export type ConversationThreadStoreOptions = {
  surfaceDbPath?: string;
  nativeDbPath?: string;
  mainAgentUserNames?: readonly string[];
  onPersistenceDiagnostic?: (diagnostic: ConversationThreadPersistenceDiagnostic) => void;
};

export type ConversationThreadPersistenceDiagnostic = {
  readonly table: "conversation_thread_summaries";
  readonly field: string;
  readonly version: number;
  readonly issueCode: PersistedDataIssueCode;
  readonly recordId: string;
};

export class ConversationThreadSqliteDriverFailure extends TaggedError(
  "ConversationThreadSqliteDriverFailure",
)<{
  readonly operation:
    | "attach-surface-db"
    | "inspect-surface-db"
    | "load-vector-extension"
    | "upsert-summary";
  readonly code: string;
  readonly message: string;
}> {}

function classifyConversationThreadSqliteDriverFailure(
  cause: Error,
  operation: ConversationThreadSqliteDriverFailure["operation"] = "upsert-summary",
): ConversationThreadSqliteDriverFailure | undefined {
  const sqliteError = classifyBunSqliteError(cause);
  if (sqliteError === undefined) return undefined;
  return new ConversationThreadSqliteDriverFailure({
    operation,
    code: sqliteError.code,
    message: "Conversation thread summary SQLite write failed",
  });
}

/** Describes a failure of the database or of its data. Any other error is a defect. */
export function describeThreadStoreFailure(cause: Error): string | undefined {
  if (
    UnsupportedVersion.is(cause) ||
    MalformedSerialization.is(cause) ||
    CorruptPersistedFields.is(cause)
  )
    return cause.message;
  const sqliteError = classifyBunSqliteError(cause);
  return sqliteError && `The conversation index failed (${sqliteError.code})`;
}

function signalConversationThreadStoreDefect(cause: unknown): never {
  if (cause instanceof Error) return adaptToolResultToHost(Result.err(cause));
  return adaptToolResultToHost(
    Result.err(new Panic({ message: "Conversation thread store defect", cause })),
  );
}

function stableHash(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function sqlString(input: string): string {
  return `'${input.replaceAll("'", "''")}'`;
}

function truncate(input: string, maxLength: number): string {
  const normalized = input.trim().replace(/\s+/gu, " ");
  return normalized.length > maxLength ? normalized.slice(0, maxLength).trimEnd() : normalized;
}

function normalizeStringList(
  values: readonly string[] | undefined,
  maxItems: number,
  maxLength: number,
): string[] {
  return (values ?? [])
    .map((value) => truncate(value, maxLength))
    .filter((value) => value.length > 0)
    .slice(0, maxItems);
}

function normalizeAboutness(
  aboutness: ConversationThreadAboutnessInput | undefined,
): ConversationThreadAboutness {
  return {
    domains: normalizeStringList(aboutness?.domains, 8, 80),
    situations: normalizeStringList(aboutness?.situations, 8, 120),
    complaintTargets: normalizeStringList(aboutness?.complaintTargets, 8, 160),
    entities: normalizeStringList(aboutness?.entities, 20, 80),
    userWouldAskForThisAs: normalizeStringList(aboutness?.userWouldAskForThisAs, 8, 160),
  };
}

function normalizeSummary(summary: ConversationThreadSummaryInput): ConversationThreadSummary {
  return {
    title: truncate(summary.title, 120) || "Untitled conversation",
    brief: truncate(summary.brief, 1024),
    topics: normalizeStringList(summary.topics, 12, 80),
    retrievalHints: normalizeStringList(summary.retrievalHints, 8, 160),
    aboutness: normalizeAboutness(summary.aboutness),
    importance: summary.importance ?? "medium",
    importanceReasons: normalizeStringList(summary.importanceReasons, 5, 180),
  };
}

function computeThreadInputHash(messages: readonly IndexedMessageRow[]): string {
  return stableHash(
    messages
      .map((message) => {
        const fields: Array<string | number> = [
          message.channel_id,
          message.message_id,
          message.user_id,
          message.user_name ?? "",
          message.ts,
          message.edited_ts ?? "",
          message.text,
        ];
        if (message.attachments_hash !== null) fields.push(message.attachments_hash);
        return fields.join("\u001f");
      })
      .join("\u001e"),
  );
}

function computeFacetHash(facets: readonly ConversationThreadEntryFacet[]): string {
  return stableHash(
    [...facets]
      .sort((a, b) => a.entryOrdinal - b.entryOrdinal || a.facet.localeCompare(b.facet))
      .map((facet) => [facet.entryOrdinal, facet.facet, facet.text].join("\u001f"))
      .join("\u001e"),
  );
}

function buildEntryFacets(
  summary: ConversationThreadSummary,
  entryOrdinal: number,
): ConversationThreadEntryFacet[] {
  const facets: ConversationThreadFacetInput[] = [
    {
      facet: "combined",
      text: [
        summary.title,
        summary.brief,
        summary.retrievalHints.join("\n"),
        summary.aboutness.userWouldAskForThisAs.join("\n"),
        summary.aboutness.complaintTargets.join("\n"),
        summary.aboutness.domains.join("\n"),
        summary.aboutness.situations.join("\n"),
        summary.aboutness.entities.join("\n"),
        summary.topics.join("\n"),
      ].join("\n\n"),
    },
    {
      facet: "userWouldAskForThisAs",
      text: summary.aboutness.userWouldAskForThisAs.join("\n"),
    },
    {
      facet: "aboutnessComplaintTargets",
      text: summary.aboutness.complaintTargets.join("\n"),
    },
    { facet: "aboutnessDomains", text: summary.aboutness.domains.join("\n") },
    { facet: "aboutnessSituations", text: summary.aboutness.situations.join("\n") },
    { facet: "aboutnessEntities", text: summary.aboutness.entities.join("\n") },
    { facet: "retrievalHints", text: summary.retrievalHints.join("\n") },
    { facet: "title", text: summary.title },
    { facet: "brief", text: summary.brief },
    { facet: "topics", text: summary.topics.join("\n") },
  ];
  return facets
    .filter((facet) => facet.text.trim().length > 0)
    .map((facet) => ({ ...facet, entryOrdinal }));
}

type NativeTurnTiming = {
  position: number;
  created_at: number | null;
  completed_at: number | null;
};

/**
 * Uses the agent's gap rule. Turns without messages still carry timing, so they can bridge a gap
 * between two visible turns.
 */
function splitNativeDmWindows<T extends { turn_position: number }>(
  messages: readonly T[],
  turns: readonly NativeTurnTiming[],
  gapMs: number,
): T[][] {
  const windowByTurn = new Map<number, number>();
  let window = 0;
  let lastCompletedAt: number | null = null;
  for (const { position, created_at: createdAt, completed_at: completedAt } of turns) {
    const timed = createdAt !== null && completedAt !== null;
    if (timed && lastCompletedAt !== null && startsContextWindow(lastCompletedAt, createdAt, gapMs))
      window += 1;
    windowByTurn.set(position, window);
    if (timed) lastCompletedAt = completedAt;
  }
  const windows = new Map<number, T[]>();
  for (const message of messages) {
    const index = windowByTurn.get(message.turn_position) ?? window;
    const members = windows.get(index);
    if (members) members.push(message);
    else windows.set(index, [message]);
  }
  return [...windows.values()];
}

function nativeIndexedMessage(
  message: Pick<
    IndexedMessageRow,
    "channel_id" | "message_id" | "user_id" | "user_name" | "text" | "ts"
  >,
  updatedAt: number,
): IndexedMessageRow {
  return {
    channel_id: message.channel_id,
    message_id: message.message_id,
    user_id: message.user_id,
    user_name: message.user_name,
    text: message.text,
    ts: message.ts,
    guild_id: null,
    parent_channel_id: null,
    session_type: "thread",
    edited_ts: null,
    updated_ts: updatedAt,
    attachments_hash: null,
    is_chat: 1,
    reply_to_channel_id: null,
    reply_to_message_id: null,
  };
}

function facetWeightSql(alias: string): string {
  const clauses = Object.entries(FACET_WEIGHTS)
    .map(([facet, weight]) => `WHEN ${sqlString(facet)} THEN ${weight}`)
    .join(" ");
  return `CASE ${alias}.facet ${clauses} ELSE 0 END`;
}

function messageKey(channelId: string, messageId: string): string {
  return `${channelId}\u001f${messageId}`;
}

function groupInferredMessages(input: {
  messages: readonly IndexedMessageRow[];
  mode: ConversationThreadGroupingMode;
  botMentionNames: readonly string[];
  mainAgentUserNames: ReadonlySet<string>;
}): IndexedMessageRow[][] {
  const { messages, mode } = input;
  if (messages.length === 0) return [];

  const parent = messages.map((_, index) => index);
  const find = (index: number): number => {
    let current = index;
    while (parent[current] !== current) {
      parent[current] = parent[parent[current]!]!;
      current = parent[current]!;
    }
    return current;
  };
  const union = (left: number, right: number) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot === rightRoot) return;
    parent[Math.max(leftRoot, rightRoot)] = Math.min(leftRoot, rightRoot);
  };

  const byMessage = new Map<string, number>();
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    byMessage.set(messageKey(message.channel_id, message.message_id), i);
  }

  const visualGroups = splitByDiscordWindowOldestToNewest(
    messages.map((message, index) => ({
      index,
      authorId: message.user_id,
      ts: message.ts,
      hardBreakBefore: Boolean(message.reply_to_message_id),
    })),
  );

  for (const group of visualGroups) {
    const first = group[0];
    if (!first) continue;
    for (const item of group.slice(1)) {
      union(first.index, item.index);
    }
  }

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    const previous = messages[i - 1];
    if (mode === "active" && previous && message.ts - previous.ts <= THREAD_DISCOVERY_GAP_MS) {
      union(i - 1, i);
    }
  }

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (!message.reply_to_message_id) continue;
    const replyChannelId = message.reply_to_channel_id ?? message.channel_id;
    if (replyChannelId !== message.channel_id) continue;
    const targetIndex = byMessage.get(messageKey(replyChannelId, message.reply_to_message_id));
    if (targetIndex === undefined) continue;
    union(i, targetIndex);
  }

  if (mode === "active") {
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i]!;
      if (message.reply_to_message_id) continue;
      if (isConfiguredMainAgentMessageRow(message, input.mainAgentUserNames)) continue;

      const continueCount = parseLeadingContinueDirective({
        text: message.text,
        botNames: input.botMentionNames,
      });
      if (continueCount === undefined) continue;

      const start = Math.max(0, i - continueCount);
      for (let j = start; j < i; j++) {
        union(i, j);
      }
    }
  }

  const groups = new Map<number, IndexedMessageRow[]>();
  for (let i = 0; i < messages.length; i++) {
    const root = find(i);
    const group = groups.get(root);
    if (group) group.push(messages[i]!);
    else groups.set(root, [messages[i]!]);
  }

  return [...groups.values()].sort((left, right) => {
    const leftStart = left[0]!;
    const rightStart = right[0]!;
    if (leftStart.ts !== rightStart.ts) return leftStart.ts - rightStart.ts;
    return leftStart.message_id.localeCompare(rightStart.message_id);
  });
}

function resolveConversationThreadBotMentionNames(input: {
  cfg?: CoreConfig;
  mainAgentUserNames: ReadonlySet<string>;
}): string[] {
  const names: string[] = [];
  const seen = new Set<string>();

  const add = (value: string | undefined) => {
    const name = value?.trim();
    if (!name) return;
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    names.push(name);
  };

  add(input.cfg?.surface.discord.botName);
  for (const name of input.mainAgentUserNames) add(name);

  return names;
}

export function classifyConversationThreadMessageUpdate(
  before: DiscordSearchIndexedMessage | null | undefined,
  after: DiscordSearchIndexedMessage,
  cfg?: CoreConfig,
): ConversationThreadRepairKind | null {
  if (!before) return "topology";

  const attachmentContentChanged =
    JSON.stringify(before.attachments) !== JSON.stringify(after.attachments);
  const persistedContentChanged =
    before.text !== after.text || before.editedTs !== after.editedTs || attachmentContentChanged;
  const persistedTopologyFieldChanged =
    before.ref.platform !== after.ref.platform ||
    before.ref.channelId !== after.ref.channelId ||
    before.ref.messageId !== after.ref.messageId ||
    before.session.platform !== after.session.platform ||
    before.session.channelId !== after.session.channelId ||
    before.session.guildId !== after.session.guildId ||
    before.session.parentChannelId !== after.session.parentChannelId ||
    before.userId !== after.userId ||
    before.userName !== after.userName ||
    before.ts !== after.ts ||
    before.deleted !== after.deleted;

  if (!persistedContentChanged && !persistedTopologyFieldChanged) return null;
  if (persistedTopologyFieldChanged) return "topology";
  const beforeEligible = before.text.trim().length > 0 || before.attachments.length > 0;
  const afterEligible = after.text.trim().length > 0 || after.attachments.length > 0;
  if (beforeEligible !== afterEligible) return "topology";
  if (isDiscordSessionDividerText(before.text) !== isDiscordSessionDividerText(after.text)) {
    return "topology";
  }

  const botNames = resolveConversationThreadBotMentionNames({
    cfg,
    mainAgentUserNames: new Set<string>(),
  });
  const beforeContinueCount = parseLeadingContinueDirective({ text: before.text, botNames });
  const afterContinueCount = parseLeadingContinueDirective({ text: after.text, botNames });
  if (beforeContinueCount !== afterContinueCount) return "topology";

  return "content";
}

function isMainAgentMessageRow(
  message: IndexedMessageRow,
  mainAgentUserNames: ReadonlySet<string>,
): boolean {
  if (mainAgentUserNames.size === 0) return true;
  const userName = message.user_name?.trim().toLowerCase();
  return !!userName && mainAgentUserNames.has(userName);
}

function isConfiguredMainAgentMessageRow(
  message: IndexedMessageRow,
  mainAgentUserNames: ReadonlySet<string>,
): boolean {
  if (mainAgentUserNames.size === 0) return false;
  const userName = message.user_name?.trim().toLowerCase();
  return !!userName && mainAgentUserNames.has(userName);
}

function isSessionDividerBoundaryMessage(
  message: IndexedMessageRow,
  mainAgentUserNames: ReadonlySet<string>,
): boolean {
  if (!isDiscordSessionDividerText(message.text)) return false;
  return isMainAgentMessageRow(message, mainAgentUserNames);
}

function splitMessagesBySessionDivider(input: {
  messages: readonly IndexedMessageRow[];
  mainAgentUserNames: ReadonlySet<string>;
}): IndexedMessageRow[][] {
  const groups: IndexedMessageRow[][] = [];
  let current: IndexedMessageRow[] = [];

  for (const message of input.messages) {
    if (isSessionDividerBoundaryMessage(message, input.mainAgentUserNames)) {
      if (current.length > 0) groups.push(current);
      current = [];
      continue;
    }

    current.push(message);
  }

  if (current.length > 0) groups.push(current);
  return groups;
}

function resolveThreadGroupingMode(input: {
  message: IndexedMessageRow;
  cfg?: CoreConfig;
}): ConversationThreadGroupingMode {
  const { message, cfg } = input;
  if (message.session_type === "dm") return "active";
  if (message.session_type === null) return "active";
  if (!cfg) return "active";

  return (
    resolveRouterSessionConfig(cfg, {
      sessionId: message.channel_id,
      parentChannelId: message.parent_channel_id,
      guildId: message.guild_id,
    }).mode ?? cfg.surface.router.defaultMode
  );
}

export type ConversationThreadSummaryWriteResult = {
  facets: ConversationThreadEntryFacet[];
  embeddingInputHash: string;
};

function summaryFromDecodedRow(
  row: DecodedConversationThreadSummaryRow,
): ConversationThreadSummary {
  return {
    title: row.title,
    brief: row.brief,
    topics: row.topics,
    retrievalHints: row.retrievalHints,
    aboutness: row.aboutness,
    importance: row.importance,
    importanceReasons: row.importanceReasons,
  };
}

export class ConversationThreadStore {
  private readonly db: Database;
  private readonly searchDbPath: string;
  private readonly surfaceDbPath?: string;
  private readonly mainAgentUserNames: ReadonlySet<string>;
  private hasNativeSource = false;
  private nativeDataVersion: number | undefined;
  // Reading a whole DM to recompute its windows is costly, so skip a DM whose source and indexed
  // windows both match what this store last built. Other store instances write the same windows.
  private readonly nativeDmStates = new Map<string, NativeDmState>();
  // Reading every turn of a native thread on each native write is costly, so skip a thread whose
  // change key and indexed hash both match this store's last check.
  private readonly nativeThreadStates = new Map<string, NativeThreadState>();
  private unreadableNativeThreads: ReadonlySet<string> = new Set();
  private readonly onPersistenceDiagnostic: (
    diagnostic: ConversationThreadPersistenceDiagnostic,
  ) => void;
  private hasSurfaceDb: boolean;
  private vectorLoadError: string | null = null;
  private vectorLoaded = false;

  constructor(dbPath: string, options: ConversationThreadStoreOptions = {}) {
    this.db = new Database(dbPath);
    configureSqliteConnection(this.db);
    this.searchDbPath = dbPath;
    this.surfaceDbPath = options.surfaceDbPath;
    this.onPersistenceDiagnostic =
      options.onPersistenceDiagnostic ??
      ((diagnostic) => {
        threadStoreLogger.warn("conversation thread persisted summary decode failed", diagnostic);
      });
    this.mainAgentUserNames = new Set(
      (options.mainAgentUserNames ?? [])
        .map((name) => name.trim().toLowerCase())
        .filter((name) => name.length > 0),
    );
    this.hasSurfaceDb = this.attachSurfaceDb();
    this.loadVectorExtension();
    this.migrate();
    installNativeConversationSource(this.db, options.nativeDbPath);
    this.hasNativeSource = options.nativeDbPath !== undefined;
    this.installMessageSource();
  }

  attachNativeSource(databasePath: string): void {
    installNativeConversationSource(this.db, databasePath);
    this.hasNativeSource = true;
    this.nativeDataVersion = undefined;
    this.nativeDmStates.clear();
    this.nativeThreadStates.clear();
  }

  private installMessageSource(): void {
    this.db.run(`CREATE TEMP VIEW conversation_source_messages AS
      SELECT 'discord' AS surface, channel_id,message_id,user_id,user_name,text,ts,deleted
      FROM discord_search_messages
      UNION ALL SELECT 'native',channel_id,message_id,user_id,user_name,text,ts,0
      FROM native_conversation_messages`);
  }

  refreshNativeThreads(): void {
    if (!this.hasNativeSource) return;
    const version = this.db
      .query<{ data_version: number }, []>("PRAGMA native_conversation.data_version")
      .get()?.data_version;
    if (version !== undefined && version === this.nativeDataVersion) return;
    const startedAt = performance.now();
    const refreshed = this.db.transaction(() => {
      // Locks the index alone. BEGIN IMMEDIATE would also lock the attached native store, and Core's
      // main thread would wait for this refresh with each write to it.
      this.db.run("UPDATE conversation_threads SET thread_id=thread_id WHERE 0");
      return this.materializeNativeThreads();
    })();
    for (const [threadId, state] of refreshed.dmStates) this.nativeDmStates.set(threadId, state);
    for (const [threadId, state] of refreshed.threadStates)
      this.nativeThreadStates.set(threadId, state);
    // Remember the version from before the scan so a concurrent commit cannot be skipped.
    this.nativeDataVersion = version;
    threadStoreLogger.debug("conversation.thread.native_refresh", {
      elapsedMs: performance.now() - startedAt,
    });
  }

  /** Record the returned states once the transaction commits. */
  private materializeNativeThreads(): NativeRefresh {
    const { threads, unreadable } = selectResultValue(readNativeConversationThreads(this.db));
    const gapMs = selectResultValue(readNativeDmContextGapMs(this.db));
    for (const [threadId, error] of unreadable)
      if (!this.unreadableNativeThreads.has(threadId)) this.reportSkipped(threadId, error);
    this.unreadableNativeThreads = new Set(unreadable.keys());
    const sourceIds = new Set([...threads.map((thread) => thread.id), ...unreadable.keys()]);
    for (const row of this.db
      .query<{ thread_id: string; channel_id: string }, []>(
        "SELECT thread_id,channel_id FROM conversation_threads WHERE kind='native_thread'",
      )
      .all()) {
      if (!sourceIds.has(row.channel_id)) this.deleteThread(row.thread_id);
    }
    // A DM hidden by a pending mutation loses its windows, so it must rebuild when it returns.
    for (const threadId of this.nativeDmStates.keys()) {
      if (!sourceIds.has(threadId)) this.nativeDmStates.delete(threadId);
    }
    for (const threadId of this.nativeThreadStates.keys()) {
      if (!sourceIds.has(threadId)) this.nativeThreadStates.delete(threadId);
    }
    const refreshed: NativeRefresh = { threadStates: new Map(), dmStates: new Map() };
    for (const thread of threads) {
      if (thread.dm === 1) {
        const state = this.materializeNativeDm(thread, gapMs);
        if (state) refreshed.dmStates.set(thread.id, state);
        continue;
      }
      const threadId = `native:${thread.id}`;
      const existing = this.getThread(threadId);
      const checked = this.nativeThreadStates.get(thread.id);
      if (
        checked?.changeKey === thread.change_key &&
        checked.hash === (existing?.summary_input_hash ?? null)
      )
        continue;
      const revision = readNativeConversationContentRevision(this.db, thread.id);
      const hash = `native:${stableHash(revision)}`;
      refreshed.threadStates.set(thread.id, { changeKey: thread.change_key, hash });
      if (existing?.summary_input_hash === hash) continue;
      // Rebuild changed native entries so removed text cannot survive in a previous summary.
      this.deleteThread(threadId);
      const messages = readNativeConversationMessages(this.db, thread.id);
      if (messages.isErr()) {
        this.reportSkipped(thread.id, messages.error);
        refreshed.threadStates.set(thread.id, { changeKey: thread.change_key, hash: null });
        continue;
      }
      this.upsertThread({
        threadId,
        kind: "native_thread",
        parentChannelId: null,
        messages: messages.value.map((message) => nativeIndexedMessage(message, thread.updated_at)),
      });
      this.db.run(
        "UPDATE conversation_threads SET summary_input_hash=?,updated_at=?,end_ts=? WHERE thread_id=?",
        [hash, thread.updated_at, thread.updated_at, threadId],
      );
    }
    return refreshed;
  }

  private reportSkipped(nativeThreadId: string, error: PersistedDataError): void {
    threadStoreLogger.warn("conversation index skipped a native thread that does not decode", {
      nativeThreadId,
      ...formatTaggedErrorForLog(error),
    });
  }

  private readNativeDmWindowState(threadId: string): string {
    return this.db
      .query<{ thread_id: string; summary_input_hash: string | null }, [string]>(
        "SELECT thread_id,summary_input_hash FROM conversation_threads WHERE kind='native_thread' AND channel_id=? ORDER BY thread_id",
      )
      .all(threadId)
      .map((row) => `${row.thread_id}\u001f${row.summary_input_hash}`)
      .join("\u001e");
  }

  /**
   * One thread per context window, so a closed window is summarized once. Returns null when the DM
   * is unchanged since this store last built it.
   */
  private materializeNativeDm(
    thread: { id: string; change_key: string; updated_at: number },
    gapMs: number,
  ): NativeDmState | null {
    // Turn and input writes move the change key, which covers the turn timing that places window
    // boundaries. Each window still compares its own message hash before it is rebuilt.
    const changeKey = `${gapMs}\u001f${thread.change_key}`;
    const built = this.nativeDmStates.get(thread.id);
    if (
      built?.changeKey === changeKey &&
      built.windows === this.readNativeDmWindowState(thread.id)
    ) {
      return null;
    }
    const source = readNativeConversationTurnTimings(this.db, thread.id).andThen((turns) =>
      readNativeConversationMessages(this.db, thread.id).map((messages) => ({ turns, messages })),
    );
    if (source.isErr()) {
      // Closed windows keep their summaries: which windows changed is only known after decoding.
      this.reportSkipped(thread.id, source.error);
      return { changeKey, windows: this.readNativeDmWindowState(thread.id) };
    }
    const { turns, messages: sourceMessages } = source.value;
    const windows = splitNativeDmWindows(sourceMessages, turns, gapMs).map((window) =>
      window.map((message) => nativeIndexedMessage(message, thread.updated_at)),
    );
    const windowIds = new Set<string>();
    for (const [index, messages] of windows.entries()) {
      const threadId = `native:${thread.id}:${messages[0]!.message_id}`;
      windowIds.add(threadId);
      if (this.getThread(threadId)?.summary_input_hash === computeThreadInputHash(messages)) {
        continue;
      }
      this.deleteThread(threadId);
      this.upsertThread({ threadId, kind: "native_thread", parentChannelId: null, messages });
      if (index < windows.length - 1) continue;
      // The open window stays quiet-gated on the thread's last update, like other native threads.
      this.db.run("UPDATE conversation_threads SET updated_at=?,end_ts=? WHERE thread_id=?", [
        thread.updated_at,
        thread.updated_at,
        threadId,
      ]);
    }
    for (const row of this.db
      .query<{ thread_id: string }, [string]>(
        "SELECT thread_id FROM conversation_threads WHERE kind='native_thread' AND channel_id=?",
      )
      .all(thread.id)) {
      if (!windowIds.has(row.thread_id)) this.deleteThread(row.thread_id);
    }
    return { changeKey, windows: this.readNativeDmWindowState(thread.id) };
  }

  close(): void {
    this.db.close();
  }

  /**
   * Discord channels are rematerialized only on new activity, so an index reset would leave quiet
   * channels out of memory. The flag survives restarts until every channel has been rebuilt.
   */
  isDiscordRebuildPending(): boolean {
    const row = this.db
      .query<{ pending: number }, []>(
        "SELECT discord_rebuild_pending AS pending FROM conversation_index_v3",
      )
      .get();
    return row?.pending === 1;
  }

  completeDiscordRebuild(): void {
    this.db.run("UPDATE conversation_index_v3 SET discord_rebuild_pending = 0");
  }

  isVectorSearchAvailable(): boolean {
    return this.vectorLoaded;
  }

  getVectorLoadError(): string | null {
    return this.vectorLoadError;
  }

  private loadVectorExtension(): void {
    const loaded = Result.try({
      try: () => sqliteVec.load(this.db),
      catch: (cause) => cause,
    });
    loaded.match({
      ok: () => () => {
        this.vectorLoaded = true;
        this.vectorLoadError = null;
      },
      err: (error) => () => {
        if (!(error instanceof Error)) return signalConversationThreadStoreDefect(error);
        const sqliteFailure = classifyConversationThreadSqliteDriverFailure(
          error,
          "load-vector-extension",
        );
        if (!sqliteFailure) return signalConversationThreadStoreDefect(error);
        this.vectorLoaded = false;
        this.vectorLoadError = sqliteFailure.message;
      },
    })();
  }

  private attachSurfaceDb(): boolean {
    const surfaceDbPath = this.surfaceDbPath;
    if (!surfaceDbPath || surfaceDbPath === this.searchDbPath) return false;
    const attached = Result.try({
      try: () => {
        this.db.run(`ATTACH DATABASE ${sqlString(surfaceDbPath)} AS surface`);
        if (!this.hasRequiredSurfaceTables()) {
          this.db.run("DETACH DATABASE surface");
          return false;
        }
        return true;
      },
      catch: (cause) => cause,
    });
    return attached.match({
      ok: (value) => () => value,
      err: (error) => () => {
        if (!(error instanceof Error)) return signalConversationThreadStoreDefect(error);
        if (!classifyConversationThreadSqliteDriverFailure(error, "attach-surface-db")) {
          return signalConversationThreadStoreDefect(error);
        }
        return false;
      },
    })();
  }

  private hasRequiredSurfaceTables(): boolean {
    const checked = Result.try({
      try: () => {
        const rows = this.db
          .query(
            `
          SELECT name
          FROM surface.sqlite_master
          WHERE type = 'table'
            AND name IN ('discord_sessions', 'discord_message_relations')
          `,
          )
          .all() as Array<{ name: string }>;
        return rows.length === 2;
      },
      catch: (cause) => cause,
    });
    return checked.match({
      ok: (value) => () => value,
      err: (error) => () => {
        if (!(error instanceof Error)) return signalConversationThreadStoreDefect(error);
        if (!classifyConversationThreadSqliteDriverFailure(error, "inspect-surface-db")) {
          return signalConversationThreadStoreDefect(error);
        }
        return false;
      },
    })();
  }

  private ensureSurfaceDb(): boolean {
    if (this.hasSurfaceDb) return true;
    this.hasSurfaceDb = this.attachSurfaceDb();
    return this.hasSurfaceDb;
  }

  private tableHasColumn(
    tableName:
      | "conversation_index_v3"
      | "conversation_threads"
      | "conversation_thread_summaries"
      | "conversation_thread_facets",
    columnName: string,
  ): boolean {
    const rows = this.db.query(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
    return rows.some((row) => row.name === columnName);
  }

  private reportPersistenceError(error: PersistedDataError): void {
    this.onPersistenceDiagnostic({
      table: "conversation_thread_summaries",
      field: error.field,
      version: error.version,
      issueCode: error.issueCode,
      recordId: error.recordId,
    });
  }

  private migrate(): void {
    const reset = this.db.transaction(() => {
      const current = this.db
        .query("SELECT name FROM sqlite_master WHERE name='conversation_index_v3'")
        .get();
      if (current) return;
      for (const table of [
        "conversation_index_v2",
        "conversation_thread_facets_fts",
        "conversation_thread_embeddings",
        "conversation_thread_facets",
        "conversation_thread_summaries",
        "conversation_thread_messages",
        "conversation_threads",
      ])
        this.db.run(`DROP TABLE IF EXISTS ${table}`);
      this.db.run(
        "CREATE TABLE conversation_index_v3 (version INTEGER NOT NULL, discord_rebuild_pending INTEGER NOT NULL)",
      );
      this.db.run("INSERT INTO conversation_index_v3 VALUES (3, 1)");
    });
    reset();
    // A marker written before the rebuild flag existed belongs to an index that was never rebuilt.
    if (!this.tableHasColumn("conversation_index_v3", "discord_rebuild_pending")) {
      this.db.run(
        "ALTER TABLE conversation_index_v3 ADD COLUMN discord_rebuild_pending INTEGER NOT NULL DEFAULT 1",
      );
    }

    this.db.run(`
      CREATE TABLE IF NOT EXISTS conversation_threads (
        thread_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        guild_id TEXT,
        parent_channel_id TEXT,
        kind TEXT NOT NULL,
        start_message_id TEXT NOT NULL,
        end_message_id TEXT NOT NULL,
        start_ts INTEGER NOT NULL,
        end_ts INTEGER NOT NULL,
        message_count INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_summarized_at INTEGER,
        last_embedded_at INTEGER,
        summary_input_hash TEXT,
        summary_prompt_context_hash TEXT,
        embedding_input_hash TEXT,
        summary_version INTEGER NOT NULL DEFAULT ${CONVERSATION_THREAD_SUMMARY_VERSION},
        embedding_version INTEGER NOT NULL DEFAULT ${CONVERSATION_THREAD_EMBEDDING_VERSION},
        maintenance_attempted_at INTEGER,
        maintenance_retry_after INTEGER
      );
    `);

    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_conversation_threads_channel_end_ts
      ON conversation_threads(channel_id, end_ts DESC);
    `);

    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_conversation_threads_updated_at
      ON conversation_threads(updated_at ASC);
    `);

    if (!this.tableHasColumn("conversation_threads", "summary_prompt_context_hash")) {
      this.db.run(`
        ALTER TABLE conversation_threads
        ADD COLUMN summary_prompt_context_hash TEXT;
      `);
    }

    if (!this.tableHasColumn("conversation_threads", "maintenance_attempted_at")) {
      this.db.run(`
        ALTER TABLE conversation_threads
        ADD COLUMN maintenance_attempted_at INTEGER;
      `);
    }

    if (!this.tableHasColumn("conversation_threads", "maintenance_retry_after")) {
      this.db.run(`
        ALTER TABLE conversation_threads
        ADD COLUMN maintenance_retry_after INTEGER;
      `);
    }

    this.db.run(`
      CREATE TABLE IF NOT EXISTS conversation_thread_messages (
        thread_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        PRIMARY KEY (thread_id, message_id)
      );
    `);

    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_conversation_thread_messages_thread_ordinal
      ON conversation_thread_messages(thread_id, ordinal ASC);
    `);

    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_conversation_thread_messages_channel_message
      ON conversation_thread_messages(channel_id, message_id);
    `);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS conversation_thread_summaries (
        thread_id TEXT NOT NULL,
        entry_ordinal INTEGER NOT NULL DEFAULT 0,
        anchor_message_id TEXT,
        title TEXT NOT NULL,
        brief TEXT NOT NULL,
        topics_json TEXT NOT NULL,
        retrieval_hints_json TEXT NOT NULL DEFAULT '[]',
        aboutness_json TEXT NOT NULL DEFAULT '{}',
        importance TEXT NOT NULL DEFAULT 'medium',
        importance_reasons_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        summary_format_version INTEGER,
        PRIMARY KEY (thread_id, entry_ordinal)
      );
    `);

    if (!this.tableHasColumn("conversation_thread_summaries", "summary_format_version")) {
      this.db.run(`
        ALTER TABLE conversation_thread_summaries
        ADD COLUMN summary_format_version INTEGER;
      `);
    }

    if (!this.tableHasColumn("conversation_thread_summaries", "importance")) {
      this.db.run(`
        ALTER TABLE conversation_thread_summaries
        ADD COLUMN importance TEXT NOT NULL DEFAULT 'medium';
      `);
    }

    if (!this.tableHasColumn("conversation_thread_summaries", "retrieval_hints_json")) {
      this.db.run(`
        ALTER TABLE conversation_thread_summaries
        ADD COLUMN retrieval_hints_json TEXT NOT NULL DEFAULT '[]';
      `);
    }

    if (!this.tableHasColumn("conversation_thread_summaries", "importance_reasons_json")) {
      this.db.run(`
        ALTER TABLE conversation_thread_summaries
        ADD COLUMN importance_reasons_json TEXT NOT NULL DEFAULT '[]';
      `);
    }

    if (!this.tableHasColumn("conversation_thread_summaries", "aboutness_json")) {
      this.db.run(`
        ALTER TABLE conversation_thread_summaries
        ADD COLUMN aboutness_json TEXT NOT NULL DEFAULT '{}';
      `);
    }

    this.db.run(`
      CREATE TABLE IF NOT EXISTS conversation_thread_facets (
        thread_id TEXT NOT NULL,
        entry_ordinal INTEGER NOT NULL DEFAULT 0,
        facet TEXT NOT NULL,
        text TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (thread_id, entry_ordinal, facet)
      );
    `);

    if (this.tableHasColumn("conversation_thread_facets", "weight")) {
      this.db.run(`
        ALTER TABLE conversation_thread_facets
        DROP COLUMN weight;
      `);
    }

    this.db.run(`
      CREATE VIRTUAL TABLE IF NOT EXISTS conversation_thread_facets_fts
      USING fts5(
        text,
        content='conversation_thread_facets',
        content_rowid='rowid',
        tokenize='unicode61 remove_diacritics 2'
      );
    `);

    this.db.run(`
      CREATE TRIGGER IF NOT EXISTS conversation_thread_facets_ai
      AFTER INSERT ON conversation_thread_facets
      BEGIN
        INSERT INTO conversation_thread_facets_fts(rowid, text)
        VALUES (new.rowid, new.text);
      END;
    `);

    this.db.run(`
      CREATE TRIGGER IF NOT EXISTS conversation_thread_facets_ad
      AFTER DELETE ON conversation_thread_facets
      BEGIN
        INSERT INTO conversation_thread_facets_fts(conversation_thread_facets_fts, rowid, text)
        VALUES ('delete', old.rowid, old.text);
      END;
    `);

    this.db.run(`
      CREATE TRIGGER IF NOT EXISTS conversation_thread_facets_au
      AFTER UPDATE ON conversation_thread_facets
      BEGIN
        INSERT INTO conversation_thread_facets_fts(conversation_thread_facets_fts, rowid, text)
        VALUES ('delete', old.rowid, old.text);
        INSERT INTO conversation_thread_facets_fts(rowid, text)
        VALUES (new.rowid, new.text);
      END;
    `);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS conversation_thread_embeddings (
        thread_id TEXT NOT NULL,
        entry_ordinal INTEGER NOT NULL DEFAULT 0,
        facet TEXT NOT NULL,
        model_id TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        embedding BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (thread_id, entry_ordinal, facet, model_id)
      );
    `);

    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_conversation_thread_embeddings_model
      ON conversation_thread_embeddings(model_id, dimensions);
    `);
  }

  listMaterializationChannelIds(): string[] {
    const rows = this.db
      .query(
        `
        SELECT channel_id
        FROM discord_search_messages
        UNION
        SELECT channel_id
        FROM conversation_threads
        ORDER BY channel_id ASC
        `,
      )
      .all() as Array<{ channel_id: string }>;
    return rows.map((row) => row.channel_id);
  }

  refreshInferredThreads(input?: { cfg?: CoreConfig }): ConversationThreadRefreshResult {
    const result: ConversationThreadRefreshResult = { channels: 0, threads: 0, messages: 0 };
    for (const channelId of this.listMaterializationChannelIds()) {
      const channelResult = this.refreshInferredChannel({ channelId, cfg: input?.cfg });
      result.channels += channelResult.channels;
      result.threads += channelResult.threads;
      result.messages += channelResult.messages;
    }
    return result;
  }

  refreshInferredChannel(input: {
    channelId: string;
    cfg?: CoreConfig;
  }): ConversationThreadRefreshResult {
    const hasSurfaceDb = this.ensureSurfaceDb();
    const metadataSelect = hasSurfaceDb
      ? `
          s.parent_channel_id AS parent_channel_id,
          s.type AS session_type,
          COALESCE(r.is_chat, 1) AS is_chat,
          r.reply_to_channel_id AS reply_to_channel_id,
          r.reply_to_message_id AS reply_to_message_id
        `
      : `
          NULL AS parent_channel_id,
          NULL AS session_type,
          1 AS is_chat,
          NULL AS reply_to_channel_id,
          NULL AS reply_to_message_id
        `;
    const metadataJoin = hasSurfaceDb
      ? `
          LEFT JOIN surface.discord_sessions s
            ON s.channel_id = m.channel_id
          LEFT JOIN surface.discord_message_relations r
            ON r.channel_id = m.channel_id
           AND r.message_id = m.message_id
        `
      : "";
    const rows = this.db
      .query(
        `
        SELECT
          m.channel_id,
          m.guild_id,
          ${metadataSelect},
          m.message_id,
          m.user_id,
          m.user_name,
          m.text,
          m.ts,
          m.edited_ts,
          m.updated_ts,
          m.attachments_hash
        FROM discord_search_messages m
        ${metadataJoin}
        WHERE m.channel_id = ?
          AND m.deleted = 0
          AND (
            trim(m.text) <> ''
            OR EXISTS (
              SELECT 1
              FROM discord_search_message_attachments a
              WHERE a.channel_id = m.channel_id
                AND a.message_id = m.message_id
            )
          )
          AND (${hasSurfaceDb ? "r.is_chat IS NULL OR r.is_chat != 0" : "1 = 1"})
        ORDER BY m.ts ASC, m.message_id ASC
        `,
      )
      .all(input.channelId) as IndexedMessageRow[];

    let threadCount = 0;
    const activeThreadIds = new Set<string>();
    const botMentionNames = resolveConversationThreadBotMentionNames({
      cfg: input.cfg,
      mainAgentUserNames: this.mainAgentUserNames,
    });

    const tx = this.db.transaction(() => {
      for (const segment of splitMessagesBySessionDivider({
        messages: rows,
        mainAgentUserNames: this.mainAgentUserNames,
      })) {
        const first = segment[0];
        if (!first) continue;
        const mode = resolveThreadGroupingMode({ message: first, cfg: input.cfg });
        for (const group of groupInferredMessages({
          messages: segment,
          mode,
          botMentionNames,
          mainAgentUserNames: this.mainAgentUserNames,
        })) {
          if (!this.hasMainAgentMessage(group)) continue;
          const threadId = this.upsertInferredThread(group);
          if (!threadId) continue;
          activeThreadIds.add(threadId);
          threadCount += 1;
        }
      }

      const managedKinds = hasSurfaceDb
        ? "('inferred_channel_thread', 'discord_thread')"
        : "('inferred_channel_thread')";
      const existing = this.db
        .query(
          `
          SELECT thread_id
          FROM conversation_threads
          WHERE channel_id = ?
            AND kind IN ${managedKinds}
          `,
        )
        .all(input.channelId) as Array<{ thread_id: string }>;
      for (const row of existing) {
        if (activeThreadIds.has(row.thread_id)) continue;
        this.deleteThread(row.thread_id);
      }
    });

    tx();

    return {
      channels: rows.length > 0 ? 1 : 0,
      threads: threadCount,
      messages: rows.length,
    };
  }

  invalidateMaterializedMessages(input: {
    channelId: string;
    messageIds: readonly string[];
  }): ConversationThreadContentInvalidationResult {
    const messageIds = [...new Set(input.messageIds.map((id) => id.trim()).filter(Boolean))];
    if (messageIds.length === 0) return { messages: 0, threads: 0 };

    const updatedAt = Date.now();
    const contentRevision = `dirty:${crypto.randomUUID()}`;
    const tx = this.db.transaction(() => {
      let changed = 0;
      for (const messageId of messageIds) {
        const result = this.db.run(
          `
          UPDATE conversation_threads
          SET updated_at = MAX(updated_at, ?, COALESCE(last_summarized_at + 1, 0)),
              summary_input_hash = ?,
              maintenance_attempted_at = NULL,
              maintenance_retry_after = NULL
          WHERE thread_id IN (
            SELECT thread_id
            FROM conversation_thread_messages
            WHERE channel_id = ? AND message_id = ?
          )
          `,
          [updatedAt, contentRevision, input.channelId, messageId],
        );
        changed += result.changes;
      }
      return changed;
    });

    return { messages: messageIds.length, threads: tx() };
  }

  private hasMainAgentMessage(messages: readonly IndexedMessageRow[]): boolean {
    return messages.some((message) => isMainAgentMessageRow(message, this.mainAgentUserNames));
  }

  private upsertInferredThread(messages: readonly IndexedMessageRow[]): string | null {
    const first = messages[0];
    if (!first) return null;
    return this.upsertThread({
      threadId: `discord:channel:${first.channel_id}:${first.message_id}`,
      kind: "inferred_channel_thread",
      parentChannelId: first.parent_channel_id,
      messages,
    });
  }

  private upsertThread(input: {
    threadId: string;
    kind: ConversationThreadKind;
    parentChannelId: string | null;
    messages: readonly IndexedMessageRow[];
  }): string | null {
    const first = input.messages[0];
    const last = input.messages.at(-1);
    if (!first || !last) return null;

    const now = Date.now();
    const updatedAt = input.messages.reduce(
      (latest, message) => Math.max(latest, message.updated_ts),
      0,
    );
    const inputHash = computeThreadInputHash(input.messages);
    const existing = this.getThread(input.threadId);
    const hashChanged = existing?.summary_input_hash !== inputHash;

    this.db.run(
      `
      INSERT INTO conversation_threads (
        thread_id,
        channel_id,
        guild_id,
        parent_channel_id,
        kind,
        start_message_id,
        end_message_id,
        start_ts,
        end_ts,
        message_count,
        updated_at,
        last_summarized_at,
        last_embedded_at,
        summary_input_hash,
        summary_prompt_context_hash,
        embedding_input_hash,
        summary_version,
        embedding_version,
        maintenance_attempted_at,
        maintenance_retry_after
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET
        channel_id=excluded.channel_id,
        guild_id=excluded.guild_id,
        parent_channel_id=excluded.parent_channel_id,
        kind=excluded.kind,
        start_message_id=excluded.start_message_id,
        end_message_id=excluded.end_message_id,
        start_ts=excluded.start_ts,
        end_ts=excluded.end_ts,
        message_count=excluded.message_count,
        updated_at=excluded.updated_at,
        last_summarized_at=conversation_threads.last_summarized_at,
        last_embedded_at=conversation_threads.last_embedded_at,
        summary_input_hash=excluded.summary_input_hash,
        summary_prompt_context_hash=conversation_threads.summary_prompt_context_hash,
        embedding_input_hash=conversation_threads.embedding_input_hash,
        summary_version=conversation_threads.summary_version,
        embedding_version=conversation_threads.embedding_version,
        maintenance_attempted_at=CASE
          WHEN excluded.summary_input_hash = conversation_threads.summary_input_hash THEN conversation_threads.maintenance_attempted_at
          ELSE NULL
        END,
        maintenance_retry_after=CASE
          WHEN excluded.summary_input_hash = conversation_threads.summary_input_hash THEN conversation_threads.maintenance_retry_after
          ELSE NULL
        END;
      `,
      [
        input.threadId,
        first.channel_id,
        first.guild_id,
        input.parentChannelId,
        input.kind,
        first.message_id,
        last.message_id,
        first.ts,
        last.ts,
        input.messages.length,
        hashChanged
          ? Math.max(
              updatedAt,
              existing?.updated_at ?? 0,
              now,
              (existing?.last_summarized_at ?? -1) + 1,
            )
          : (existing?.updated_at ?? updatedAt),
        existing?.last_summarized_at ?? null,
        existing?.last_embedded_at ?? null,
        inputHash,
        existing?.summary_prompt_context_hash ?? null,
        existing?.embedding_input_hash ?? null,
        CONVERSATION_THREAD_SUMMARY_VERSION,
        CONVERSATION_THREAD_EMBEDDING_VERSION,
        null,
        null,
      ],
    );

    const membership = this.db
      .query<{ channel_id: string; message_id: string; ts: number }, [string]>(
        "SELECT channel_id,message_id,ts FROM conversation_thread_messages WHERE thread_id=? ORDER BY ordinal",
      )
      .all(input.threadId);
    if (
      membership.length === input.messages.length &&
      membership.every((row, index) => {
        const message = input.messages[index]!;
        return (
          row.channel_id === message.channel_id &&
          row.message_id === message.message_id &&
          row.ts === message.ts
        );
      })
    )
      return input.threadId;

    this.db.run("DELETE FROM conversation_thread_messages WHERE thread_id = ?", [input.threadId]);
    for (let i = 0; i < input.messages.length; i++) {
      const message = input.messages[i]!;
      this.db.run(
        `
        INSERT INTO conversation_thread_messages (thread_id, channel_id, message_id, ordinal, ts)
        VALUES (?, ?, ?, ?, ?)
        `,
        [input.threadId, message.channel_id, message.message_id, i, message.ts],
      );
    }

    return input.threadId;
  }

  deleteThread(threadId: string): void {
    this.db.run("DELETE FROM conversation_thread_embeddings WHERE thread_id = ?", [threadId]);
    this.db.run("DELETE FROM conversation_thread_facets WHERE thread_id = ?", [threadId]);
    this.db.run("DELETE FROM conversation_thread_summaries WHERE thread_id = ?", [threadId]);
    this.db.run("DELETE FROM conversation_thread_messages WHERE thread_id = ?", [threadId]);
    this.db.run("DELETE FROM conversation_threads WHERE thread_id = ?", [threadId]);
  }

  getThread(threadId: string): ConversationThreadRow | null {
    if (threadId.startsWith("native:") && !this.hasNativeSource) return null;
    return this.db
      .query<ConversationThreadRow, [string]>(
        "SELECT * FROM conversation_threads WHERE thread_id = ?",
      )
      .get(threadId);
  }

  /** A DM is indexed per context window, so its bare native id resolves to the newest window. */
  findThread(threadId: string): ConversationThreadRow | null {
    const exact = this.getThread(threadId);
    if (exact || !this.hasNativeSource || !threadId.startsWith("native:")) return exact;
    return this.db
      .query<ConversationThreadRow, [string]>(
        "SELECT * FROM conversation_threads WHERE kind='native_thread' AND channel_id = ? ORDER BY start_ts DESC LIMIT 1",
      )
      .get(threadId.slice("native:".length));
  }

  /** First entry only. Use `listSummaryEntries` for every subject. */
  getSummary(threadId: string): ResultType<ConversationThreadSummary | null, PersistedDataError> {
    const row = this.db
      .query<ConversationThreadSummaryRow, [string]>(
        "SELECT * FROM conversation_thread_summaries WHERE thread_id = ? ORDER BY entry_ordinal ASC LIMIT 1",
      )
      .get(threadId);
    if (!row) return Result.ok(null);
    const decoded = decodeConversationThreadSummaryRow(row);
    const finish = decoded.match<
      () => ResultType<ConversationThreadSummary | null, PersistedDataError>
    >({
      ok: (value) => () => Result.ok(summaryFromDecodedRow(value.value)),
      err: (error) => () => {
        this.reportPersistenceError(error);
        return Result.err(error);
      },
    });
    return finish();
  }

  listSummaryEntries(
    threadId: string,
  ): ResultType<ConversationThreadSummaryEntry[], PersistedDataError> {
    const rows = this.db
      .query<SummaryEntryRow, [string]>(
        `
        SELECT s.thread_id, ${SUMMARY_ENTRY_COLUMNS}
        FROM conversation_thread_summaries s
        ${SUMMARY_ENTRY_ANCHOR_JOIN}
        WHERE s.thread_id = ?
        ORDER BY s.entry_ordinal ASC
        `,
      )
      .all(threadId);
    const entries: ConversationThreadSummaryEntry[] = [];
    for (const row of rows) {
      const decoded = decodeConversationThreadSummaryRow(row);
      const decodeError = resultErrorOrNull(decoded);
      if (decodeError) {
        this.reportPersistenceError(decodeError);
        return Result.err(decodeError);
      }
      entries.push({
        ...summaryFromDecodedRow(selectResultValue(decoded).value),
        entryOrdinal: row.entry_ordinal,
        ...(row.anchor_ordinal !== null ? { anchorOrdinal: row.anchor_ordinal } : {}),
      });
    }
    return Result.ok(entries);
  }

  getMessagePosition(
    channelId: string,
    messageId: string,
  ): { threadId: string; ordinal: number; authorId: string } | null {
    return this.db
      .query<{ threadId: string; ordinal: number; authorId: string }, [string, string]>(`
      SELECT tm.thread_id AS threadId, tm.ordinal, m.user_id AS authorId
      FROM conversation_thread_messages tm
      JOIN discord_search_messages m ON m.channel_id = tm.channel_id AND m.message_id = tm.message_id
      WHERE tm.channel_id = ? AND tm.message_id = ? AND m.deleted = 0 AND tm.thread_id NOT LIKE 'native:%'
      ORDER BY tm.thread_id LIMIT 1
    `)
      .get(channelId, messageId);
  }

  listMessagePositionsBefore(
    threadId: string,
    beforeOrdinal: number,
  ): Array<{ messageId: string; ordinal: number; authorId: string }> {
    const source = this.threadMessageJoin(threadId);
    return this.db
      .query<{ messageId: string; ordinal: number; authorId: string }, (string | number)[]>(`
      SELECT tm.message_id AS messageId, tm.ordinal, m.user_id AS authorId
      FROM conversation_thread_messages tm
      ${source.sql}
      WHERE tm.thread_id = ? AND tm.ordinal < ?
      ORDER BY tm.ordinal DESC LIMIT 200
    `)
      .all(...source.values, threadId, beforeOrdinal);
  }

  /** Joins the messages `m` of one thread. A view of all messages would be built in full first. */
  private threadMessageJoin(threadId: string): { sql: string; values: string[] } {
    if (!threadId.startsWith("native:")) {
      return {
        sql: `JOIN discord_search_messages m
          ON m.channel_id = tm.channel_id AND m.message_id = tm.message_id AND m.deleted = 0`,
        values: [],
      };
    }
    const thread = this.db
      .query<{ channel_id: string }, [string]>(
        "SELECT channel_id FROM conversation_threads WHERE thread_id = ?",
      )
      .get(threadId);
    return {
      sql: `JOIN native_conversation_messages m
        ON m.channel_id = ? AND tm.channel_id = m.channel_id AND tm.message_id = m.message_id`,
      values: [thread?.channel_id ?? ""],
    };
  }

  listMessages(threadId: string, offset = 0, limit = 50): ConversationThreadMessage[] {
    const safeOffset = Math.max(0, Math.floor(offset));
    const safeLimit = Math.min(200, Math.max(1, Math.floor(limit)));
    const source = this.threadMessageJoin(threadId);
    const rows = this.db
      .query(
        `
        SELECT
          tm.channel_id,
          tm.message_id,
          tm.ordinal,
          m.user_id,
          m.user_name,
          m.text,
          m.ts
        FROM conversation_thread_messages tm
        ${source.sql}
        WHERE tm.thread_id = ?
        ORDER BY tm.ordinal ASC
        LIMIT ? OFFSET ?
        `,
      )
      .all(...source.values, threadId, safeLimit, safeOffset) as Array<{
      channel_id: string;
      message_id: string;
      ordinal: number;
      user_id: string;
      user_name: string | null;
      text: string;
      ts: number;
    }>;

    const nativeAttachments =
      threadId.startsWith("native:") && rows[0]
        ? selectResultValue(
            readNativeConversationAttachments(
              this.db,
              rows[0].channel_id,
              rows.map((row) => row.message_id),
            ),
          )
        : new Map<string, DiscordIndexedAttachmentMeta[]>();
    const discordAttachments = threadId.startsWith("native:")
      ? new Map<string, DiscordIndexedAttachmentMeta[]>()
      : this.listMessageAttachments(rows);
    return rows.map((row) => ({
      surface: threadId.startsWith("native:") ? "native" : "discord",
      channelId: row.channel_id,
      messageId: row.message_id,
      ordinal: row.ordinal,
      userId: row.user_id,
      userName: row.user_name ?? undefined,
      text: row.text,
      ts: row.ts,
      attachments:
        (threadId.startsWith("native:") ? nativeAttachments : discordAttachments).get(
          row.message_id,
        ) ?? [],
    }));
  }

  private listMessageAttachments(
    messages: readonly { channel_id: string; message_id: string }[],
  ): Map<string, DiscordIndexedAttachmentMeta[]> {
    const attachments = new Map<string, DiscordIndexedAttachmentMeta[]>();
    if (messages.length === 0) return attachments;
    const rows = this.db
      .query<
        {
          message_id: string;
          attachment_id: string | null;
          filename: string | null;
          mime_type: string | null;
          size: number | null;
        },
        string[]
      >(`
      SELECT message_id,attachment_id,filename,mime_type,size FROM discord_search_message_attachments
      WHERE channel_id=? AND message_id IN (${messages.map(() => "?").join(",")}) ORDER BY message_id,ordinal
    `)
      .all(messages[0]!.channel_id, ...messages.map((message) => message.message_id));
    for (const row of rows) {
      const values = attachments.get(row.message_id) ?? [];
      values.push({
        ...(row.attachment_id ? { id: row.attachment_id } : {}),
        ...(row.filename ? { filename: row.filename } : {}),
        ...(row.mime_type ? { mimeType: row.mime_type } : {}),
        ...(row.size !== null ? { size: row.size } : {}),
      });
      attachments.set(row.message_id, values);
    }
    return attachments;
  }

  countThreadMessages(threadId: string): number {
    const source = this.threadMessageJoin(threadId);
    const row = this.db
      .query<{ c: number }, string[]>(
        `
        SELECT COUNT(1) AS c
        FROM conversation_thread_messages tm
        ${source.sql}
        WHERE tm.thread_id = ?
        `,
      )
      .get(...source.values, threadId);
    return typeof row?.c === "number" ? row.c : 0;
  }

  readThread(
    threadId: string,
    offset?: number,
    limit?: number,
  ): ResultType<ConversationThreadReadResult | null, PersistedDataError> {
    const thread = this.findThread(threadId);
    if (!thread) return Result.ok(null);
    return this.listSummaryEntries(thread.thread_id).map((entries) => ({
      thread,
      summary: entries[0] ?? null,
      entries,
      messages: this.listMessages(thread.thread_id, offset, limit),
      totalMessages: this.countThreadMessages(thread.thread_id),
    }));
  }

  listThreadsForSummarizationClear(input?: {
    threadId?: string;
    beforeTs?: number;
    afterTs?: number;
  }): ConversationThreadRow[] {
    const filter = buildThreadScopeClause(input);
    return this.db
      .query(
        `
        SELECT t.*
        FROM conversation_threads t
        WHERE ${filter.sql}
        ORDER BY t.updated_at ASC, t.thread_id ASC
        `,
      )
      .all(...filter.values) as ConversationThreadRow[];
  }

  clearSummarizationState(input?: {
    threadId?: string;
    beforeTs?: number;
    afterTs?: number;
  }): string[] {
    const threads = this.listThreadsForSummarizationClear(input);
    if (threads.length === 0) return [];

    const filter = buildThreadScopeClause(input);
    const tx = this.db.transaction(() => {
      this.db.run(
        `
        DELETE FROM conversation_thread_embeddings
        WHERE thread_id IN (
          SELECT t.thread_id FROM conversation_threads t WHERE ${filter.sql}
        )
        `,
        filter.values,
      );
      this.db.run(
        `
        DELETE FROM conversation_thread_facets
        WHERE thread_id IN (
          SELECT t.thread_id FROM conversation_threads t WHERE ${filter.sql}
        )
        `,
        filter.values,
      );
      this.db.run(
        `
        DELETE FROM conversation_thread_summaries
        WHERE thread_id IN (
          SELECT t.thread_id FROM conversation_threads t WHERE ${filter.sql}
        )
        `,
        filter.values,
      );
      this.db.run(
        `
        UPDATE conversation_threads AS t
        SET last_summarized_at = NULL,
            last_embedded_at = NULL,
            summary_prompt_context_hash = NULL,
            embedding_input_hash = NULL,
            summary_version = ?,
            embedding_version = ?,
            maintenance_attempted_at = NULL,
            maintenance_retry_after = NULL
        WHERE ${filter.sql}
        `,
        [
          CONVERSATION_THREAD_SUMMARY_VERSION,
          CONVERSATION_THREAD_EMBEDDING_VERSION,
          ...filter.values,
        ],
      );
    });

    tx();
    return threads.map((thread) => thread.thread_id);
  }

  listEligibleForSummarization(input?: {
    now?: number;
    quietMs?: number;
    threadId?: string;
    beforeTs?: number;
    afterTs?: number;
    includeEmbeddingStale?: boolean;
    embeddingModelId?: string;
    force?: boolean;
  }): ConversationThreadSummarizationEligibility[] {
    this.refreshNativeThreads();
    const now = input?.now ?? Date.now();
    const quietMs = input?.quietMs ?? SUMMARY_QUIET_MS;
    const embeddingModelId =
      input?.force !== true && input?.includeEmbeddingStale === true
        ? input.embeddingModelId
        : undefined;
    const embeddingModelSelect = embeddingModelId
      ? `, EXISTS (
          SELECT 1
          FROM conversation_thread_embeddings selected_embedding
          WHERE selected_embedding.thread_id = t.thread_id
            AND selected_embedding.model_id = ?
        ) AS has_embedding_model`
      : ", 0 AS has_embedding_model";
    const values: Array<string | number> = [];
    if (embeddingModelId) values.push(embeddingModelId);
    values.push(now - quietMs);
    const clauses = [
      "(CASE WHEN t.last_summarized_at IS NULL THEN t.end_ts ELSE t.updated_at END) <= ?",
      "t.message_count > 1",
      "(t.kind!='native_thread' OR EXISTS(SELECT 1 FROM native_conversation_threads n WHERE n.id=t.channel_id AND n.active=0))",
    ];
    if (input?.force !== true) {
      clauses.push("(t.maintenance_retry_after IS NULL OR t.maintenance_retry_after <= ?)");
      values.push(now);
      const embeddingModelClause = embeddingModelId
        ? `OR NOT EXISTS (
            SELECT 1
            FROM conversation_thread_embeddings e
            WHERE e.thread_id = t.thread_id AND e.model_id = ?
          )`
        : "";
      clauses.push(
        input?.includeEmbeddingStale === true
          ? `(
              t.last_summarized_at IS NULL
              OR t.last_summarized_at < t.updated_at
              OR t.summary_version != ${CONVERSATION_THREAD_SUMMARY_VERSION}
              OR (
                t.last_summarized_at IS NOT NULL
                AND (
                  t.last_embedded_at IS NULL
                  OR t.last_embedded_at < t.last_summarized_at
                  OR t.embedding_version != ${CONVERSATION_THREAD_EMBEDDING_VERSION}
                  ${embeddingModelClause}
                )
              )
            )`
          : `(
              t.last_summarized_at IS NULL
              OR t.last_summarized_at < t.updated_at
              OR t.summary_version != ${CONVERSATION_THREAD_SUMMARY_VERSION}
            )`,
      );
      if (embeddingModelId) values.push(embeddingModelId);
    }

    if (input?.threadId) {
      clauses.push("t.thread_id = ?");
      values.push(input.threadId);
    }
    if (input?.beforeTs !== undefined) {
      clauses.push("t.end_ts <= ?");
      values.push(input.beforeTs);
    }
    if (input?.afterTs !== undefined) {
      clauses.push("t.end_ts >= ?");
      values.push(input.afterTs);
    }

    const candidates = this.db
      .query(
        `
        SELECT t.* ${embeddingModelSelect}
        FROM conversation_threads t
        WHERE ${clauses.join(" AND ")}
        ORDER BY
          CASE WHEN t.maintenance_retry_after IS NULL THEN 0 ELSE 1 END ASC,
          t.maintenance_retry_after ASC,
          COALESCE(t.maintenance_attempted_at, 0) ASC,
          t.updated_at ASC,
          t.thread_id ASC
        `,
      )
      .all(...values) as Array<ConversationThreadRow & { has_embedding_model: number }>;

    return candidates.flatMap((candidate): ConversationThreadSummarizationEligibility[] => {
      const { has_embedding_model: hasEmbeddingModel, ...thread } = candidate;
      const reasons: ConversationThreadSummarizationEligibilityReason[] = [];
      if (input?.force === true) {
        reasons.push("forced");
      } else {
        if (thread.last_summarized_at === null) reasons.push("never-summarized");
        if (thread.last_summarized_at !== null && thread.last_summarized_at < thread.updated_at) {
          reasons.push("content-changed");
        }
        if (thread.summary_version !== CONVERSATION_THREAD_SUMMARY_VERSION) {
          reasons.push("summary-version");
        }
      }

      const summaryIsStale = reasons.length > 0;
      const embeddingReasons: ConversationThreadSummarizationEligibilityReason[] = [];
      if (
        input?.force !== true &&
        input?.includeEmbeddingStale === true &&
        thread.last_summarized_at !== null
      ) {
        if (thread.last_embedded_at === null) embeddingReasons.push("embedding-missing");
        if (
          thread.last_embedded_at !== null &&
          thread.last_embedded_at < thread.last_summarized_at
        ) {
          embeddingReasons.push("embedding-outdated");
        }
        if (thread.embedding_version !== CONVERSATION_THREAD_EMBEDDING_VERSION) {
          embeddingReasons.push("embedding-version");
        }
        if (input.embeddingModelId && hasEmbeddingModel !== 1) {
          embeddingReasons.push("embedding-model");
        }
      }

      reasons.push(...embeddingReasons);
      if (reasons.length === 0) return [];
      return [
        {
          thread,
          reasons,
          summaryIsStale,
          embeddingIsStale: embeddingReasons.length > 0,
        },
      ];
    });
  }

  markMaintenanceAttempt(input: {
    threadId: string;
    summaryInputHash: string | null;
    attemptedAt?: number;
  }): boolean {
    const result = this.db.run(
      `
      UPDATE conversation_threads
      SET maintenance_attempted_at = ?, maintenance_retry_after = NULL
      WHERE thread_id = ? AND summary_input_hash IS ?
      `,
      [input.attemptedAt ?? Date.now(), input.threadId, input.summaryInputHash],
    );
    return result.changes === 1;
  }

  markMaintenanceFailure(input: {
    threadId: string;
    summaryInputHash: string | null;
    attemptedAt: number;
    retryAfter: number;
  }): boolean {
    const result = this.db.run(
      `
      UPDATE conversation_threads
      SET maintenance_retry_after = ?
      WHERE thread_id = ?
        AND summary_input_hash IS ?
        AND maintenance_attempted_at = ?
      `,
      [input.retryAfter, input.threadId, input.summaryInputHash, input.attemptedAt],
    );
    return result.changes === 1;
  }

  clearMaintenanceFailure(input: {
    threadId: string;
    summaryInputHash: string | null;
    attemptedAt: number;
  }): void {
    this.db.run(
      `
      UPDATE conversation_threads
      SET maintenance_retry_after = NULL
      WHERE thread_id = ?
        AND summary_input_hash IS ?
        AND maintenance_attempted_at = ?
      `,
      [input.threadId, input.summaryInputHash, input.attemptedAt],
    );
  }

  /** Replaces every entry of the thread. */
  upsertSummary(
    threadId: string,
    summaryInputHash: string,
    summary: ConversationThreadSummaryInput | readonly ConversationThreadSummaryInput[],
    promptContextHash: string | null = null,
    options?: { ifCurrent?: boolean },
  ): ResultType<
    ConversationThreadSummaryWriteResult | null,
    ConversationThreadSqliteDriverFailure
  > {
    this.refreshNativeThreads();
    const inputs = Array.isArray(summary) ? summary : [summary];
    const entries = inputs.map((input, entryOrdinal) => {
      const normalized = normalizeSummary(input);
      return {
        normalized,
        anchorMessageId: input.anchorMessageId ?? null,
        facets: buildEntryFacets(normalized, entryOrdinal),
      };
    });
    const facets = entries.flatMap((entry) => entry.facets);

    const transaction = runBunSqliteTransaction(
      this.db,
      () => {
        if (options?.ifCurrent) {
          const current = this.db
            .query<{ summary_input_hash: string | null }, [string]>(
              "SELECT summary_input_hash FROM conversation_threads WHERE thread_id = ?",
            )
            .get(threadId);
          if (current?.summary_input_hash !== summaryInputHash) return Result.ok(false);
        }

        // Entries are identified by their write time, so it must advance on every replacement.
        const replaced = this.db
          .query<{ updated_at: number | null }, [string]>(
            "SELECT MAX(updated_at) AS updated_at FROM conversation_thread_summaries WHERE thread_id = ?",
          )
          .get(threadId);
        const now = Math.max(Date.now(), (replaced?.updated_at ?? 0) + 1);
        this.db.run("DELETE FROM conversation_thread_summaries WHERE thread_id = ?", [threadId]);
        this.db.run("DELETE FROM conversation_thread_facets WHERE thread_id = ?", [threadId]);
        this.db.run("DELETE FROM conversation_thread_embeddings WHERE thread_id = ?", [threadId]);
        for (const [entryOrdinal, entry] of entries.entries()) {
          this.db.run(
            `
          INSERT INTO conversation_thread_summaries (
            thread_id, entry_ordinal, anchor_message_id, title, brief, topics_json, retrieval_hints_json, aboutness_json, importance, importance_reasons_json, created_at, updated_at, summary_format_version
          ) VALUES (
            ?, ?,
            (SELECT message_id FROM conversation_thread_messages WHERE thread_id = ? AND message_id = ?),
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          )
          `,
            [
              threadId,
              entryOrdinal,
              threadId,
              entry.anchorMessageId,
              entry.normalized.title,
              entry.normalized.brief,
              JSON.stringify(entry.normalized.topics),
              JSON.stringify(entry.normalized.retrievalHints),
              JSON.stringify(entry.normalized.aboutness),
              entry.normalized.importance,
              JSON.stringify(entry.normalized.importanceReasons),
              now,
              now,
              CONVERSATION_THREAD_SUMMARY_FORMAT_VERSION,
            ],
          );
        }
        for (const facet of facets) {
          this.db.run(
            `
          INSERT INTO conversation_thread_facets (thread_id, entry_ordinal, facet, text, updated_at)
          VALUES (?, ?, ?, ?, ?)
          `,
            [threadId, facet.entryOrdinal, facet.facet, facet.text, now],
          );
        }

        this.db.run(
          `
        UPDATE conversation_threads
        SET last_summarized_at = ?,
            last_embedded_at = NULL,
            summary_input_hash = ?,
            summary_prompt_context_hash = ?,
            embedding_input_hash = NULL,
            summary_version = ?,
            embedding_version = ?
        WHERE thread_id = ?
        `,
          [
            now,
            summaryInputHash,
            promptContextHash,
            CONVERSATION_THREAD_SUMMARY_VERSION,
            CONVERSATION_THREAD_EMBEDDING_VERSION,
            threadId,
          ],
        );
        return Result.ok(true);
      },
      classifyConversationThreadSqliteDriverFailure,
    );
    return transaction.map((written) => {
      if (!written) return null;
      return { facets, embeddingInputHash: computeFacetHash(facets) };
    });
  }

  listFacets(threadId: string): ConversationThreadEntryFacet[] {
    const rows = this.db
      .query(
        `
        SELECT entry_ordinal, facet, text
        FROM conversation_thread_facets
        WHERE thread_id = ?
        ORDER BY entry_ordinal ASC, ${facetWeightSql("conversation_thread_facets")} DESC, facet ASC
        `,
      )
      .all(threadId) as FacetRow[];
    return rows.map((row) => ({
      entryOrdinal: row.entry_ordinal,
      facet: row.facet,
      text: row.text,
    }));
  }

  countAutoInjectRankingTokens(input: {
    tokens: readonly string[];
    allowlist?: ConversationThreadSearchAllowlist;
  }): AutoInjectRankingCorpus {
    this.refreshNativeThreads();
    const filter = buildSearchFilterClause(undefined, input.allowlist);
    const rows = this.db
      .query(
        `
        SELECT f.text
        FROM conversation_thread_facets f JOIN conversation_threads t ON t.thread_id=f.thread_id
        WHERE f.facet = 'combined' AND ${filter.sql}
        `,
      )
      .all(...filter.values) as Array<{ text: string }>;
    return countAutoInjectRankingTokens(
      rows.map((row) => row.text),
      input.tokens,
    );
  }

  computeEmbeddingInputHash(threadId: string): string | null {
    const facets = this.listFacets(threadId);
    return facets.length > 0 ? computeFacetHash(facets) : null;
  }

  upsertEmbeddings(input: {
    threadId: string;
    embeddingInputHash: string;
    modelId: string;
    dimensions: number;
    embeddings: ReadonlyArray<{
      entryOrdinal: number;
      facet: ConversationThreadEmbeddingFacet;
      embedding: Float32Array;
    }>;
  }): void {
    this.refreshNativeThreads();
    if (
      input.threadId.startsWith("native:") &&
      this.computeEmbeddingInputHash(input.threadId) !== input.embeddingInputHash
    )
      return;
    const now = Date.now();
    const tx = this.db.transaction(() => {
      this.db.run("DELETE FROM conversation_thread_embeddings WHERE thread_id = ?", [
        input.threadId,
      ]);
      for (const item of input.embeddings) {
        this.db.run(
          `
          INSERT INTO conversation_thread_embeddings (
            thread_id, entry_ordinal, facet, model_id, dimensions, embedding, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `,
          [
            input.threadId,
            item.entryOrdinal,
            item.facet,
            input.modelId,
            input.dimensions,
            item.embedding,
            now,
          ],
        );
      }

      this.db.run(
        `
        UPDATE conversation_threads
        SET last_embedded_at = ?,
            embedding_input_hash = ?,
            embedding_version = ?
        WHERE thread_id = ?
        `,
        [now, input.embeddingInputHash, CONVERSATION_THREAD_EMBEDDING_VERSION, input.threadId],
      );
    });

    tx();
  }

  search(input: {
    query: string;
    limit?: number;
    filters?: ConversationThreadSearchFilters;
    allowlist?: ConversationThreadSearchAllowlist;
  }): ResultType<ConversationThreadSearchHit[], PersistedDataError> {
    this.refreshNativeThreads();
    const query = parseTextSearchQuery(input.query);
    if (!query) return Result.ok([]);

    const limit = Math.min(SEARCH_LIMIT_MAX, Math.max(1, Math.floor(input.limit ?? 5)));
    const filter = buildSearchFilterClause(input.filters, input.allowlist);
    const facetMatch = buildFacetMatchClause(query);
    const rows = this.db
      .query(
        `
        SELECT
          t.*,
          t.updated_at AS thread_updated_at,
          ${SUMMARY_ENTRY_COLUMNS},
          max(fm.facet_score) AS lexical_score
        FROM (
          SELECT
            f.thread_id,
            f.entry_ordinal,
            ${facetWeightSql("f")} AS facet_score
          ${facetMatch.sql}
        ) fm
        JOIN conversation_threads t ON t.thread_id = fm.thread_id
        JOIN conversation_thread_summaries s
          ON s.thread_id = fm.thread_id
         AND s.entry_ordinal = fm.entry_ordinal
        ${SUMMARY_ENTRY_ANCHOR_JOIN}
        WHERE ${filter.sql}
        GROUP BY t.thread_id, s.entry_ordinal
        ORDER BY lexical_score DESC, t.end_ts DESC
        LIMIT ?
        `,
      )
      .all(...facetMatch.values, ...filter.values, limit) as ThreadSearchRow[];

    const hits: ConversationThreadSearchHit[] = [];
    for (const row of rows) {
      const decoded = decodeConversationThreadSummaryRow(row);
      const decodeError = resultErrorOrNull(decoded);
      if (decodeError) {
        this.reportPersistenceError(decodeError);
        return Result.err(decodeError);
      }
      const summary = selectResultValue(decoded).value;
      const summarized =
        row.last_summarized_at !== null &&
        row.last_summarized_at >= row.thread_updated_at &&
        row.summary_version === CONVERSATION_THREAD_SUMMARY_VERSION;
      const lexicalScore = row.lexical_score ?? 0;
      hits.push({
        threadId: row.thread_id,
        entryOrdinal: row.entry_ordinal,
        ...(row.anchor_ordinal !== null ? { anchorOrdinal: row.anchor_ordinal } : {}),
        ...(row.anchor_message_id !== null ? { anchorMessageId: row.anchor_message_id } : {}),
        summaryUpdatedAt: row.summary_updated_at,
        channelId: row.channel_id,
        guildId: row.guild_id ?? undefined,
        parentChannelId: row.parent_channel_id ?? undefined,
        kind: row.kind,
        sourceRevision: row.summary_input_hash ?? undefined,
        title: summary.title,
        brief: summary.brief,
        topics: summary.topics,
        retrievalHints: summary.retrievalHints,
        aboutness: summary.aboutness,
        importance: summary.importance,
        importanceReasons: summary.importanceReasons,
        startTs: row.start_ts,
        endTs: row.end_ts,
        messageCount: row.message_count,
        score: lexicalScore,
        lexicalScore,
        semanticScore: 0,
        startMessageId: row.start_message_id,
        endMessageId: row.end_message_id,
        summarized,
        stale: !summarized,
      });
    }
    return Result.ok(hits);
  }

  /**
   * Unlike `search`, which ANDs a planner query, this is meant for unplanned message text where
   * most words will not appear in any summary.
   */
  searchAnyTerm(input: {
    text: string;
    limit?: number;
    filters?: ConversationThreadSearchFilters;
    allowlist?: ConversationThreadSearchAllowlist;
    excludeThreadIds?: readonly string[];
  }): ResultType<ConversationThreadSearchHit[], PersistedDataError> {
    this.refreshNativeThreads();
    const ftsQuery = buildAnyTermFtsQuery(input.text);
    if (!ftsQuery) return Result.ok([]);

    const limit = Math.min(SEARCH_LIMIT_MAX, Math.max(1, Math.floor(input.limit ?? 5)));
    const filter = buildSearchFilterClause(input.filters, input.allowlist);
    const excluded = [...new Set(input.excludeThreadIds ?? [])];
    const excludeSql =
      excluded.length > 0 ? `AND t.thread_id NOT IN (${excluded.map(() => "?").join(", ")})` : "";
    // FTS5 rejects bm25 ranking inside joins and aggregates, so rank the matches once in a
    // materialized CTE before joining.
    const rows = this.db
      .query(
        `
        WITH hits AS MATERIALIZED (
          SELECT rowid, rank
          FROM conversation_thread_facets_fts
          WHERE conversation_thread_facets_fts MATCH ?
        )
        SELECT
          t.*,
          t.updated_at AS thread_updated_at,
          ${SUMMARY_ENTRY_COLUMNS},
          -min(hits.rank) AS lexical_score
        FROM hits
        JOIN conversation_thread_facets f ON f.rowid = hits.rowid
        JOIN conversation_threads t ON t.thread_id = f.thread_id
        JOIN conversation_thread_summaries s
          ON s.thread_id = f.thread_id
         AND s.entry_ordinal = f.entry_ordinal
        ${SUMMARY_ENTRY_ANCHOR_JOIN}
        WHERE ${filter.sql}
          ${excludeSql}
        GROUP BY t.thread_id, s.entry_ordinal
        ORDER BY lexical_score DESC, t.end_ts DESC
        LIMIT ?
        `,
      )
      .all(ftsQuery, ...filter.values, ...excluded, limit) as ThreadSearchRow[];

    const hits: ConversationThreadSearchHit[] = [];
    for (const row of rows) {
      const decoded = decodeConversationThreadSummaryRow(row);
      const decodeError = resultErrorOrNull(decoded);
      if (decodeError) {
        this.reportPersistenceError(decodeError);
        return Result.err(decodeError);
      }
      const summary = selectResultValue(decoded).value;
      const summarized =
        row.last_summarized_at !== null &&
        row.last_summarized_at >= row.thread_updated_at &&
        row.summary_version === CONVERSATION_THREAD_SUMMARY_VERSION;
      const lexicalScore = row.lexical_score ?? 0;
      hits.push({
        threadId: row.thread_id,
        entryOrdinal: row.entry_ordinal,
        ...(row.anchor_ordinal !== null ? { anchorOrdinal: row.anchor_ordinal } : {}),
        ...(row.anchor_message_id !== null ? { anchorMessageId: row.anchor_message_id } : {}),
        summaryUpdatedAt: row.summary_updated_at,
        channelId: row.channel_id,
        guildId: row.guild_id ?? undefined,
        parentChannelId: row.parent_channel_id ?? undefined,
        kind: row.kind,
        sourceRevision: row.summary_input_hash ?? undefined,
        title: summary.title,
        brief: summary.brief,
        topics: summary.topics,
        retrievalHints: summary.retrievalHints,
        aboutness: summary.aboutness,
        importance: summary.importance,
        importanceReasons: summary.importanceReasons,
        startTs: row.start_ts,
        endTs: row.end_ts,
        messageCount: row.message_count,
        score: lexicalScore,
        lexicalScore,
        semanticScore: 0,
        startMessageId: row.start_message_id,
        endMessageId: row.end_message_id,
        summarized,
        stale: !summarized,
      });
    }
    return Result.ok(hits);
  }

  prepareSearch(input: {
    filters?: ConversationThreadSearchFilters;
    allowlist?: ConversationThreadSearchAllowlist;
  }): string[] {
    this.refreshNativeThreads();
    const filter = buildSearchFilterClause(input.filters, input.allowlist);
    return this.db
      .query<{ thread_id: string }, (string | number)[]>(
        `SELECT t.thread_id FROM conversation_threads t WHERE ${filter.sql}`,
      )
      .all(...filter.values)
      .map((row) => row.thread_id);
  }

  filterCurrentSearchHits(input: {
    hits: readonly ConversationThreadSearchHit[];
    filters?: ConversationThreadSearchFilters;
    allowlist?: ConversationThreadSearchAllowlist;
  }): ConversationThreadSearchHit[] {
    if (input.hits.length === 0) return [];
    this.refreshNativeThreads();
    const filter = buildSearchFilterClause(
      input.filters,
      input.allowlist,
      input.hits.map((hit) => hit.threadId),
    );
    const eligible = new Set(
      this.db
        .query<{ thread_id: string }, (string | number)[]>(
          `SELECT t.thread_id FROM conversation_threads t WHERE t.thread_id IN (SELECT value FROM json_each(?)) AND ${filter.sql}`,
        )
        .all(JSON.stringify(input.hits.map((hit) => hit.threadId)), ...filter.values)
        .map((row) => row.thread_id),
    );
    const entryKey = (threadId: string, entryOrdinal: number, updatedAt: number) =>
      `${threadId}\u001f${entryOrdinal}\u001f${updatedAt}`;
    const currentEntries = new Set(
      this.db
        .query<{ thread_id: string; entry_ordinal: number; updated_at: number }, [string]>(
          "SELECT thread_id,entry_ordinal,updated_at FROM conversation_thread_summaries WHERE thread_id IN (SELECT value FROM json_each(?))",
        )
        .all(JSON.stringify([...eligible]))
        .map((row) => entryKey(row.thread_id, row.entry_ordinal, row.updated_at)),
    );
    return input.hits.filter(
      (hit) =>
        currentEntries.has(entryKey(hit.threadId, hit.entryOrdinal, hit.summaryUpdatedAt)) &&
        (hit.kind !== "native_thread" ||
          this.getThread(hit.threadId)?.summary_input_hash === hit.sourceRevision),
    );
  }

  searchSemantic(input: {
    embedding: Float32Array;
    modelId: string;
    dimensions: number;
    limit?: number;
    eligibleThreadIds?: readonly string[];
    filters?: ConversationThreadSearchFilters;
    allowlist?: ConversationThreadSearchAllowlist;
  }): ResultType<ConversationThreadSearchHit[], PersistedDataError> {
    if (!input.eligibleThreadIds) this.refreshNativeThreads();
    if (!this.vectorLoaded) return Result.ok([]);

    const limit = Math.min(SEARCH_LIMIT_MAX, Math.max(1, Math.floor(input.limit ?? 5)));
    const filter = input.eligibleThreadIds
      ? {
          sql: "t.thread_id IN (SELECT value FROM json_each(?))",
          values: [JSON.stringify(input.eligibleThreadIds)],
        }
      : buildSearchFilterClause(input.filters, input.allowlist);
    const rows = this.db
      .query(
        `
        WITH scores AS (
        SELECT t.thread_id, e.entry_ordinal, t.end_ts,
          sum(
            max(
              0.0,
              ((1.0 - vec_distance_cosine(e.embedding, ?)) - ${SEMANTIC_SIMILARITY_FLOOR})
                / ${1 - SEMANTIC_SIMILARITY_FLOOR}
            ) * ${facetWeightSql("f")}
          ) / nullif(sum(${facetWeightSql("f")}), 0) AS semantic_score
        FROM conversation_thread_embeddings e
        JOIN conversation_thread_facets f
          ON f.thread_id = e.thread_id
         AND f.entry_ordinal = e.entry_ordinal
         AND f.facet = e.facet
        JOIN conversation_threads t ON t.thread_id = e.thread_id
        WHERE e.model_id = ?
          AND e.dimensions = ?
          AND ${filter.sql}
        GROUP BY t.thread_id, e.entry_ordinal
        ORDER BY semantic_score DESC, t.end_ts DESC
        LIMIT ?
        )
        SELECT
          t.*,
          t.updated_at AS thread_updated_at,
          ${SUMMARY_ENTRY_COLUMNS},
          scores.semantic_score
        FROM scores
        JOIN conversation_threads t ON t.thread_id = scores.thread_id
        JOIN conversation_thread_summaries s
          ON s.thread_id = scores.thread_id
         AND s.entry_ordinal = scores.entry_ordinal
        ${SUMMARY_ENTRY_ANCHOR_JOIN}
        ORDER BY scores.semantic_score DESC, t.end_ts DESC
        `,
      )
      .all(
        input.embedding,
        input.modelId,
        input.dimensions,
        ...filter.values,
        limit,
      ) as ThreadSemanticSearchRow[];

    const hits: ConversationThreadSearchHit[] = [];
    for (const row of rows) {
      const decoded = decodeConversationThreadSummaryRow(row);
      const decodeError = resultErrorOrNull(decoded);
      if (decodeError) {
        this.reportPersistenceError(decodeError);
        return Result.err(decodeError);
      }
      const summary = selectResultValue(decoded).value;
      const summarized =
        row.last_summarized_at !== null &&
        row.last_summarized_at >= row.thread_updated_at &&
        row.summary_version === CONVERSATION_THREAD_SUMMARY_VERSION;
      const semanticScore = row.semantic_score ?? 0;
      hits.push({
        threadId: row.thread_id,
        entryOrdinal: row.entry_ordinal,
        ...(row.anchor_ordinal !== null ? { anchorOrdinal: row.anchor_ordinal } : {}),
        ...(row.anchor_message_id !== null ? { anchorMessageId: row.anchor_message_id } : {}),
        summaryUpdatedAt: row.summary_updated_at,
        channelId: row.channel_id,
        guildId: row.guild_id ?? undefined,
        parentChannelId: row.parent_channel_id ?? undefined,
        kind: row.kind,
        sourceRevision: row.summary_input_hash ?? undefined,
        title: summary.title,
        brief: summary.brief,
        topics: summary.topics,
        retrievalHints: summary.retrievalHints,
        aboutness: summary.aboutness,
        importance: summary.importance,
        importanceReasons: summary.importanceReasons,
        startTs: row.start_ts,
        endTs: row.end_ts,
        messageCount: row.message_count,
        score: semanticScore,
        lexicalScore: 0,
        semanticScore,
        startMessageId: row.start_message_id,
        endMessageId: row.end_message_id,
        summarized,
        stale: !summarized,
      });
    }
    return Result.ok(hits);
  }
}

function buildSearchFilterClause(
  filters?: ConversationThreadSearchFilters,
  allowlist?: ConversationThreadSearchAllowlist,
  candidateIds?: readonly string[],
): {
  sql: string;
  values: Array<string | number>;
} {
  const clauses: string[] = [
    "(t.kind!='native_thread' OR EXISTS(SELECT 1 FROM native_conversation_threads n WHERE n.id=t.channel_id))",
  ];
  const values: Array<string | number> = [];

  const channelIds = allowlist?.channelIds.filter((id) => id.trim().length > 0) ?? [];
  const guildIds = allowlist?.guildIds.filter((id) => id.trim().length > 0) ?? [];
  if (allowlist) {
    const allowClauses: string[] = [];
    if (channelIds.length > 0) {
      const placeholders = channelIds.map(() => "?").join(", ");
      allowClauses.push(`t.channel_id IN (${placeholders})`);
      allowClauses.push(`t.parent_channel_id IN (${placeholders})`);
      values.push(...channelIds, ...channelIds);
    }
    if (guildIds.length > 0) {
      const placeholders = guildIds.map(() => "?").join(", ");
      allowClauses.push(`t.guild_id IN (${placeholders})`);
      values.push(...guildIds);
    }

    clauses.push(`(t.kind='native_thread' OR (${allowClauses.join(" OR ") || "0=1"}))`);
  }

  if (filters?.surface) {
    clauses.push(
      filters.surface === "native" ? "t.kind='native_thread'" : "t.kind!='native_thread'",
    );
  }
  if (filters?.sessionId) {
    clauses.push("t.channel_id = ?");
    values.push(filters.sessionId.replace(/^(native|discord):/u, ""));
  }

  if (filters?.participantId) {
    clauses.push(`
      t.thread_id IN (
        SELECT tm.thread_id
        FROM conversation_thread_messages tm
        JOIN conversation_source_messages m
          ON m.channel_id = tm.channel_id
         AND m.message_id = tm.message_id AND m.surface = CASE WHEN tm.thread_id LIKE 'native:%' THEN 'native' ELSE 'discord' END
        WHERE m.deleted = 0
          ${candidateIds ? "AND tm.thread_id IN (SELECT value FROM json_each(?))" : ""}
          AND m.user_id = ?
      )
    `);
    if (candidateIds) values.push(JSON.stringify(candidateIds));
    values.push(filters.participantId);
  }

  const participantIdsAny = [
    ...new Set(
      (filters?.participantIdsAny ?? []).map((id) => id.trim()).filter((id) => id.length > 0),
    ),
  ];
  if (participantIdsAny.length > 0) {
    let crossSurface = "";
    if (filters?.participantSurface === "native") crossSurface = "1=1 OR ";
    if (filters?.participantSurface === "discord") crossSurface = "t.kind='native_thread' OR ";
    const placeholders = participantIdsAny.map(() => "?").join(", ");
    clauses.push(`
      (${crossSurface}t.thread_id IN (
        SELECT tm.thread_id
        FROM conversation_thread_messages tm
        JOIN conversation_source_messages m
          ON m.channel_id = tm.channel_id
         AND m.message_id = tm.message_id AND m.surface = CASE WHEN tm.thread_id LIKE 'native:%' THEN 'native' ELSE 'discord' END
        WHERE m.deleted = 0
          ${candidateIds ? "AND tm.thread_id IN (SELECT value FROM json_each(?))" : ""}
          AND m.user_id IN (${placeholders})
      ))
    `);
    if (candidateIds) values.push(JSON.stringify(candidateIds));
    values.push(...participantIdsAny);
  }

  if (filters?.beforeTs !== undefined) {
    clauses.push("t.end_ts <= ?");
    values.push(filters.beforeTs);
  }

  if (filters?.afterTs !== undefined) {
    clauses.push("t.end_ts >= ?");
    values.push(filters.afterTs);
  }

  return {
    sql: clauses.length > 0 ? clauses.join(" AND ") : "1 = 1",
    values,
  };
}

function buildThreadScopeClause(filters?: {
  threadId?: string;
  beforeTs?: number;
  afterTs?: number;
}): { sql: string; values: Array<string | number> } {
  const clauses: string[] = [];
  const values: Array<string | number> = [];

  if (filters?.threadId) {
    clauses.push("t.thread_id = ?");
    values.push(filters.threadId);
  }
  if (filters?.beforeTs !== undefined) {
    clauses.push("t.end_ts <= ?");
    values.push(filters.beforeTs);
  }
  if (filters?.afterTs !== undefined) {
    clauses.push("t.end_ts >= ?");
    values.push(filters.afterTs);
  }

  return {
    sql: clauses.length > 0 ? clauses.join(" AND ") : "1 = 1",
    values,
  };
}

function buildFacetMatchClause(query: TextSearchQuery): { sql: string; values: string[] } {
  const inText = query.likePatterns.map(() => "f.text LIKE ? ESCAPE '\\'");
  if (query.ftsQuery === null) {
    return {
      sql: `FROM conversation_thread_facets f WHERE ${inText.join(" AND ")}`,
      values: query.likePatterns,
    };
  }
  return {
    sql: `
          FROM conversation_thread_facets_fts
          JOIN conversation_thread_facets f ON f.rowid = conversation_thread_facets_fts.rowid
          WHERE ${["conversation_thread_facets_fts MATCH ?", ...inText].join(" AND ")}`,
    values: [query.ftsQuery, ...query.likePatterns],
  };
}

const ANY_TERM_URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>()]+/giu;
const ANY_TERM_MAX_TERMS = 40;
const ANY_TERM_STOPWORDS = new Set(
  (
    "the and for are but not you your with this that have has had was were will would could " +
    "should can what when where which who how why its don dont doesn didn isn wasn just like about " +
    "from into then than they them there their also some any all more most very really tho idk lol"
  ).split(" "),
);

function buildAnyTermFtsQuery(input: string): string | null {
  const tokens =
    input
      .toLowerCase()
      .replace(ANY_TERM_URL_RE, " ")
      .match(/[\p{L}\p{N}]+/gu)
      ?.filter((token) => token.length >= (CJK_RE.test(token) ? 2 : 3))
      .filter((token) => !ANY_TERM_STOPWORDS.has(token)) ?? [];
  const unique = [...new Set(tokens)].slice(0, ANY_TERM_MAX_TERMS);
  return unique.length > 0 ? unique.map((token) => `"${token}"`).join(" OR ") : null;
}
