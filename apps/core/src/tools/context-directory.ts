import type { CoreConfig } from "@stanley2058/lilac-utils";
import { Panic, Result, TaggedError, type Result as ResultType } from "better-result";

import type { ConversationThreadToolService } from "../conversation/thread-service";
import type { DiscoveryService } from "../discovery/discovery-service";
import type { SurfaceAdapter } from "../surface/adapter";
import {
  bestEffortAliasForDiscordChannelId,
  resolveGuildIdForChannel,
  shouldAllowDiscordChannel,
} from "../surface/discord/discord-tool-targets";
import type { NativeSearchService } from "../surface/native/search";
import { parseRequestId } from "../surface/bridge/request-ids";
import { formatThreadRef } from "../surface/thread-ref";
import { preserveToolPanic } from "./tool-result-adapters";

/**
 * Sources return their best candidates before this module drops hidden channels, repeats, and
 * extra matches from one thread, so each source is asked for as many candidates as it allows.
 */
const TOPIC_CANDIDATES = 50;
const NATIVE_MESSAGE_CANDIDATES = 500;
const DISCORD_CHANNEL_CANDIDATES = 100;
/**
 * Leaves room for other threads when one thread matches on hundreds of messages. A cap also makes
 * the search prefer messages whose own text matches over ones that match by thread title.
 */
const NATIVE_CANDIDATES_PER_THREAD = 50;
const MATCHES_PER_THREAD = 3;

class ContextDirectoryFailed extends TaggedError("ContextDirectoryFailed")<{
  readonly message: string;
}> {}

/** The surfaces whose threads `context` can list and search. */
export type DirectoryClient = "native" | "discord";

/** What `context` uses to find threads and messages. */
export type ContextDirectoryPorts = {
  readonly native?: Pick<
    NativeSearchService,
    "linkedDiscordIds" | "threads" | "canRead" | "memoryMessages" | "userMessages"
  >;
  readonly conversationThreads?: Pick<ConversationThreadToolService, "search">;
  readonly discovery?: Pick<DiscoveryService, "searchResult">;
  readonly discordAdapter?: () => SurfaceAdapter | undefined;
  /** The current config, so allowlist changes apply to a run already in progress. */
  readonly getConfig?: () => Promise<CoreConfig>;
};

export type ThreadRow = {
  readonly kind: "thread";
  readonly ref: string;
  readonly title: string;
  readonly updatedAt?: string;
  readonly active?: boolean;
};

/** One place that matched a search. `context` opens `ref` around it. */
type SearchRow = {
  readonly ref: string;
  readonly title: string;
  readonly snippet: string;
  readonly time?: string;
  /** `topic` matched a summary of the conversation, `text` the words of a message. */
  readonly matchedBy: "topic" | "text";
};

type ThreadPage = { readonly items: ThreadRow[]; readonly before?: string };

function failed(message: string) {
  return new ContextDirectoryFailed({ message });
}

function isoTime(ms: number | undefined): string | undefined {
  return ms ? new Date(ms).toISOString() : undefined;
}

/** A keyset cursor `<ms>_<id>` for lists ordered newest first. */
export function parseTimeCursor(
  cursor: string | undefined,
): ResultType<{ time: number; id: string } | undefined, ContextDirectoryFailed> {
  if (cursor === undefined) return Result.ok(undefined);
  const separator = cursor.indexOf("_");
  const time = Number(cursor.slice(0, separator));
  if (separator <= 0 || !Number.isSafeInteger(time) || time < 0)
    return Result.err(failed("Cursor is not from this list"));
  return Result.ok({ time, id: cursor.slice(separator + 1) });
}

function allowedDiscordChannel(config: CoreConfig, channelId: string, guildId?: string | null) {
  return shouldAllowDiscordChannel({ cfg: config, channelId, guildId }).match({
    ok: (allowed) => allowed,
    err: () => false,
  });
}

