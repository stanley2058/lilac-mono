import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { configureSqliteConnection } from "@stanley2058/lilac-utils/sqlite";
import {
  parseTextSearchQuery,
  type TextSearchQuery,
} from "@stanley2058/lilac-utils/text-search-query";
import { Database } from "bun:sqlite";
import fs from "node:fs/promises";
import path from "node:path";
import type { AdapterPlatform } from "@stanley2058/lilac-event-bus";
import { Result, TaggedError, type Result as ResultType } from "better-result";
import {
  CORE_PROMPT_FILES,
  ensurePromptWorkspace,
  getDiscordUserAliasValue,
  isPanic,
  opaqueErrorCause,
  resolveHeartbeatPromptPaths,
  resolvePromptDir,
  type CoreConfig,
} from "@stanley2058/lilac-utils";

import {
  DISCOVERY_TIME_SUM_MODULUS,
  type DiscordDiscoveryCursor,
  type DiscordDiscoveryTotals,
  type DiscordSearchStore,
} from "@stanley2058/lilac-discord-store/discord-search-store";
import type {
  TranscriptDiscoveryRecord,
  TranscriptStore,
} from "@stanley2058/lilac-transcript/transcript-store";
import { bestEffortAliasForDiscordChannelId } from "@stanley2058/lilac-surface-contracts/discord/discord-tool-targets";
import { rethrowPanic } from "@stanley2058/lilac-utils/mcp-error-format";

export const DISCOVERY_LIMIT_MAX = 100;
export const DISCOVERY_SURROUNDING_MAX = 20;

// Indexing one page blocks Core for some tens of milliseconds.
const SYNC_PAGE_DOCUMENTS = 250;
const SYNC_PAGE_CHARS = 500_000;
const TEXT_SCAN_PAGE_ROWS = 50_000;

export type DiscoverySource = "conversation" | "prompt" | "heartbeat";
export type DiscoveryOrderBy = "relevance" | "time";
export type DiscoveryDirection = "asc" | "desc";
export type DiscoveryGroupBy = "origin" | "source" | "none";

export type DiscoveryOrigin =
  | {
      kind: "session";
      platform: AdapterPlatform;
      sessionId: string;
      label?: string;
    }
  | {
      kind: "file";
      filePath: string;
      label?: string;
    };

export type DiscoverySearchInput = {
  query: string;
  sources?: readonly DiscoverySource[];
  platform?: AdapterPlatform;
  sessionId?: string;
  authorId?: string;
  orderBy?: DiscoveryOrderBy;
  direction?: DiscoveryDirection;
  groupBy?: DiscoveryGroupBy;
  surrounding?: number;
  offsetTime?: string | number;
  lookbackTime?: string | number;
  limit?: number;
  verbose?: boolean;
};

export type DiscoveryConversationEntry = {
  kind: "message";
  matched: boolean;
  text: string;
  time?: string;
  ts?: number;
  score?: number;
  bm25?: number;
  recencyBoost?: number;
  messageId?: string;
  requestId?: string;
  author?: string;
  origin?: DiscoveryOrigin;
};

export type DiscoveryFileRangeEntry = {
  kind: "file-range";
  startLine: number;
  endLine: number;
  text: string;
  time?: string;
  ts?: number;
  score?: number;
  bm25?: number;
  recencyBoost?: number;
  matchRanges: Array<{
    startLine: number;
    endLine: number;
  }>;
  origin?: DiscoveryOrigin;
};

export type DiscoveryResultEntry = DiscoveryConversationEntry | DiscoveryFileRangeEntry;

export type DiscoveryResultGroup = {
  key: string;
  source: DiscoverySource;
  score?: number;
  time?: string;
  ts?: number;
  origin?: DiscoveryOrigin;
  entries: DiscoveryResultEntry[][];
};

export type DiscoverySearchResult = {
  meta: {
    query: string;
    sources: DiscoverySource[];
    orderBy: DiscoveryOrderBy;
    direction: DiscoveryDirection;
    groupBy: DiscoveryGroupBy;
    surrounding: number;
    limit: number;
    verbose: boolean;
    platform?: AdapterPlatform;
    sessionId?: string;
    authorId?: string;
    window?: {
      startTime: string;
      endTime: string;
      startTs?: number;
      endTs?: number;
    };
  };
  groups: DiscoveryResultGroup[];
};

type FileSource = Exclude<DiscoverySource, "conversation">;

type FileSourceDocuments = {
  documents: IndexedDocument[];
  changedDocuments: IndexedDocument[];
  filePaths: string[];
  hasChanges: boolean;
  cacheUpdates: Map<string, { mtimeMs: number; size: number; documents: IndexedDocument[] }>;
};

type IndexedDocument = {
  docKey: string;
  source: DiscoverySource;
  kind: "surface_message" | "transcript_request" | "file_block";
  platform?: AdapterPlatform;
  sessionId?: string;
  messageId?: string;
  requestId?: string;
  filePath?: string;
  title?: string;
  authorId?: string;
  authorName?: string;
  text: string;
  ts: number;
  updatedTs: number;
  startLine?: number;
  endLine?: number;
  deleted?: boolean;
};

type IndexedDocumentRow = {
  rowid: number;
  doc_key: string;
  source: DiscoverySource;
  kind: IndexedDocument["kind"];
  platform: AdapterPlatform | null;
  session_id: string | null;
  message_id: string | null;
  request_id: string | null;
  file_path: string | null;
  title: string | null;
  author_id: string | null;
  author_name: string | null;
  text: string;
  ts: number;
  updated_ts: number;
  start_line: number | null;
  end_line: number | null;
  bm25_score?: number;
};

type DocumentSearch = {
  query: TextSearchQuery;
  sources: readonly DiscoverySource[];
  limit: number;
  platform?: AdapterPlatform;
  sessionId?: string;
  authorId?: string;
  window?: TimeWindow;
};

type SearchCandidate = {
  row: IndexedDocumentRow;
  bm25: number;
  lexicalScore: number;
  recencyBoost: number;
  score: number;
};

type FileBlock = {
  docKey: string;
  filePath: string;
  title: string;
  text: string;
  startLine: number;
  endLine: number;
  ts: number;
};

type TimeWindow = {
  startTs: number;
  endTs: number;
};

export class DiscoverySearchInputError extends TaggedError("DiscoverySearchInputError")<{
  readonly field: "query" | "offsetTime" | "lookbackTime";
  readonly message: string;
}> {}

export class DiscoverySearchOperationError extends TaggedError("DiscoverySearchOperationError")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

export class DiscoveryCloseError extends TaggedError("DiscoveryCloseError")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

export type DiscoverySearchError = DiscoverySearchInputError | DiscoverySearchOperationError;

type DiscoveryTimeInputError = DiscoverySearchInputError;

function adaptDiscoverySearchInputResultToHost<T>(
  result: ResultType<T, DiscoverySearchInputError>,
): T {
  return result.match({
    ok: (value) => () => value,
    err: (error) => () => {
      throw error;
    },
  })();
}

function adaptDiscoverySearchResultToHost<T>(result: ResultType<T, DiscoverySearchError>): T {
  return result.match({
    ok: (value) => () => value,
    err: (error) => () => {
      throw error;
    },
  })();
}

function adaptDiscoveryCloseResultToHost(result: ResultType<void, DiscoveryCloseError>): void {
  result.match({
    ok: () => () => undefined,
    err: (error) => () => {
      throw error;
    },
  })();
}

const RELATIVE_DURATION_RE = /^(?:\d+(?:ms|s|m|h|d|w))+$/u;
const RELATIVE_DURATION_PART_RE = /(\d+)(ms|s|m|h|d|w)/gu;
const DIGITS_RE = /^\d+$/u;
const DISCOVERY_TIME_FORMATTER = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const DISCOVERY_TIME_WITH_YEAR_FORMATTER = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const DISCOVERY_RECENCY_BASE = {
  conversation: 0.35,
  prompt: 0.04,
  heartbeat: 0.1,
} satisfies Record<DiscoverySource, number>;

const DISCOVERY_RECENCY_DECAY_MS = {
  conversation: 7 * 86_400_000,
  prompt: 30 * 86_400_000,
  heartbeat: 30 * 86_400_000,
} satisfies Record<DiscoverySource, number>;

function clampPositiveInt(value: number | undefined, fallback: number, max: number): number {
  if (!Number.isFinite(value ?? fallback)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(value ?? fallback)));
}