/** Orders ids the way the cursor compares them, so a page boundary neither skips nor repeats. */
function newerIdFirst(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? 1 : -1;
}

/** Lists the allowlisted Discord channels and threads, most recently active first. */
export async function listDiscordThreads(input: {
  readonly adapter: SurfaceAdapter;
  readonly config: CoreConfig;
  readonly limit: number;
  readonly cursor?: string;
}): Promise<ResultType<ThreadPage, ContextDirectoryFailed>> {
  return Result.gen(async function* () {
    const after = yield* parseTimeCursor(input.cursor);
    const sessions = yield* Result.await(
      input.adapter
        .listSessions({ limit: Number.MAX_SAFE_INTEGER })
        .then((listed) => listed.mapError((error) => failed(error.message))),
    );
    const stored = sessions.flatMap((session) => {
      const ref = session.ref;
      if (ref.platform !== "discord") return [];
      if (!allowedDiscordChannel(input.config, ref.channelId, ref.guildId)) return [];
      const title = session.title ?? ref.channelId;
      return [{ id: ref.channelId, title, time: session.updatedAt ?? 0 }];
    });
    // An allowlisted channel Core has not seen yet has no stored session but can still be read.
    const seen = new Set(stored.map((row) => row.id));
    const unseen = [...new Set(input.config.surface.discord?.allowedChannelIds ?? [])]
      .filter((id) => !seen.has(id))
      .map((id) => {
        const alias = bestEffortAliasForDiscordChannelId({ channelId: id, cfg: input.config });
        return { id, title: alias ? `#${alias}` : id, time: 0 };
      });
    const rows = [...stored, ...unseen]
      .sort((left, right) => right.time - left.time || newerIdFirst(left.id, right.id))
      .filter(
        (row) => !after || row.time < after.time || (row.time === after.time && row.id < after.id),
      );
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return Result.ok({
      items: page.map(({ id, title, time }) => ({
        kind: "thread" as const,
        ref: formatThreadRef("discord", id),
        title,
        ...(time ? { updatedAt: isoTime(time) } : {}),
      })),
      ...(last && rows.length > page.length ? { before: `${last.time}_${last.id}` } : {}),
    });
  });
}

/** Whose native threads a text search covers: everything memory holds, or one user's own access. */
export type NativeReader = { readonly kind: "memory" } | { readonly kind: "user"; id: string };

export type ContextSearchInput = {
  readonly ports: ContextDirectoryPorts;
  readonly config: CoreConfig;
  readonly query: string;
  /** Search only this thread or channel, by its surface id. */
  readonly within?: { readonly client: DirectoryClient; readonly id: string };
  /** Search only this surface. */
  readonly client?: DirectoryClient;
  /** Include matches on what conversations were about, from the memory index. */
  readonly topics: boolean;
  readonly native: NativeReader | null;
  readonly discord: boolean;
  readonly since?: number;
  readonly until?: number;
  readonly limit: number;
  readonly snippetChars: number;
};

type Match = SearchRow & { readonly threadKey: string };

type Place = {
  readonly client: DirectoryClient;
  readonly threadId: string;
  readonly messageId?: string;
  readonly title: string;
  readonly text: string;
  readonly time?: string;
  readonly matchedBy: SearchRow["matchedBy"];
};

function match(place: Place): Match {
  return {
    threadKey: `${place.client}:${place.threadId}`,
    ref: formatThreadRef(place.client, place.threadId, place.messageId),
    title: place.title,
    snippet: place.text,
    ...(place.time ? { time: place.time } : {}),
    matchedBy: place.matchedBy,
  };
}

/** Where the first query word appears in the text, or -1. */
function firstMatchIndex(text: string, query: string): number {
  const lower = text.toLowerCase();
  const found = query
    .toLowerCase()
    .split(/\s+/u)
    .map((word) => (word ? lower.indexOf(word) : -1))
    .filter((index) => index >= 0);
  return found.length > 0 ? Math.min(...found) : -1;
}

/** The part of a text around its first query word, with `…` where text was left out. */
function snippetAround(text: string, query: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const lead = Math.max(0, firstMatchIndex(text, query) - Math.floor(maxChars / 3));
  const start = Math.min(lead, text.length - maxChars);
  const end = start + maxChars;
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

function surfaceOf(input: ContextSearchInput): DirectoryClient | undefined {
  return input.within?.client ?? input.client;
}

async function topicMatches(
  input: ContextSearchInput,
): Promise<ResultType<Match[], ContextDirectoryFailed>> {
  const service = input.ports.conversationThreads;
  if (!input.topics || !service) return Result.ok([]);
  const surface = surfaceOf(input);
  const searched = await Result.tryPromise({
    try: () =>
      service.search({
        query: input.query,
        limit: TOPIC_CANDIDATES,
        verbose: true,
        ...(surface ? { surface } : {}),
        ...(input.within ? { sessionId: input.within.id } : {}),
        ...(input.since === undefined ? {} : { afterTs: input.since }),
        ...(input.until === undefined ? {} : { beforeTs: input.until }),
      }),
    // A defect keeps its identity; any other rejection is an ordinary search failure.
    catch: (cause) =>
      Panic.is(cause)
        ? cause
        : failed(cause instanceof Error ? cause.message : "Conversation search failed"),
  });
  return searched
    .mapError((error) => (Panic.is(error) ? preserveToolPanic(error) : error))
    .map((result) =>
      result.results.flatMap((hit) => {
        const session = hit.session;
        if (!session) return [];
        if (
          hit.surface === "discord" &&
          !allowedDiscordChannel(input.config, session.channelId, session.guildId)
        )
          return [];
        const messageId = hit.anchors?.subjectMessageId ?? hit.anchors?.startMessageId;
        return [
          match({
            client: hit.surface,
            threadId: session.channelId,
            ...(messageId ? { messageId } : {}),
            title: hit.title,
            text: hit.brief,
            ...(hit.timeRange ? { time: hit.timeRange.end } : {}),
            matchedBy: "topic",
          }),
        ];
      }),
    );
}

function nativeTextMatches(input: ContextSearchInput): ResultType<Match[], ContextDirectoryFailed> {
  const native = input.ports.native;
  const surface = surfaceOf(input);
  if (!input.native || !native || surface === "discord") return Result.ok([]);
  const search = {
    query: input.query,
    limit: NATIVE_MESSAGE_CANDIDATES,
    ...(input.within ? { threadId: input.within.id } : {}),
    perThread: input.within ? NATIVE_MESSAGE_CANDIDATES : NATIVE_CANDIDATES_PER_THREAD,
    ...(input.since === undefined ? {} : { afterTs: input.since }),
    ...(input.until === undefined ? {} : { beforeTs: input.until }),
  };
  const found =
    input.native.kind === "memory"
      ? native.memoryMessages(search)
      : native.userMessages(input.native.id, search);
  return found
    .mapError((error) => failed(error.message))
    .map((messages) =>
      messages.map((message) => {
        // A thread whose title holds every word matches on all its messages. It is one match.
        const inText = firstMatchIndex(message.text, input.query) >= 0;
        return match({
          client: "native",
          threadId: message.threadId,
          ...(inText ? { messageId: message.messageId } : {}),
          title: message.title,
          text: inText ? message.text : message.title,
          time: new Date(message.createdAt).toISOString(),
          matchedBy: "text",
        });
      }),
    );
}

/** Whether a channel is allowlisted. Discovery records no guild, so a guild allowlist looks it up. */
async function isAllowedChannel(input: ContextSearchInput, channelId: string): Promise<boolean> {
  if (allowedDiscordChannel(input.config, channelId)) return true;
  const adapter = input.ports.discordAdapter?.();
  if (!adapter) return false;
  const guildId = await resolveGuildIdForChannel({ adapter, channelId });
  return allowedDiscordChannel(input.config, channelId, guildId);
}

function discoveryWindow(input: ContextSearchInput) {
  if (input.since === undefined && input.until === undefined) return {};
  const end = input.until ?? Date.now();
  // Discovery reads small numbers as seconds, so the end is passed as an ISO time.
  return {
    offsetTime: new Date(end).toISOString(),
    lookbackTime: Math.max(1, end - (input.since ?? 0)),
  };
}

/** A stored answer has no message id of its own; its request names the message that asked. */
function askingMessageId(requestId: string | undefined): string | undefined {
  const request = parseRequestId(requestId ?? "");
  return request?.kind === "discord_message" ? request.messageId : undefined;
}

async function discordTextMatches(
  input: ContextSearchInput,
): Promise<ResultType<Match[], ContextDirectoryFailed>> {
  const discovery = input.ports.discovery;
  if (!input.discord || !discovery || surfaceOf(input) === "native") return Result.ok([]);
  return Result.gen(async function* () {
    const found = yield* Result.await(
      discovery
        .searchResult({
          query: input.query,
          platform: "discord",
          sources: ["conversation"],
          // The limit then counts channels, so one channel's matches cannot use it up. Verbose
          // keeps the scores that order matches across channels.
          groupBy: "origin",
          verbose: true,
          surrounding: 0,
          limit: DISCORD_CHANNEL_CANDIDATES,
          ...(input.within ? { sessionId: input.within.id } : {}),
          ...discoveryWindow(input),
        })
        .then((searched) => searched.mapError((error) => failed(error.message))),
    );
    const scored: { readonly score: number; readonly match: Match }[] = [];
    for (const group of found.groups) {
      const origin = group.origin;
      if (origin?.kind !== "session") continue;
      if (!(await isAllowedChannel(input, origin.sessionId))) continue;
      for (const entry of group.entries.flat()) {
        if (entry.kind !== "message" || !entry.matched) continue;
        const messageId = entry.messageId ?? askingMessageId(entry.requestId);
        scored.push({
          score: entry.score ?? 0,
          match: match({
            client: "discord",
            threadId: origin.sessionId,
            ...(messageId ? { messageId } : {}),
            title: origin.label ?? origin.sessionId,
            text: entry.text,
            ...(entry.time ? { time: entry.time } : {}),
            matchedBy: "text",
          }),
        });
      }
    }
    return Result.ok(
      scored.sort((left, right) => right.score - left.score).map((entry) => entry.match),
    );
  });
}

/** Takes one match from each source in turn, so no source fills the results on its own. */
function interleave(sources: readonly (readonly Match[])[]): Match[] {
  const longest = Math.max(...sources.map((source) => source.length));
  const matches: Match[] = [];
  for (let index = 0; index < longest; index += 1)
    matches.push(...sources.flatMap((source) => source[index] ?? []));
  return matches;
}

/**
 * Searches conversation topics and message text. Each row is one matching place. A search of
 * several threads returns at most a few places from each.
 */
export async function searchContext(
  input: ContextSearchInput,
): Promise<ResultType<SearchRow[], ContextDirectoryFailed>> {
  return Result.gen(async function* () {
    const topics = yield* Result.await(topicMatches(input));
    const native = yield* nativeTextMatches(input);
    const discord = yield* Result.await(discordTextMatches(input));
    const perThread = input.within ? input.limit : MATCHES_PER_THREAD;
    const seen = new Set<string>();
    const counts = new Map<string, number>();
    const rows: SearchRow[] = [];
    for (const { threadKey, ...row } of interleave([topics, native, discord])) {
      if (rows.length >= input.limit) break;
      const count = counts.get(threadKey) ?? 0;
      if (seen.has(row.ref) || count >= perThread) continue;
      seen.add(row.ref);
      counts.set(threadKey, count + 1);
      rows.push({ ...row, snippet: snippetAround(row.snippet, input.query, input.snippetChars) });
    }
    return Result.ok(rows);
  });
}