function clampNonNegativeInt(value: number | undefined, fallback: number, max: number): number {
  if (!Number.isFinite(value ?? fallback)) return fallback;
  return Math.min(max, Math.max(0, Math.floor(value ?? fallback)));
}

function splitLines(text: string): string[] {
  return text.replace(/\r\n/gu, "\n").split("\n");
}

function formatDiscoveryTime(ts: number | undefined): string | undefined {
  if (ts === undefined || !Number.isFinite(ts) || ts < 0) return undefined;
  const date = new Date(ts);
  const now = new Date();
  return date.getFullYear() === now.getFullYear()
    ? DISCOVERY_TIME_FORMATTER.format(date)
    : DISCOVERY_TIME_WITH_YEAR_FORMATTER.format(date);
}

function buildDiscordUserAliasById(cfg: CoreConfig | null): Map<string, string> {
  const out = new Map<string, string>();
  const users = cfg?.entity?.users ?? {};

  for (const [alias, rec] of Object.entries(users)) {
    const resolved = getDiscordUserAliasValue(rec);
    if (!resolved) continue;
    if (!out.has(resolved.discordId)) {
      out.set(resolved.discordId, alias);
    }
  }

  return out;
}

function formatDiscoveryAuthor(params: {
  platform: AdapterPlatform | null;
  userId: string | null;
  userName: string | null;
  discordUserAliasById: ReadonlyMap<string, string>;
}): string | undefined {
  if (!params.userId) return undefined;
  const alias =
    params.platform === "discord" ? params.discordUserAliasById.get(params.userId) : undefined;
  const userName = params.userName?.trim();
  if (alias && userName) return `${alias} (${userName}; ${params.userId})`;
  if (alias) return `${alias} (${params.userId})`;
  if (userName) return `${userName} (${params.userId})`;
  return params.userId;
}

function stripFrontmatter(raw: string): string {
  if (!raw.startsWith("---")) return raw;
  const idx = raw.indexOf("\n---");
  if (idx === -1) return raw;
  return raw.slice(idx + "\n---".length).replace(/^\s+/u, "");
}

function parseRelativeDurationMs(
  rawInput: string,
  fieldName: "offsetTime" | "lookbackTime",
): ResultType<number, DiscoveryTimeInputError> {
  const raw = rawInput.trim();
  if (!RELATIVE_DURATION_RE.test(raw)) {
    return Result.err(
      new DiscoverySearchInputError({
        field: fieldName,
        message: `${fieldName} must be a positive relative duration like '30m', '24h', or '7d'.`,
      }),
    );
  }

  let total = 0;
  let matched = 0;
  for (const match of raw.matchAll(RELATIVE_DURATION_PART_RE)) {
    matched += match[0].length;
    const amount = Number(match[1]);
    const unit = match[2];
    let factor: number;
    if (unit === "ms") factor = 1;
    else if (unit === "s") factor = 1000;
    else if (unit === "m") factor = 60_000;
    else if (unit === "h") factor = 3_600_000;
    else if (unit === "d") factor = 86_400_000;
    else factor = 604_800_000;
    total += amount * factor;
  }

  if (matched !== raw.length || total <= 0) {
    return Result.err(
      new DiscoverySearchInputError({
        field: fieldName,
        message: `${fieldName} must be a positive relative duration like '30m', '24h', or '7d'.`,
      }),
    );
  }

  return Result.ok(total);
}

function parseEpochMs(value: number): ResultType<number, DiscoveryTimeInputError> {
  if (!Number.isFinite(value) || value < 0) {
    return Result.err(
      new DiscoverySearchInputError({
        field: "offsetTime",
        message: "numeric time values must be positive",
      }),
    );
  }
  if (value === 0) return Result.ok(0);
  return Result.ok(value < 1_000_000_000_000 ? value * 1000 : value);
}

export function resolveOffsetTimeMs(
  input: string | number | undefined,
  nowMs: number,
): ResultType<number, DiscoveryTimeInputError> {
  if (input === undefined) return Result.ok(nowMs);
  if (typeof input === "number") {
    return parseEpochMs(input).map((value) => (value === 0 ? nowMs : value));
  }

  const raw = input.trim();
  if (raw === "0") return Result.ok(nowMs);
  if (DIGITS_RE.test(raw)) {
    return resolveOffsetTimeMs(Number(raw), nowMs);
  }
  if (RELATIVE_DURATION_RE.test(raw)) {
    return parseRelativeDurationMs(raw, "offsetTime").map((duration) => nowMs - duration);
  }

  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return Result.err(
      new DiscoverySearchInputError({
        field: "offsetTime",
        message:
          "offsetTime must be an ISO-8601 timestamp, a unix epoch, 0, or a positive relative duration.",
      }),
    );
  }
  return Result.ok(parsed);
}

function resolveLookbackDurationMs(
  input: string | number | undefined,
): ResultType<number | undefined, DiscoveryTimeInputError> {
  if (input === undefined) return Result.ok(undefined);
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input <= 0) {
      return Result.err(
        new DiscoverySearchInputError({
          field: "lookbackTime",
          message: "lookbackTime must be a positive duration.",
        }),
      );
    }
    return Result.ok(Math.floor(input));
  }

  const raw = input.trim();
  if (DIGITS_RE.test(raw)) {
    return resolveLookbackDurationMs(Number(raw));
  }

  return parseRelativeDurationMs(raw, "lookbackTime");
}

export function resolveTimeWindow(
  input: DiscoverySearchInput,
  nowMs: number,
): ResultType<TimeWindow | undefined, DiscoveryTimeInputError> {
  return resolveLookbackDurationMs(input.lookbackTime).andThen((lookbackMs) => {
    if (lookbackMs === undefined) {
      if (input.offsetTime !== undefined) {
        return Result.err(
          new DiscoverySearchInputError({
            field: "offsetTime",
            message: "offsetTime requires lookbackTime.",
          }),
        );
      }
      return Result.ok(undefined);
    }

    return resolveOffsetTimeMs(input.offsetTime, nowMs).map((endTs) => ({
      startTs: endTs - lookbackMs,
      endTs,
    }));
  });
}

function isTextFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext === ".md" || ext === ".txt" || ext === ".json" || ext === ".yaml" || ext === ".yml";
}

async function listTextFilesRecursive(rootDir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await fs.readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listTextFilesRecursive(fullPath)));
      continue;
    }
    if (!entry.isFile()) continue;
    if (!isTextFile(fullPath)) continue;
    out.push(fullPath);
  }
  out.sort();
  return out;
}

function extractFileBlocks(params: {
  source: DiscoverySource;
  filePath: string;
  title: string;
  text: string;
  ts: number;
}): FileBlock[] {
  const lines = splitLines(params.text);
  const blocks: FileBlock[] = [];

  let idx = 0;
  while (idx < lines.length) {
    while (idx < lines.length && lines[idx]!.trim().length === 0) idx += 1;
    if (idx >= lines.length) break;
    const start = idx;
    while (idx < lines.length && lines[idx]!.trim().length > 0) idx += 1;
    const end = idx;
    const text = lines.slice(start, end).join("\n").trim();
    if (!text) continue;
    const startLine = start + 1;
    const endLine = end;
    blocks.push({
      docKey: `${params.source}:file:${params.filePath}:${startLine}:${endLine}`,
      filePath: params.filePath,
      title: params.title,
      text,
      startLine,
      endLine,
      ts: params.ts,
    });
  }

  return blocks;
}

function buildOriginFromRow(
  row: IndexedDocumentRow,
  cfg: CoreConfig | null,
): DiscoveryOrigin | undefined {
  if (row.source === "conversation") {
    if (!row.platform || !row.session_id) return undefined;
    const label =
      row.platform === "discord" && cfg
        ? bestEffortAliasForDiscordChannelId({ channelId: row.session_id, cfg })
        : undefined;
    return {
      kind: "session",
      platform: row.platform,
      sessionId: row.session_id,
      label,
    };
  }

  if (!row.file_path) return undefined;
  return {
    kind: "file",
    filePath: row.file_path,
    label: row.title ?? path.basename(row.file_path),
  };
}

function buildCandidateScore(params: {
  row: IndexedDocumentRow;
  rank: number;
  nowMs: number;
}): Pick<SearchCandidate, "bm25" | "lexicalScore" | "recencyBoost" | "score"> {
  const bm25 = params.row.bm25_score ?? 0;
  const lexicalScore = 1 / (20 + params.rank);
  const ageMs = Math.max(0, params.nowMs - params.row.ts);
  const recencyBase = DISCOVERY_RECENCY_BASE[params.row.source];
  const decayWindowMs = DISCOVERY_RECENCY_DECAY_MS[params.row.source];
  const recencyBoost = recencyBase * Math.exp(-ageMs / decayWindowMs);
  return {
    bm25,
    lexicalScore,
    recencyBoost,
    score: lexicalScore + recencyBoost,
  };
}

function compareCandidates(
  left: SearchCandidate,
  right: SearchCandidate,
  orderBy: DiscoveryOrderBy,
  direction: DiscoveryDirection,
): number {
  const dir = direction === "asc" ? 1 : -1;
  if (orderBy === "time") {
    if (left.row.ts !== right.row.ts) return (left.row.ts - right.row.ts) * dir;
    if (left.score !== right.score) return (left.score - right.score) * dir;
  } else {
    if (left.score !== right.score) return (left.score - right.score) * dir;
    if (left.row.ts !== right.row.ts) return (left.row.ts - right.row.ts) * -dir;
  }
  return left.row.doc_key.localeCompare(right.row.doc_key);
}

export function compareGroups(
  left: DiscoveryResultGroup,
  right: DiscoveryResultGroup,
  orderBy: DiscoveryOrderBy,
  direction: DiscoveryDirection,
): number {
  const leftScore = left.score ?? 0;
  const rightScore = right.score ?? 0;
  const dir = direction === "asc" ? 1 : -1;
  if (orderBy === "time") {
    const leftTs = left.ts ?? 0;
    const rightTs = right.ts ?? 0;
    if (leftTs !== rightTs) return (leftTs - rightTs) * dir;
    if (leftScore !== rightScore) return (leftScore - rightScore) * dir;
  } else {
    if (leftScore !== rightScore) return (leftScore - rightScore) * dir;
    const leftTs = left.ts ?? 0;
    const rightTs = right.ts ?? 0;
    if (leftTs !== rightTs) return (leftTs - rightTs) * -dir;
  }
  return left.key.localeCompare(right.key);
}

function hasIndexedSurfaceCoverage(record: {
  surfaceRefs: readonly { platform: AdapterPlatform }[];
}): boolean {
  return record.surfaceRefs.some((ref) => ref.platform === "discord");
}

function transcriptDocumentKey(request: {
  requestClient: AdapterPlatform;
  sessionId: string;
  requestId: string;
}): string {
  return `conversation:transcript:${request.requestClient}:${request.sessionId}:${request.requestId}`;
}

function buildTranscriptDocument(record: TranscriptDiscoveryRecord): IndexedDocument | null {
  const text = record.finalText?.trim();
  if (!text) return null;
  if (record.requestClient === "native" || hasIndexedSurfaceCoverage(record)) return null;
  return {
    docKey: transcriptDocumentKey(record),
    source: "conversation",
    kind: "transcript_request",
    platform: record.requestClient,
    sessionId: record.sessionId,
    requestId: record.requestId,
    text,
    ts: record.updatedTs,
    updatedTs: record.updatedTs,
  };
}

function splitIntoPages<T>(items: readonly T[], size: number): T[][] {
  const pages: T[][] = [];
  for (let offset = 0; offset < items.length; offset += size) {
    pages.push(items.slice(offset, offset + size));
  }
  return pages;
}

function splitDocumentsIntoPages(documents: readonly IndexedDocument[]): IndexedDocument[][] {
  const pages: IndexedDocument[][] = [];
  let page: IndexedDocument[] = [];
  let chars = 0;
  for (const document of documents) {
    const isFull =
      page.length === SYNC_PAGE_DOCUMENTS || chars + document.text.length > SYNC_PAGE_CHARS;
    if (page.length > 0 && isFull) {
      pages.push(page);
      page = [];
      chars = 0;
    }
    page.push(document);
    chars += document.text.length;
  }
  if (page.length > 0) pages.push(page);
  return pages;
}

function letOtherWorkRun(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

function mergeLineWindows(
  windows: Array<{
    startLine: number;
    endLine: number;
    matchStartLine: number;
    matchEndLine: number;
  }>,
): Array<{
  startLine: number;
  endLine: number;
  matchRanges: Array<{ startLine: number; endLine: number }>;
}> {
  if (windows.length === 0) return [];
  const sorted = [...windows].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  const merged: Array<{
    startLine: number;
    endLine: number;
    matchRanges: Array<{ startLine: number; endLine: number }>;
  }> = [];

  for (const window of sorted) {
    const prev = merged.at(-1);
    if (!prev || window.startLine > prev.endLine + 1) {
      merged.push({
        startLine: window.startLine,
        endLine: window.endLine,
        matchRanges: [{ startLine: window.matchStartLine, endLine: window.matchEndLine }],
      });
      continue;
    }

    prev.endLine = Math.max(prev.endLine, window.endLine);
    prev.matchRanges.push({ startLine: window.matchStartLine, endLine: window.matchEndLine });
  }

  return merged;
}

function compareBinaryUtf8(left: string, right: string): number {
  if (left === right) return 0;
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function mergeConversationWindows(
  windows: ReadonlyArray<{
    rows: readonly IndexedDocumentRow[];
    nextDocKey?: string;
  }>,
): IndexedDocumentRow[][] {
  if (windows.length === 0) return [];
  const merged: Array<{
    rows: IndexedDocumentRow[];
    keys: Set<string>;
    nextDocKey?: string;
  }> = [];

  for (const window of windows) {
    if (window.rows.length === 0) continue;
    const firstKey = window.rows[0]!.doc_key;
    const prev = merged.at(-1);
    if (!prev || (!prev.keys.has(firstKey) && prev.nextDocKey !== firstKey)) {
      merged.push({
        rows: [...window.rows],
        keys: new Set(window.rows.map((row) => row.doc_key)),
        nextDocKey: window.nextDocKey,
      });
      continue;
    }

    for (const row of window.rows) {
      if (prev.keys.has(row.doc_key)) continue;
      prev.keys.add(row.doc_key);
      prev.rows.push(row);
    }
    prev.nextDocKey = window.nextDocKey;
  }

  return merged.map((window) => window.rows);
}

function buildConversationEntry(params: {
  row: IndexedDocumentRow;
  matched: boolean;
  candidate?: SearchCandidate;
  origin?: DiscoveryOrigin;
  discordUserAliasById: ReadonlyMap<string, string>;
}): DiscoveryConversationEntry {
  return {
    kind: "message",
    matched: params.matched,
    text: params.row.text,
    time: formatDiscoveryTime(params.row.ts),
    ts: params.row.ts,
    score: params.candidate?.score ?? 0,
    bm25: params.candidate?.bm25 ?? 0,
    recencyBoost: params.candidate?.recencyBoost ?? 0,
    messageId: params.row.message_id ?? undefined,
    requestId: params.row.request_id ?? undefined,
    author: formatDiscoveryAuthor({
      platform: params.row.platform,
      userId: params.row.author_id,
      userName: params.row.author_name,
      discordUserAliasById: params.discordUserAliasById,
    }),
    origin: params.origin,
  };
}

function buildFileRangeEntry(params: {
  row: Pick<IndexedDocumentRow, "ts">;
  startLine: number;
  endLine: number;
  text: string;
  matchRanges: Array<{ startLine: number; endLine: number }>;
  candidate?: SearchCandidate;
  origin?: DiscoveryOrigin;
}): DiscoveryFileRangeEntry {
  return {
    kind: "file-range",
    startLine: params.startLine,
    endLine: params.endLine,
    text: params.text,
    time: formatDiscoveryTime(params.row.ts),
    ts: params.row.ts,
    score: params.candidate?.score ?? 0,
    bm25: params.candidate?.bm25 ?? 0,
    recencyBoost: params.candidate?.recencyBoost ?? 0,
    matchRanges: params.matchRanges,
    origin: params.origin,
  };
}

function stripVerboseEntry(entry: DiscoveryResultEntry, verbose: boolean): DiscoveryResultEntry {
  if (verbose) return entry;
  const { ts: _ts, score: _score, bm25: _bm25, recencyBoost: _recencyBoost, ...rest } = entry;
  return rest;
}

export function stripVerboseGroup(
  group: DiscoveryResultGroup,
  verbose: boolean,
): DiscoveryResultGroup {
  if (verbose) return group;
  const { ts: _ts, score: _score, ...rest } = group;
  return {
    ...rest,
    entries: rest.entries.map((window) => window.map((entry) => stripVerboseEntry(entry, verbose))),
  };
}

class SqliteDiscoveryStore {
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
      CREATE TABLE IF NOT EXISTS discovery_documents (
        doc_key TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        kind TEXT NOT NULL,
        platform TEXT,
        session_id TEXT,
        message_id TEXT,
        request_id TEXT,
        file_path TEXT,
        title TEXT,
        author_id TEXT,
        author_name TEXT,
        text TEXT NOT NULL,
        ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL,
        start_line INTEGER,
        end_line INTEGER,
        deleted INTEGER NOT NULL DEFAULT 0
      );
    `);

    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_discovery_documents_source_ts
      ON discovery_documents(source, ts DESC);
    `);

    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_discovery_documents_platform_session_author_ts
      ON discovery_documents(platform, session_id, author_id, ts DESC);
    `);

    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_discovery_documents_session_ts
      ON discovery_documents(platform, session_id, ts ASC, doc_key ASC);
    `);

    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_discovery_documents_source_kind_updated
      ON discovery_documents(source, kind, updated_ts DESC, doc_key ASC);
    `);

    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_discovery_documents_conv_session_ts
      ON discovery_documents(source, deleted, platform, session_id, ts ASC, doc_key ASC);
    `);

    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_discovery_documents_file_range
      ON discovery_documents(file_path, start_line ASC, end_line ASC, doc_key ASC);
    `);

    this.db.run(`
      CREATE VIRTUAL TABLE IF NOT EXISTS discovery_documents_fts
      USING fts5(
        title,
        text,
        content='discovery_documents',
        content_rowid='rowid',
        tokenize='unicode61 remove_diacritics 2'
      );
    `);

    this.db.run(`
      CREATE TRIGGER IF NOT EXISTS discovery_documents_ai
      AFTER INSERT ON discovery_documents
      BEGIN
        INSERT INTO discovery_documents_fts(rowid, title, text)
        VALUES (new.rowid, coalesce(new.title, ''), new.text);
      END;
    `);

    this.db.run(`
      CREATE TRIGGER IF NOT EXISTS discovery_documents_ad
      AFTER DELETE ON discovery_documents
      BEGIN
        INSERT INTO discovery_documents_fts(discovery_documents_fts, rowid, title, text)
        VALUES ('delete', old.rowid, coalesce(old.title, ''), old.text);
      END;
    `);

    const existingFtsUpdateTrigger = this.db
      .query<{ sql: string | null }, [string]>(
        "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?",
      )
      .get("discovery_documents_au");
    const hasContentSensitiveFtsUpdateTrigger =
      existingFtsUpdateTrigger?.sql?.includes("AFTER UPDATE OF title, text") === true &&
      existingFtsUpdateTrigger.sql?.includes(
        "WHEN old.title IS NOT new.title OR old.text IS NOT new.text",
      ) === true;
    if (!hasContentSensitiveFtsUpdateTrigger) {
      this.db.run("DROP TRIGGER IF EXISTS discovery_documents_au");
    }

    this.db.run(`
      CREATE TRIGGER IF NOT EXISTS discovery_documents_au
      AFTER UPDATE OF title, text ON discovery_documents
      WHEN old.title IS NOT new.title OR old.text IS NOT new.text
      BEGIN
        INSERT INTO discovery_documents_fts(discovery_documents_fts, rowid, title, text)
        VALUES ('delete', old.rowid, coalesce(old.title, ''), old.text);
        INSERT INTO discovery_documents_fts(rowid, title, text)
        VALUES (new.rowid, coalesce(new.title, ''), new.text);
      END;
    `);
  }

  private upsertDocumentsInTransaction(documents: readonly IndexedDocument[]): void {
    const upsert = this.db.prepare(
      `
          INSERT INTO discovery_documents (
            doc_key,
            source,
            kind,
            platform,
            session_id,
            message_id,
            request_id,
            file_path,
            title,
            author_id,
            author_name,
            text,
            ts,
            updated_ts,
            start_line,
            end_line,
            deleted
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(doc_key) DO UPDATE SET
            source=excluded.source,
            kind=excluded.kind,
            platform=excluded.platform,
            session_id=excluded.session_id,
            message_id=excluded.message_id,
            request_id=excluded.request_id,
            file_path=excluded.file_path,
            title=excluded.title,
            author_id=excluded.author_id,
            author_name=excluded.author_name,
            text=excluded.text,
            ts=excluded.ts,
            updated_ts=excluded.updated_ts,
            start_line=excluded.start_line,
            end_line=excluded.end_line,
            deleted=excluded.deleted
          WHERE
            discovery_documents.source IS NOT excluded.source OR
            discovery_documents.kind IS NOT excluded.kind OR
            discovery_documents.platform IS NOT excluded.platform OR
            discovery_documents.session_id IS NOT excluded.session_id OR
            discovery_documents.message_id IS NOT excluded.message_id OR
            discovery_documents.request_id IS NOT excluded.request_id OR
            discovery_documents.file_path IS NOT excluded.file_path OR
            discovery_documents.title IS NOT excluded.title OR
            discovery_documents.author_id IS NOT excluded.author_id OR
            discovery_documents.author_name IS NOT excluded.author_name OR
            discovery_documents.text IS NOT excluded.text OR
            discovery_documents.ts IS NOT excluded.ts OR
            discovery_documents.updated_ts IS NOT excluded.updated_ts OR
            discovery_documents.start_line IS NOT excluded.start_line OR
            discovery_documents.end_line IS NOT excluded.end_line OR
            discovery_documents.deleted IS NOT excluded.deleted
          `,
    );
    for (const doc of documents) {
      upsert.run(
        doc.docKey,
        doc.source,
        doc.kind,
        doc.platform ?? null,
        doc.sessionId ?? null,
        doc.messageId ?? null,
        doc.requestId ?? null,
        doc.filePath ?? null,
        doc.title ?? null,
        doc.authorId ?? null,
        doc.authorName ?? null,
        doc.text,
        doc.ts,
        doc.updatedTs,
        doc.startLine ?? null,
        doc.endLine ?? null,
        doc.deleted ? 1 : 0,
      );
    }
  }

  upsertDocuments(documents: readonly IndexedDocument[]): void {
    if (documents.length === 0) return;
    const tx = this.db.transaction((docs: readonly IndexedDocument[]) => {
      this.upsertDocumentsInTransaction(docs);
    });

    tx(documents);
  }

  deleteDocuments(docKeys: readonly string[]): void {
    if (docKeys.length === 0) return;
    const tx = this.db.transaction((keys: readonly string[]) => {
      const del = this.db.query("DELETE FROM discovery_documents WHERE doc_key = ?");
      for (const key of keys) del.run(key);
    });
    tx(docKeys);
  }

  highestSurfaceMessageUpdatedTs(): number | undefined {
    const row = this.db
      .query<{ highest: number | null }, []>(
        `
        SELECT MAX(updated_ts) AS highest FROM discovery_documents
        WHERE source = 'conversation' AND kind = 'surface_message'
        `,
      )
      .get();
    return row?.highest ?? undefined;
  }

  surfaceMessageTotals(): DiscordDiscoveryTotals {
    return this.db
      .query<DiscordDiscoveryTotals, [number]>(
        `
        SELECT COUNT(*) AS messages, COALESCE(SUM(updated_ts % ?), 0) AS timeSum
        FROM discovery_documents
        WHERE source = 'conversation' AND kind = 'surface_message'
        `,
      )
      .get(DISCOVERY_TIME_SUM_MODULUS)!;
  }

  listTranscriptVersions(): Array<{ docKey: string; updatedTs: number }> {
    return this.db
      .query<{ docKey: string; updatedTs: number }, []>(
        `
        SELECT doc_key AS docKey, updated_ts AS updatedTs FROM discovery_documents
        WHERE source = 'conversation' AND kind = 'transcript_request'
        `,
      )
      .all();
  }

  listFileBlockKeys(params: { source: FileSource; after?: string; limit: number }): string[] {
    return this.db
      .query<{ doc_key: string }, [string, string, number]>(
        `
        SELECT doc_key FROM discovery_documents
        WHERE doc_key > ? AND doc_key < ?
        ORDER BY doc_key ASC
        LIMIT ?
        `,
      )
      .all(params.after ?? `${params.source}:file:`, `${params.source}:file;`, params.limit)
      .map((row) => row.doc_key);
  }

  lastDocumentRowid(): number {
    const row = this.db
      .query<{ last: number | null }, []>("SELECT MAX(rowid) AS last FROM discovery_documents")
      .get();
    return row?.last ?? 0;
  }

  searchDocuments(
    params: DocumentSearch & { rowids?: { after: number; upTo: number } },
  ): IndexedDocumentRow[] {
    const clauses = ["d.deleted = 0", `d.source IN (${params.sources.map(() => "?").join(", ")})`];
    const values: Array<string | number> = [...params.sources];
    const filter = (clause: string, ...clauseValues: Array<string | number>) => {
      clauses.push(clause);
      values.push(...clauseValues);
    };
    if (params.query.ftsQuery !== null) {
      filter("discovery_documents_fts MATCH ?", params.query.ftsQuery);
    }
    for (const pattern of params.query.likePatterns) {
      filter("(d.text LIKE ? ESCAPE '\\' OR d.title LIKE ? ESCAPE '\\')", pattern, pattern);
    }
    if (params.rowids) {
      filter("d.rowid > ? AND d.rowid <= ?", params.rowids.after, params.rowids.upTo);
    }
    if (params.platform) filter("d.platform = ?", params.platform);
    if (params.sessionId) filter("d.session_id = ?", params.sessionId);
    if (params.authorId) filter("d.author_id = ?", params.authorId);
    if (params.window)
      filter("d.ts >= ? AND d.ts <= ?", params.window.startTs, params.window.endTs);
    values.push(params.limit);

    const [score, from] =
      params.query.ftsQuery !== null
        ? [
            "bm25(discovery_documents_fts)",
            "discovery_documents_fts JOIN discovery_documents d ON d.rowid = discovery_documents_fts.rowid",
          ]
        : ["0", "discovery_documents d NOT INDEXED"];
    return this.db
      .query(
        `
        SELECT
          d.rowid,
          d.doc_key,
          d.source,
          d.kind,
          d.platform,
          d.session_id,
          d.message_id,
          d.request_id,
          d.file_path,
          d.title,
          d.author_id,
          d.author_name,
          d.text,
          d.ts,
          d.updated_ts,
          d.start_line,
          d.end_line,
          ${score} AS bm25_score
        FROM ${from}
        WHERE ${clauses.join(" AND ")}
        ORDER BY bm25_score ASC, d.ts DESC, d.doc_key ASC
        LIMIT ?
        `,
      )
      .all(...values) as IndexedDocumentRow[];
  }

  listConversationBefore(params: {
    platform: AdapterPlatform;
    sessionId: string;
    ts: number;
    docKey: string;
    limit: number;
  }): IndexedDocumentRow[] {
    if (params.limit <= 0) return [];
    return this.db
      .query(
        `
        SELECT
          rowid,
          doc_key,
          source,
          kind,
          platform,
          session_id,
          message_id,
          request_id,
          file_path,
          title,
          author_id,
          author_name,
          text,
          ts,
          updated_ts,
          start_line,
          end_line
        FROM discovery_documents
        WHERE source = 'conversation'
          AND deleted = 0
          AND platform = ?
          AND session_id = ?
          AND (ts, doc_key) < (?, ?)
        ORDER BY ts DESC, doc_key DESC
        LIMIT ?
        `,
      )
      .all(
        params.platform,
        params.sessionId,
        params.ts,
        params.docKey,
        params.limit,
      ) as IndexedDocumentRow[];
  }

  listConversationAfter(params: {
    platform: AdapterPlatform;
    sessionId: string;
    ts: number;
    docKey: string;
    limit: number;
  }): IndexedDocumentRow[] {
    if (params.limit <= 0) return [];
    return this.db
      .query(
        `
        SELECT
          rowid,
          doc_key,
          source,
          kind,
          platform,
          session_id,
          message_id,
          request_id,
          file_path,
          title,
          author_id,
          author_name,
          text,
          ts,
          updated_ts,
          start_line,
          end_line
        FROM discovery_documents
        WHERE source = 'conversation'
          AND deleted = 0
          AND platform = ?
          AND session_id = ?
          AND (ts, doc_key) > (?, ?)
        ORDER BY ts ASC, doc_key ASC
        LIMIT ?
        `,
      )
      .all(
        params.platform,
        params.sessionId,
        params.ts,
        params.docKey,
        params.limit,
      ) as IndexedDocumentRow[];
  }
}

export class DiscoveryService {
  private readonly store: SqliteDiscoveryStore;
  private lastDiscordUpdatedTs: number | undefined;
  private lastDiscordVersion: string | undefined;
  private discordReconciled = false;
  private readonly fileDocuments = new Map<
    string,
    { mtimeMs: number; size: number; documents: IndexedDocument[] }
  >();
  private promptWorkspaceEnsured = false;
  private promptFilePaths: string[] = [];
  private heartbeatFilePaths: string[] = [];
  private transcriptWatermark = 0;
  private transcriptUpdatedTsByKey: Map<string, number> | undefined;
  private lastTranscriptVersion: string | undefined;
  private sourceSyncPromise: Promise<void> | undefined;

  constructor(
    private readonly params: {
      dbPath: string;
      dataDir: string;
      discordSearchStore?: DiscordSearchStore;
      transcriptStore?: TranscriptStore;
      getConfig?: () => Promise<CoreConfig>;
    },
  ) {
    this.store = new SqliteDiscoveryStore(params.dbPath);
  }

  closeResult(): ResultType<void, DiscoveryCloseError> {
    const closed = Result.try({
      try: () => this.store.close(),
      catch: (cause) => captureError(cause, "Discovery search failed"),
    });
    const outcome = closed.match<
      { readonly kind: "success" } | { readonly kind: "failure"; readonly cause: unknown }
    >({
      ok: () => ({ kind: "success" }),
      err: ({ cause }) => ({ kind: "failure", cause }),
    });
    if (outcome.kind === "success") return Result.ok();
    rethrowPanic(outcome.cause);
    return Result.err(
      new DiscoveryCloseError({
        cause: opaqueErrorCause(outcome.cause, "Opaque discovery close failure"),
        message: "Failed to close discovery storage",
      }),
    );
  }

  close(): void {
    adaptDiscoveryCloseResultToHost(this.closeResult());
  }

  private async getConfig(): Promise<CoreConfig | null> {
    return (await this.params.getConfig?.()) ?? null;
  }

  private async syncConversationFromDiscord(): Promise<void> {
    const source = this.params.discordSearchStore;
    if (!source) return;
    const version = source.getDiscoveryVersion();
    if (version === this.lastDiscordVersion) return;

    const startedAt = Date.now();
    const since = this.discordReconciled
      ? this.lastDiscordUpdatedTs
      : this.store.highestSurfaceMessageUpdatedTs();
    let highest = await this.indexDiscordMessages(source, since);
    if (!this.discordReconciled && !this.hasAllDiscordMessages(source)) {
      highest = await this.indexDiscordMessages(source, undefined);
    }

    this.discordReconciled = true;
    // A change during the copy can have the time of a page that was already read.
    this.lastDiscordUpdatedTs = highest === undefined ? undefined : Math.min(highest, startedAt);
    this.lastDiscordVersion = version;
  }

  private async indexDiscordMessages(
    source: DiscordSearchStore,
    since: number | undefined,
  ): Promise<number | undefined> {
    let after: DiscordDiscoveryCursor | undefined =
      since === undefined ? undefined : { updatedTs: since, channelId: "", messageId: "" };
    for (;;) {
      const rows = source.listMessagesForDiscovery({
        after,
        limit: SYNC_PAGE_DOCUMENTS,
        includeAttachments: false,
      });
      this.store.upsertDocuments(
        rows.map((row) => ({
          docKey: `conversation:surface:${row.ref.platform}:${row.ref.channelId}:${row.ref.messageId}`,
          source: "conversation",
          kind: "surface_message",
          platform: row.ref.platform,
          sessionId: row.ref.channelId,
          messageId: row.ref.messageId,
          text: row.text,
          ts: row.ts,
          updatedTs: row.updatedTs,
          authorId: row.userId,
          authorName: row.userName,
          deleted: row.deleted,
        })),
      );
      const last = rows.at(-1);
      if (last) {
        after = {
          updatedTs: last.updatedTs,
          channelId: last.ref.channelId,
          messageId: last.ref.messageId,
        };
      }
      if (rows.length < SYNC_PAGE_DOCUMENTS) return after?.updatedTs;
      await letOtherWorkRun();
    }
  }

  // A message that was changed under an older clock is not found from the highest time on.
  private hasAllDiscordMessages(source: DiscordSearchStore): boolean {
    const expected = source.getDiscoveryTotals();
    const indexed = this.store.surfaceMessageTotals();
    return expected.messages === indexed.messages && expected.timeSum === indexed.timeSum;
  }

  private async syncConversationFromTranscripts(): Promise<void> {
    const source = this.params.transcriptStore;
    const version = source?.getDiscoveryVersion?.();
    if (version !== undefined && version === this.lastTranscriptVersion) return;
    const snapshot = source?.getDiscoverySnapshot?.() ?? [];

    const updatedTsByKey = this.loadIndexedTranscripts();
    const live = snapshot
      .filter((row) => row.requestClient !== "native" && !row.onDiscord)
      .map((row) => ({
        requestId: row.requestId,
        updatedTs: row.updatedTs,
        docKey: transcriptDocumentKey(row),
      }));
    const liveKeys = new Set(live.map((row) => row.docKey));
    const removedKeys = [...updatedTsByKey.keys()].filter((docKey) => !liveKeys.has(docKey));
    for (const page of splitIntoPages(removedKeys, SYNC_PAGE_DOCUMENTS)) {
      this.store.deleteDocuments(page);
      for (const docKey of page) updatedTsByKey.delete(docKey);
      await letOtherWorkRun();
    }

    const changed = live.filter(
      (row) =>
        updatedTsByKey.get(row.docKey) !== row.updatedTs ||
        row.updatedTs >= this.transcriptWatermark,
    );
    for (const page of splitIntoPages(changed, SYNC_PAGE_DOCUMENTS)) {
      const records = source?.listDiscoveryRecords?.(page.map((row) => row.requestId)) ?? [];
      const documents = records
        .map(buildTranscriptDocument)
        .filter((document) => document !== null)
        .sort((left, right) => left.updatedTs - right.updatedTs);
      await this.indexDocuments(documents);

      const indexedKeys = new Set(documents.map((document) => document.docKey));
      this.store.deleteDocuments(
        page.map((row) => row.docKey).filter((docKey) => !indexedKeys.has(docKey)),
      );
      for (const row of page) updatedTsByKey.set(row.docKey, row.updatedTs);
      for (const document of documents) updatedTsByKey.set(document.docKey, document.updatedTs);
    }

    this.transcriptWatermark = snapshot.at(-1)?.updatedTs ?? this.transcriptWatermark;
    this.lastTranscriptVersion = version;
  }

  private loadIndexedTranscripts(): Map<string, number> {
    if (this.transcriptUpdatedTsByKey) return this.transcriptUpdatedTsByKey;
    const updatedTsByKey = new Map<string, number>();
    for (const row of this.store.listTranscriptVersions()) {
      updatedTsByKey.set(row.docKey, row.updatedTs);
      this.transcriptWatermark = Math.max(this.transcriptWatermark, row.updatedTs);
    }
    this.transcriptUpdatedTsByKey = updatedTsByKey;
    return updatedTsByKey;
  }

  private async indexDocuments(documents: readonly IndexedDocument[]): Promise<void> {
    for (const page of splitDocumentsIntoPages(documents)) {
      this.store.upsertDocuments(page);
      await letOtherWorkRun();
    }
  }

  private async buildPromptDocuments(): Promise<FileSourceDocuments> {
    const promptDir = resolvePromptDir({ dataDir: this.params.dataDir });
    const filePaths = CORE_PROMPT_FILES.map((fileName) => path.join(promptDir, fileName));
    const documents: IndexedDocument[] = [];
    const changedDocuments: IndexedDocument[] = [];
    const cacheUpdates = new Map<
      string,
      { mtimeMs: number; size: number; documents: IndexedDocument[] }
    >();
    let hasChanges =
      filePaths.length !== this.promptFilePaths.length ||
      filePaths.some((filePath, index) => filePath !== this.promptFilePaths[index]);

    for (const filePath of filePaths) {
      const stat = await Bun.file(filePath).stat();
      const cached = this.fileDocuments.get(filePath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        documents.push(...cached.documents);
        continue;
      }
      hasChanges = true;
      const raw = await Bun.file(filePath).text();
      const text = stripFrontmatter(raw).trim();
      const blocks = extractFileBlocks({
        source: "prompt",
        filePath,
        title: path.relative(promptDir, filePath) || path.basename(filePath),
        text,
        ts: Math.floor(stat.mtimeMs),
      });
      const fileDocuments: IndexedDocument[] = [];
      for (const block of blocks) {
        fileDocuments.push({
          docKey: block.docKey,
          source: "prompt",
          kind: "file_block",
          filePath: block.filePath,
          title: block.title,
          text: block.text,
          ts: block.ts,
          updatedTs: block.ts,
          startLine: block.startLine,
          endLine: block.endLine,
        });
      }
      cacheUpdates.set(filePath, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        documents: fileDocuments,
      });
      documents.push(...fileDocuments);
      changedDocuments.push(...fileDocuments);
    }

    return { documents, changedDocuments, filePaths, hasChanges, cacheUpdates };
  }

  private async buildHeartbeatDocuments(): Promise<FileSourceDocuments> {
    const paths = resolveHeartbeatPromptPaths({ dataDir: this.params.dataDir });
    const filePaths = [
      paths.heartbeatFilePath,
      ...(await listTextFilesRecursive(paths.heartbeatDir)),
    ];
    const uniqueFilePaths = [...new Set(filePaths)].sort();
    const documents: IndexedDocument[] = [];
    const changedDocuments: IndexedDocument[] = [];
    const cacheUpdates = new Map<
      string,
      { mtimeMs: number; size: number; documents: IndexedDocument[] }
    >();
    let hasChanges =
      uniqueFilePaths.length !== this.heartbeatFilePaths.length ||
      uniqueFilePaths.some((filePath, index) => filePath !== this.heartbeatFilePaths[index]);

    for (const filePath of uniqueFilePaths) {
      const stat = await Bun.file(filePath).stat();
      const cached = this.fileDocuments.get(filePath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        documents.push(...cached.documents);
        continue;
      }
      hasChanges = true;
      const raw = await Bun.file(filePath).text();
      const text = filePath === paths.heartbeatFilePath ? stripFrontmatter(raw).trim() : raw.trim();
      const blocks = text
        ? extractFileBlocks({
            source: "heartbeat",
            filePath,
            title: path.relative(paths.promptDir, filePath) || path.basename(filePath),
            text,
            ts: Math.floor(stat.mtimeMs),
          })
        : [];
      const fileDocuments: IndexedDocument[] = [];
      for (const block of blocks) {
        fileDocuments.push({
          docKey: block.docKey,
          source: "heartbeat",
          kind: "file_block",
          filePath: block.filePath,
          title: block.title,
          text: block.text,
          ts: block.ts,
          updatedTs: block.ts,
          startLine: block.startLine,
          endLine: block.endLine,
        });
      }
      cacheUpdates.set(filePath, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        documents: fileDocuments,
      });
      documents.push(...fileDocuments);
      changedDocuments.push(...fileDocuments);
    }

    return { documents, changedDocuments, filePaths: uniqueFilePaths, hasChanges, cacheUpdates };
  }

  private async ensureManagedPromptFilesExist(): Promise<void> {
    if (!this.promptWorkspaceEnsured) {
      await ensurePromptWorkspace({ dataDir: this.params.dataDir });
      this.promptWorkspaceEnsured = true;
      return;
    }

    const promptDir = resolvePromptDir({ dataDir: this.params.dataDir });
    const heartbeatPaths = resolveHeartbeatPromptPaths({ dataDir: this.params.dataDir });
    const requiredPaths = [
      ...CORE_PROMPT_FILES.map((fileName) => path.join(promptDir, fileName)),
      heartbeatPaths.heartbeatFilePath,
      heartbeatPaths.heartbeatDir,
      heartbeatPaths.workFilePath,
    ];
    const present = await Promise.all(requiredPaths.map((targetPath) => fs.exists(targetPath)));
    if (present.every(Boolean)) return;

    await ensurePromptWorkspace({ dataDir: this.params.dataDir });
  }

  private async syncFileSources(): Promise<void> {
    await this.ensureManagedPromptFilesExist();
    const [promptResult, heartbeatResult] = await Promise.all([
      this.buildPromptDocuments(),
      this.buildHeartbeatDocuments(),
    ]);

    if (promptResult.hasChanges) {
      await this.indexFileSource("prompt", promptResult);
      this.promptFilePaths = promptResult.filePaths;
    }
    if (heartbeatResult.hasChanges) {
      await this.indexFileSource("heartbeat", heartbeatResult);
      this.heartbeatFilePaths = heartbeatResult.filePaths;
    }

    const livePaths = new Set([...promptResult.filePaths, ...heartbeatResult.filePaths]);
    for (const filePath of this.fileDocuments.keys()) {
      if (!livePaths.has(filePath)) this.fileDocuments.delete(filePath);
    }
  }

  private async indexFileSource(source: FileSource, result: FileSourceDocuments): Promise<void> {
    await this.indexDocuments(result.changedDocuments);

    const liveKeys = new Set(result.documents.map((document) => document.docKey));
    let after: string | undefined;
    for (;;) {
      const keys = this.store.listFileBlockKeys({ source, after, limit: SYNC_PAGE_DOCUMENTS });
      this.store.deleteDocuments(keys.filter((docKey) => !liveKeys.has(docKey)));
      if (keys.length < SYNC_PAGE_DOCUMENTS) break;
      after = keys.at(-1);
      await letOtherWorkRun();
    }

    for (const [filePath, entry] of result.cacheUpdates) this.fileDocuments.set(filePath, entry);
  }

  private async syncAllSources(): Promise<void> {
    // The running sync may have passed a source that changed before this search.
    if (this.sourceSyncPromise) await this.sourceSyncPromise;
    this.sourceSyncPromise ??= this.runSourceSync().finally(() => {
      this.sourceSyncPromise = undefined;
    });
    await this.sourceSyncPromise;
  }

  private async runSourceSync(): Promise<void> {
    await this.syncConversationFromDiscord();
    await this.syncConversationFromTranscripts();
    await this.syncFileSources();
  }

  private buildConversationOriginGroup(params: {
    key: string;
    platform: AdapterPlatform;
    sessionId: string;
    matches: readonly SearchCandidate[];
    score: number;
    ts: number;
    surrounding: number;
    origin?: DiscoveryOrigin;
    discordUserAliasById: ReadonlyMap<string, string>;
  }): DiscoveryResultGroup {
    const matchByKey = new Map(params.matches.map((match) => [match.row.doc_key, match] as const));
    const sortedMatches = [...params.matches].sort(
      (left, right) =>
        left.row.ts - right.row.ts || compareBinaryUtf8(left.row.doc_key, right.row.doc_key),
    );
    const needLookahead = params.surrounding > 0 || sortedMatches.length > 1;
    const rawWindows = sortedMatches.map((match) => {
      const beforeRows =
        params.surrounding > 0
          ? this.store
              .listConversationBefore({
                platform: params.platform,
                sessionId: params.sessionId,
                ts: match.row.ts,
                docKey: match.row.doc_key,
                limit: params.surrounding,
              })
              .reverse()
          : [];
      const afterWithLookahead = needLookahead
        ? this.store.listConversationAfter({
            platform: params.platform,
            sessionId: params.sessionId,
            ts: match.row.ts,
            docKey: match.row.doc_key,
            limit: params.surrounding + 1,
          })
        : [];
      const afterRows = afterWithLookahead.slice(0, params.surrounding);
      const nextDocKey = afterWithLookahead[params.surrounding]?.doc_key;
      return {
        rows: [...beforeRows, match.row, ...afterRows],
        nextDocKey,
      };
    });

    const mergedWindows = mergeConversationWindows(rawWindows);
    const entries = mergedWindows.map((windowRows) =>
      windowRows.map((row) =>
        buildConversationEntry({
          row,
          matched: matchByKey.has(row.doc_key),
          candidate: matchByKey.get(row.doc_key),
          origin: params.origin,
          discordUserAliasById: params.discordUserAliasById,
        }),
      ),
    );

    return {
      key: params.key,
      source: "conversation",
      score: params.score,
      ts: params.ts,
      time: formatDiscoveryTime(params.ts),
      origin: params.origin,
      entries,
    };
  }

  private async buildFileOriginGroup(params: {
    key: string;
    source: DiscoverySource;
    filePath: string;
    topRow: IndexedDocumentRow;
    matches: readonly SearchCandidate[];
    score: number;
    ts: number;
    surrounding: number;
    origin?: DiscoveryOrigin;
    fileLinesCache: Map<string, string[]>;
  }): Promise<DiscoveryResultGroup> {
    let lines = params.fileLinesCache.get(params.filePath);
    if (!lines) {
      const raw = await Bun.file(params.filePath).text();
      lines = splitLines(
        params.source === "prompt" || params.filePath.endsWith("HEARTBEAT.md")
          ? stripFrontmatter(raw)
          : raw,
      );
      params.fileLinesCache.set(params.filePath, lines);
    }

    const windows = params.matches.flatMap((match) => {
      const startLine = Math.max(1, (match.row.start_line ?? 1) - params.surrounding);
      const endLine = Math.min(
        lines.length,
        (match.row.end_line ?? lines.length) + params.surrounding,
      );
      return {
        startLine,
        endLine,
        matchStartLine: match.row.start_line ?? startLine,
        matchEndLine: match.row.end_line ?? endLine,
      };
    });

    const mergedWindows = mergeLineWindows(windows);
    const entries = mergedWindows.map((window) => [
      buildFileRangeEntry({
        row: params.topRow,
        startLine: window.startLine,
        endLine: window.endLine,
        text: lines.slice(window.startLine - 1, window.endLine).join("\n"),
        matchRanges: window.matchRanges,
        candidate: params.matches[0],
        origin: params.origin,
      }),
    ]);

    return {
      key: params.key,
      source: params.source,
      score: params.score,
      ts: params.ts,
      time: formatDiscoveryTime(params.ts),
      origin: params.origin,
      entries,
    };
  }

  private async buildOriginGroups(params: {
    candidates: readonly SearchCandidate[];
    surrounding: number;
    orderBy: DiscoveryOrderBy;
    direction: DiscoveryDirection;
    limit: number;
    cfg: CoreConfig | null;
  }): Promise<DiscoveryResultGroup[]> {
    const byOrigin = new Map<string, SearchCandidate[]>();
    for (const candidate of params.candidates) {
      const key =
        candidate.row.source === "conversation"
          ? `origin:session:${candidate.row.platform ?? "unknown"}:${candidate.row.session_id ?? "unknown"}`
          : `origin:file:${candidate.row.file_path ?? candidate.row.doc_key}`;
      const arr = byOrigin.get(key);
      if (arr) arr.push(candidate);
      else byOrigin.set(key, [candidate]);
    }

    const rankedOrigins: Array<{
      key: string;
      source: DiscoverySource;
      score: number;
      ts: number;
      matches: SearchCandidate[];
    }> = [];

    for (const [key, matches] of byOrigin) {
      const top = matches[0]!;
      const isValidConversation =
        top.row.source === "conversation" && Boolean(top.row.platform && top.row.session_id);
      const isValidFile = !isValidConversation && Boolean(top.row.file_path);
      if (!isValidConversation && !isValidFile) continue;

      let maxScore = -Infinity;
      let maxTs = -Infinity;
      for (const match of matches) {
        if (match.score > maxScore) maxScore = match.score;
        if (match.row.ts > maxTs) maxTs = match.row.ts;
      }

      rankedOrigins.push({
        key,
        source: isValidConversation ? "conversation" : top.row.source,
        score: maxScore,
        ts: maxTs,
        matches,
      });
    }

    rankedOrigins.sort((left, right) =>
      compareGroups(
        { key: left.key, source: left.source, score: left.score, ts: left.ts, entries: [] },
        { key: right.key, source: right.source, score: right.score, ts: right.ts, entries: [] },
        params.orderBy,
        params.direction,
      ),
    );

    const selectedOrigins = rankedOrigins.slice(0, params.limit);
    const groups: DiscoveryResultGroup[] = [];
    const fileLinesCache = new Map<string, string[]>();
    const discordUserAliasById = buildDiscordUserAliasById(params.cfg);

    for (const ranked of selectedOrigins) {
      const { key, matches, score, ts } = ranked;
      const top = matches[0]!;
      const origin = buildOriginFromRow(top.row, params.cfg);
      if (top.row.source === "conversation" && top.row.platform && top.row.session_id) {
        groups.push(
          this.buildConversationOriginGroup({
            key,
            platform: top.row.platform,
            sessionId: top.row.session_id,
            matches,
            score,
            ts,
            surrounding: params.surrounding,
            origin,
            discordUserAliasById,
          }),
        );
        continue;
      }

      if (top.row.file_path) {
        groups.push(
          await this.buildFileOriginGroup({
            key,
            source: top.row.source,
            filePath: top.row.file_path,
            topRow: top.row,
            matches,
            score,
            ts,
            surrounding: params.surrounding,
            origin,
            fileLinesCache,
          }),
        );
      }
    }

    return groups;
  }

  private buildSourceGroups(params: {
    candidates: readonly SearchCandidate[];
    cfg: CoreConfig | null;
  }): DiscoveryResultGroup[] {
    const bySource = new Map<DiscoverySource, SearchCandidate[]>();
    const discordUserAliasById = buildDiscordUserAliasById(params.cfg);
    for (const candidate of params.candidates) {
      const arr = bySource.get(candidate.row.source);
      if (arr) arr.push(candidate);
      else bySource.set(candidate.row.source, [candidate]);
    }

    const groups: DiscoveryResultGroup[] = [];
    for (const [source, candidates] of bySource) {
      const entries: DiscoveryResultEntry[][] = candidates.map((candidate) => {
        const origin = buildOriginFromRow(candidate.row, params.cfg);
        if (candidate.row.source === "conversation") {
          return [
            buildConversationEntry({
              row: candidate.row,
              matched: true,
              candidate,
              origin,
              discordUserAliasById,
            }),
          ];
        }

        return [
          buildFileRangeEntry({
            row: candidate.row,
            startLine: candidate.row.start_line ?? 1,
            endLine: candidate.row.end_line ?? 1,
            text: candidate.row.text,
            matchRanges: [
              {
                startLine: candidate.row.start_line ?? 1,
                endLine: candidate.row.end_line ?? 1,
              },
            ],
            candidate,
            origin,
          }),
        ];
      });

      groups.push({
        key: `source:${source}`,
        source,
        score: Math.max(...candidates.map((candidate) => candidate.score)),
        ts: Math.max(...candidates.map((candidate) => candidate.row.ts)),
        time: formatDiscoveryTime(Math.max(...candidates.map((candidate) => candidate.row.ts))),
        entries,
      });
    }
    return groups;
  }

  async searchResult(
    input: DiscoverySearchInput,
  ): Promise<ResultType<DiscoverySearchResult, DiscoverySearchError>> {
    const pending = this.searchOperation(input);
    const searched = await Result.tryPromise({
      try: () => pending,
      catch: (cause) => captureError(cause, "Discovery search failed"),
    });
    const outcome = searched.match<
      | { readonly kind: "success"; readonly value: DiscoverySearchResult }
      | { readonly kind: "failure"; readonly cause: Error }
    >({
      ok: (value) => ({ kind: "success", value }),
      err: ({ cause }) => ({ kind: "failure", cause }),
    });
    if (outcome.kind === "success") return Result.ok(outcome.value);
    if (isPanic(outcome.cause)) {
      await pending;
      return Result.err(
        new DiscoverySearchOperationError({
          cause: opaqueErrorCause(outcome.cause, "Opaque discovery search failure"),
          message: "Discovery search failed",
        }),
      );
    }
    if (DiscoverySearchInputError.is(outcome.cause)) return Result.err(outcome.cause);
    return Result.err(
      new DiscoverySearchOperationError({
        cause: opaqueErrorCause(outcome.cause, "Opaque discovery search failure"),
        message: "Discovery search failed",
      }),
    );
  }

  async search(input: DiscoverySearchInput): Promise<DiscoverySearchResult> {
    return adaptDiscoverySearchResultToHost(await this.searchResult(input));
  }

  private async searchDocuments(params: DocumentSearch): Promise<IndexedDocumentRow[]> {
    if (params.query.ftsQuery !== null) return this.store.searchDocuments(params);

    // Without a word for the index, every text is read.
    const rows: IndexedDocumentRow[] = [];
    const lastRowid = this.store.lastDocumentRowid();
    for (let after = 0; after < lastRowid; after += TEXT_SCAN_PAGE_ROWS) {
      const rowids = { after, upTo: after + TEXT_SCAN_PAGE_ROWS };
      rows.push(...this.store.searchDocuments({ ...params, rowids }));
      await letOtherWorkRun();
    }
    return rows
      .sort((left, right) => right.ts - left.ts || compareBinaryUtf8(left.doc_key, right.doc_key))
      .slice(0, params.limit);
  }

  private async searchOperation(input: DiscoverySearchInput): Promise<DiscoverySearchResult> {
    const parsedQuery = parseTextSearchQuery(input.query);
    const query = adaptDiscoverySearchInputResultToHost(
      parsedQuery
        ? Result.ok(parsedQuery)
        : Result.err(
            new DiscoverySearchInputError({
              field: "query",
              message: "query must not be empty",
            }),
          ),
    );

    const sources = [
      ...new Set(input.sources ?? (["conversation", "prompt", "heartbeat"] as const)),
    ];
    const orderBy = input.orderBy ?? "relevance";
    const direction = input.direction ?? "desc";
    const groupBy = input.groupBy ?? "origin";
    const surrounding = clampNonNegativeInt(input.surrounding, 1, DISCOVERY_SURROUNDING_MAX);
    const limit = clampPositiveInt(input.limit, 10, DISCOVERY_LIMIT_MAX);
    const verbose = input.verbose ?? false;
    adaptDiscoverySearchInputResultToHost(resolveTimeWindow(input, Date.now()));
    const candidateLimit = Math.min(500, Math.max(limit * 8, 50));

    await this.syncAllSources();
    const nowMs = Date.now();
    const window = adaptDiscoverySearchInputResultToHost(resolveTimeWindow(input, nowMs));
    const cfg = await this.getConfig();

    const rows = await this.searchDocuments({
      query,
      sources,
      limit: candidateLimit,
      platform: input.platform,
      sessionId: input.sessionId,
      authorId: input.authorId,
      window,
    });

    const candidates = rows
      .map((row, index) => {
        const scoreParts = buildCandidateScore({ row, rank: index + 1, nowMs });
        return {
          row,
          ...scoreParts,
        } satisfies SearchCandidate;
      })
      .sort((left, right) => compareCandidates(left, right, orderBy, direction));

    let groups: DiscoveryResultGroup[];
    switch (groupBy) {
      case "origin":
        groups = await this.buildOriginGroups({
          candidates,
          surrounding,
          orderBy,
          direction,
          limit,
          cfg,
        });
        break;
      case "source":
        groups = this.buildSourceGroups({ candidates, cfg });
        break;
      case "none": {
        const discordUserAliasById = buildDiscordUserAliasById(cfg);
        groups = candidates.slice(0, limit).map((candidate) => ({
          key: `hit:${candidate.row.doc_key}`,
          source: candidate.row.source,
          score: candidate.score,
          ts: candidate.row.ts,
          time: formatDiscoveryTime(candidate.row.ts),
          origin: buildOriginFromRow(candidate.row, cfg),
          entries:
            candidate.row.source === "conversation"
              ? [
                  [
                    buildConversationEntry({
                      row: candidate.row,
                      matched: true,
                      candidate,
                      origin: buildOriginFromRow(candidate.row, cfg),
                      discordUserAliasById,
                    }),
                  ],
                ]
              : [
                  [
                    buildFileRangeEntry({
                      row: candidate.row,
                      startLine: candidate.row.start_line ?? 1,
                      endLine: candidate.row.end_line ?? 1,
                      text: candidate.row.text,
                      matchRanges: [
                        {
                          startLine: candidate.row.start_line ?? 1,
                          endLine: candidate.row.end_line ?? 1,
                        },
                      ],
                      candidate,
                      origin: buildOriginFromRow(candidate.row, cfg),
                    }),
                  ],
                ],
        }));
        break;
      }
    }

    const limitedGroups =
      groupBy === "none" || groupBy === "origin"
        ? groups
        : [...groups]
            .sort((left, right) => compareGroups(left, right, orderBy, direction))
            .slice(0, limit);

    return {
      meta: {
        query: input.query,
        sources,
        orderBy,
        direction,
        groupBy,
        surrounding,
        limit,
        verbose,
        platform: input.platform,
        sessionId: input.sessionId,
        authorId: input.authorId,
        window:
          window === undefined
            ? undefined
            : {
                startTime: formatDiscoveryTime(window.startTs) ?? String(window.startTs),
                endTime: formatDiscoveryTime(window.endTs) ?? String(window.endTs),
                ...(verbose ? { startTs: window.startTs, endTs: window.endTs } : {}),
              },
      },
      groups: limitedGroups.map((group) => stripVerboseGroup(group, verbose)),
    };
  }
}
