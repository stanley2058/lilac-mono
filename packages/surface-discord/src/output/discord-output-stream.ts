import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import { Buffer } from "node:buffer";
import type { AdapterPlatform } from "@stanley2058/lilac-event-bus";

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Colors,
  type Client,
  type Channel,
  Collection,
  ComponentType,
  EmbedBuilder,
  GuildPremiumTier,
  type Message,
  type MessageCreateOptions,
  MessageFlags,
  SnowflakeUtil,
} from "discord.js";

import {
  createLogger,
  createWorkingIndicatorQueue,
  formatWorkingStatus,
  redactErrorTextForLog,
} from "@stanley2058/lilac-utils";
import type { DiscordOutputPreviewDelayMs } from "@stanley2058/lilac-utils/core-config/types";
import { Panic, Result, TaggedError, type Result as ResultType } from "better-result";

import {
  AnswerMessages,
  type AnswerMessage,
} from "@stanley2058/lilac-surface-contracts/answer-messages";
import type {
  StartOutputOpts,
  SurfaceOutputPart,
  SurfaceOutputPartDisposition,
  SurfaceOutputResult,
  SurfaceOutputStream,
  SurfaceToolStatusUpdate,
} from "@stanley2058/lilac-surface-contracts/adapter";
import {
  SurfaceMessageNotFound,
  SurfacePlatformMismatch,
  SurfaceOperationPartiallyCompleted,
  SurfaceUnavailable,
  surfaceRetryAfterMs,
  type SurfaceOperation,
  type SurfaceOperationError,
  type SurfaceOperationResult,
} from "@stanley2058/lilac-surface-contracts/adapter";
import type {
  ContentOpts,
  DiscordSessionRef,
  MsgRef,
  SessionRef,
  SurfaceAttachment,
} from "@stanley2058/lilac-surface-contracts/types";
import {
  isSubagentToolDisplay,
  mergeSubagentToolStatus,
} from "@stanley2058/lilac-surface-contracts/subagent-tool-status";
import { parseRequestId } from "@stanley2058/lilac-surface-contracts/request-ids";
import type { MarkdownTableRenderOptions } from "./markdown-table-renderer";
import {
  RetryBudget,
  retryTemporary,
  type RetryClock,
} from "@stanley2058/lilac-utils/retry-temporary";

import {
  CLOSING_TAG_BUFFER,
  DiscordEmbedSyncFailed,
  endStreamingEdit,
  REPLYING_PLACEHOLDER,
  STREAMING_INDICATOR,
  createEmbedPusher,
  type EmbedEditOutcome,
  type EmbedPusher,
} from "./embed-pusher";
import { chunkMarkdownForEmbeds } from "./markdown-chunker";
import { normalizeDiscordBlockquotes } from "./discord-markdown-normalize";
import {
  renderDiscordMarkdownMath,
  type DiscordMarkdownMathRenderOptions,
  type DiscordMarkdownMathRenderPhase,
} from "./discord-markdown-math-renderer";
import { renderMarkdownTablesAsCodeBlocks } from "./markdown-table-renderer";
import { buildCancelCustomId } from "../discord-cancel";
import { EarlierMessages, idBefore } from "./earlier-messages";
import { renderDiscordTableImages } from "./discord-table-image-renderer";
import { buildDiscordTableChunks, type DiscordPlainChunk } from "./discord-table-chunks";
import { isTextSendableChannel, type SendableDiscordChannel } from "../discord-channel-guards";
import { callSyncOr } from "../discord-external-call";
import { captureDiscordSurfaceError, classifyDiscordSurfaceError } from "../discord-adapter";

const outputLogger = createLogger({ module: "surface:discord:output" });

function asDiscordMsgRef(channelId: string, messageId: string): MsgRef {
  return { platform: "discord", channelId, messageId };
}

function isDiscordSessionRef(sessionRef: SessionRef): sessionRef is SessionRef & {
  platform: "discord";
  channelId: string;
} {
  return sessionRef.platform === "discord";
}

function normalizeContent(content: ContentOpts): {
  text: string;
  attachments: SurfaceAttachment[];
} {
  return {
    text: content.text ?? "",
    attachments: content.attachments ?? [],
  };
}

export function escapeDiscordMarkdown(text: string): string {
  // Avoids cases like "**/*" being interpreted as emphasis.
  return text.replace(/([\\*_`~|>[\]()])/g, "\\$1");
}

const PROGRESS_REASONING_MAX_CHARS = 500;
const WORKING_INDICATOR_ROTATE_MIN_MS = 10_000;
const WORKING_INDICATOR_ROTATE_MAX_MS = 30_000;
const TASK_CHANGE_FORCE_ROTATE_MIN_WORD_AGE_MS = 5_000;
const PREVIEW_TEXT_TAIL_CHARS = 2000;
const DISCORD_CONTENT_MAX_CHARS = 2000;
const PROGRESS_MAX_LINES = 5;
const SUBAGENT_MODEL_MAX_CHARS = 12;
const SUBAGENT_MODEL_HEAD_CHARS = 2;
const SUBAGENT_MODEL_TAIL_CHARS = 7;
const SUBAGENT_CHILD_DISPLAY_MAX_CHARS = 48;
const SUBAGENT_CURRENT_TOOL_MAX_CHARS = 16;
const PROGRESS_LINE_MAX_CHARS = 90;

class DiscordOutputPlatformUnsupported extends TaggedError("DiscordOutputPlatformUnsupported")<{
  readonly platform: AdapterPlatform;
  readonly message: string;
}> {}

class DiscordOutputChannelUnavailable extends TaggedError("DiscordOutputChannelUnavailable")<{
  readonly message: string;
}> {}

class DiscordOutputInvariantViolation extends TaggedError("DiscordOutputInvariantViolation")<{
  readonly message: string;
}> {}

function discordOutputFailure(operation: SurfaceOperation, error: Error): SurfaceOperationError {
  if (error instanceof SurfaceUnavailable) return error;
  if (error instanceof DiscordOutputPlatformUnsupported) {
    return new SurfacePlatformMismatch({
      operation,
      refRole: "sessionRef",
      expectedPlatform: "discord",
      receivedPlatform: error.platform,
      message: error.message,
    });
  }
  if (error instanceof DiscordOutputChannelUnavailable) {
    return new SurfaceUnavailable({ platform: "discord", operation, message: error.message });
  }
  if (error instanceof DiscordEmbedSyncFailed) return discordOutputFailure(operation, error.cause);
  const classified = classifyDiscordSurfaceError(operation, error);
  if (classified) return classified;
  outputLogger.error("unexpected discord output failure", {
    operation,
    errorMessage: redactErrorTextForLog(error.message),
    stack: redactErrorTextForLog(error.stack ?? error.name),
  });
  return new SurfaceUnavailable({ platform: "discord", operation, message: error.message });
}

function discordRetryAfterMs(error: Error): number | null {
  if (error instanceof SurfaceUnavailable) return surfaceRetryAfterMs(error);
  const classified = classifyDiscordSurfaceError("finish-output", error);
  return classified && surfaceRetryAfterMs(classified);
}

async function captureDiscordOutputOperation<T>(
  operation: SurfaceOperation,
  effect: () => Promise<T>,
): Promise<SurfaceOperationResult<T>> {
  const captured = await Result.tryPromise({
    try: effect,
    catch: captureDiscordSurfaceError,
  });
  if (captured.isErr()) {
    const error = captured.error;
    if (Panic.is(error)) return adaptToolResultToHost(Result.err(error));
    return Result.err(discordOutputFailure(operation, error));
  }
  return Result.ok(captured.value);
}

function discordOutputSessionResult(
  sessionRef: SessionRef,
): ResultType<DiscordSessionRef, DiscordOutputPlatformUnsupported> {
  if (sessionRef.platform === "discord") return Result.ok(sessionRef);
  return Result.err(
    new DiscordOutputPlatformUnsupported({
      platform: sessionRef.platform,
      message: `Unsupported surface platform: ${sessionRef.platform}`,
    }),
  );
}

function finalDiscordMessageResult(
  message: Message | undefined,
): ResultType<Message, DiscordOutputInvariantViolation> {
  if (message) return Result.ok(message);
  return Result.err(
    new DiscordOutputInvariantViolation({
      message: "DiscordOutputStream produced no final messages",
    }),
  );
}

type DiscordNonceOptions = { readonly nonce: string; readonly enforceNonce: true };
type DiscordCreateOptions = DiscordNonceOptions & Pick<MessageCreateOptions, "flags">;
type DiscordPartContent = Pick<MessageCreateOptions, "content" | "embeds" | "files">;
type DiscordUpload = Pick<SurfaceAttachment, "filename" | "bytes"> & { description?: string };
type DiscordPart = Pick<MessageCreateOptions, "content" | "embeds"> & {
  files?: readonly DiscordUpload[];
};

/** For how long Discord answers a repeated nonce with the first message. */
const NONCE_LIFETIME_MS = 5 * 60_000;
/** From this length on, no two answers begin with the same text by chance. */
const LONG_TEXT_CHARS = 1_000;
/** Discord can still apply an edit for this long after the client has given up on it. */
const LATE_EDIT_LIMIT_MS = 75_000;
/** After this time discord.js sends a request again, and Discord can still take the first one later. */
const CLIENT_TIMEOUT_MS = 15_000;

function hasForgottenNonce({ createdAt }: AnswerMessage): boolean {
  return Date.now() - createdAt > NONCE_LIFETIME_MS;
}

/** A failure after which the message can exist all the same. */
function isUncertainFailure(error: Error): boolean {
  const classified = classifyDiscordSurfaceError("push-output", error);
  return !classified || surfaceRetryAfterMs(classified) !== null;
}

type DiscordOutputMode = "inline" | "preview";
type DiscordPreviewFinalOutputStyle = "embed" | "plain";
type DiscordPreviewFinalText = "flat" | "reply-chain";
const NOTIFY_PARSE_USERS = ["users"] as const;

function clampWithEllipsis(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  return `${text.slice(0, maxChars - 1)}…`;
}

export function clampReasoningDetail(
  text: string,
  maxChars = PROGRESS_REASONING_MAX_CHARS,
): string {
  if (maxChars <= 0) return "";

  const normalized = text.replace(/\r\n?/g, "\n").trim();
  return clampWithEllipsis(normalized, maxChars);
}

export function formatReasoningAsBlockquote(text: string): string {
  if (!text) return "";
  return text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

export function buildWorkingTitle(input: {
  nowMs: number;
  startedAtMs: number;
  indicator: string;
}): string {
  return formatWorkingStatus(input);
}

function isBatchToolDisplay(display: string): boolean {
  const trimmed = display.trimStart();
  // Back-compat: older displays used "[batch]".
  return trimmed.startsWith("batch") || trimmed.startsWith("[batch]");
}

function normalizeRestoredBuiltinToolDisplay(display: string): string {
  return display.replace(
    /^(?<prefix>(?:[|`]-\s+(?:[▶…✓✗]\s+)?)?)(?<name>read_file|edit_file|apply_patch)(?=$|\s|\()/u,
    (_match, prefix: string, name: string) => {
      switch (name) {
        case "read_file":
          return `${prefix}read`;
        case "edit_file":
          return `${prefix}edit`;
        case "apply_patch":
          return `${prefix}patch`;
        default:
          return `${prefix}${name}`;
      }
    },
  );
}

function normalizeToolDisplayForDiscord(display: string): string {
  if (isSubagentToolDisplay(display)) return display;
  if (isBatchToolDisplay(display)) {
    return display.split("\n").map(normalizeRestoredBuiltinToolDisplay).join("\n");
  }
  return normalizeRestoredBuiltinToolDisplay(display)
    .replace(/\s*\n+\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildToolLine(update: SurfaceToolStatusUpdate): string {
  const normalized = normalizeToolDisplayForDiscord(update.display);
  const escapedDisplay = escapeDiscordMarkdown(normalized);

  if (update.status === "start") {
    return `▶ ${escapedDisplay}`;
  }

  if (update.status === "update") {
    return `… ${escapedDisplay}`;
  }

  if (update.ok) {
    return `✓ ${escapedDisplay}`;
  }

  return `✗ ${escapedDisplay}`;
}

export type DiscordProgressEntry = {
  toolCallId: string;
  update: SurfaceToolStatusUpdate;
  updatedSeq: number;
};

type ParsedSubagentChild = {
  icon: ">" | "+" | "x";
  display: string;
};

type ParsedSubagentDisplay = {
  profile: string;
  model?: string;
  effort?: string;
  done?: number;
  total?: number;
  state?: string;
  children: ParsedSubagentChild[];
};

const SUBAGENT_STATES = new Set([
  "starting",
  "queued",
  "running",
  "blocked",
  "resolved",
  "failed",
  "cancelled",
  "timeout",
]);

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "no",
  minimal: "mi",
  low: "lo",
  medium: "md",
  high: "hi",
  xhigh: "xh",
};

function truncateMiddle(
  input: string,
  maxChars: number,
  headChars: number,
  tailChars: number,
): string {
  if (input.length <= maxChars) return input;
  return `${input.slice(0, headChars)}...${input.slice(-tailChars)}`;
}

function parseSubagentDisplay(display: string): ParsedSubagentDisplay | null {
  const [rawHeader = "", ...rawChildren] = display.trim().split("\n");
  const header = rawHeader.trim();
  const delegateMatch = /^subagent_delegate\s+\((explore|general|self)\)/u.exec(header);
  if (delegateMatch?.[1]) {
    return { profile: delegateMatch[1], state: "starting", children: [] };
  }
  const match = /^(?:subagent|\[subagent\])\s*\((.*)\)$/u.exec(header);
  if (!match) return null;

  const segments = (match[1] ?? "")
    .split(";")
    .map((segment) => segment.trim())
    .filter(Boolean);
  const profile = segments.shift() ?? "agent";
  let model: string | undefined;
  let effort: string | undefined;
  let done: number | undefined;
  let total: number | undefined;
  let state: string | undefined;

  for (const segment of segments) {
    const countMatch = /^(\d+)\/(\d+)(?:\s+done)?$/u.exec(segment);
    if (countMatch) {
      done = Number(countMatch[1]);
      total = Number(countMatch[2]);
      continue;
    }
    if (SUBAGENT_STATES.has(segment)) {
      state = segment;
      continue;
    }
    if (!model && !state) {
      const modelMatch = /^(.*?)(?:\s+\[([^\]]+)\])?$/u.exec(segment);
      const candidate = modelMatch?.[1]?.trim();
      if (candidate) {
        model = candidate;
        effort = modelMatch?.[2]?.trim() || undefined;
      }
    }
  }

  const children = rawChildren.flatMap((line): ParsedSubagentChild[] => {
    const childMatch = /^(?:\|-|`-)\s+([>+x])\s+(.+)$/u.exec(line.trim());
    if (!childMatch) return [];
    const icon = childMatch[1];
    const childDisplay = childMatch[2]?.trim();
    if ((icon !== ">" && icon !== "+" && icon !== "x") || !childDisplay) return [];
    return [{ icon, display: childDisplay }];
  });

  return {
    profile,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(done !== undefined ? { done } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(state ? { state } : {}),
    children,
  };
}

function statusIcon(update: SurfaceToolStatusUpdate): "▶" | "…" | "✓" | "✗" {
  if (update.status === "start") return "▶";
  if (update.status === "update") return "…";
  return update.ok ? "✓" : "✗";
}

function currentToolName(parsed: ParsedSubagentDisplay): string | null {
  const child = [...parsed.children].reverse().find((candidate) => candidate.icon === ">") ?? null;
  if (!child) return null;
  const display = normalizeRestoredBuiltinToolDisplay(child.display);
  const bracketed = /^\[([^\]]+)\]/u.exec(display)?.[1];
  const tool = bracketed ?? display.split(/[\s(]/u, 1)[0];
  if (!tool) return null;
  return clampWithEllipsis(tool, SUBAGENT_CURRENT_TOOL_MAX_CHARS);
}

function buildSubagentHeader(
  entry: DiscordProgressEntry,
  parsed: ParsedSubagentDisplay | null,
  includeCurrentTool: boolean,
): string {
  if (!parsed) return `${statusIcon(entry.update)} agent (starting)`;

  const details: string[] = [];
  if (parsed.model) {
    const model = truncateMiddle(
      parsed.model,
      SUBAGENT_MODEL_MAX_CHARS,
      SUBAGENT_MODEL_HEAD_CHARS,
      SUBAGENT_MODEL_TAIL_CHARS,
    );
    const effort = parsed.effort ? EFFORT_LABELS[parsed.effort] : undefined;
    details.push(`${model}${effort ? ` [${effort}]` : ""}`);
  }
  if (parsed.done !== undefined && parsed.total !== undefined) {
    details.push(`${parsed.done}/${parsed.total}`);
  } else if (parsed.state) {
    details.push(
      parsed.state === "running" || parsed.state === "queued" ? "starting" : parsed.state,
    );
  }
  if (includeCurrentTool) {
    const currentTool = currentToolName(parsed);
    if (currentTool) details.push(currentTool);
  }
  if (details.length === 0) details.push("starting");

  return `${statusIcon(entry.update)} ${escapeDiscordMarkdown(
    `${parsed.profile} (${details.join("; ")})`,
  )}`;
}

function buildSubagentChildLines(parsed: ParsedSubagentDisplay, maxChildren: number): string[] {
  const children = parsed.children.slice(-maxChildren);
  return children.map((child, index) => {
    const branch = index === children.length - 1 ? "`-" : "|-";
    const display = clampWithEllipsis(
      normalizeRestoredBuiltinToolDisplay(child.display).replace(/\s+/gu, " ").trim(),
      SUBAGENT_CHILD_DISPLAY_MAX_CHARS,
    );
    return escapeDiscordMarkdown(`${branch} ${child.icon} ${display}`);
  });
}

export function buildDiscordProgressLines(input: {
  tools: readonly DiscordProgressEntry[];
  subagents: readonly DiscordProgressEntry[];
}): string[] {
  const rankedSubagents = input.subagents
    .filter((entry) => entry.update.status !== "end")
    .sort((a, b) => b.updatedSeq - a.updatedSeq);
  const visibleSubagents = rankedSubagents.slice(0, 3);
  const overflow = Math.max(0, rankedSubagents.length - visibleSubagents.length);
  const agentLines: string[] = [];

  if (rankedSubagents.length === 1) {
    const entry = visibleSubagents[0];
    if (entry) {
      const parsed = parseSubagentDisplay(entry.update.display);
      agentLines.push(buildSubagentHeader(entry, parsed, false));
      if (entry.update.status !== "end" && parsed) {
        agentLines.push(...buildSubagentChildLines(parsed, 2));
      }
    }
  } else if (rankedSubagents.length === 2) {
    for (const entry of visibleSubagents) {
      const parsed = parseSubagentDisplay(entry.update.display);
      agentLines.push(buildSubagentHeader(entry, parsed, false));
      if (entry.update.status !== "end" && parsed) {
        agentLines.push(...buildSubagentChildLines(parsed, 1));
      }
    }
  } else {
    for (const entry of visibleSubagents) {
      const parsed = parseSubagentDisplay(entry.update.display);
      agentLines.push(buildSubagentHeader(entry, parsed, true));
    }
  }

  if (overflow > 0 && agentLines.length > 0) {
    const lastIndex = agentLines.length - 1;
    agentLines[lastIndex] = `${agentLines[lastIndex]} · +${overflow} more`;
  }

  let remainingToolLines = Math.max(0, PROGRESS_MAX_LINES - agentLines.length);
  const toolChunks: string[][] = [];
  const historyByRecency = [
    ...input.tools.map((entry) => ({
      entry,
      rows: buildToolLine(entry.update).split("\n"),
    })),
    ...input.subagents
      .filter((entry) => entry.update.status === "end")
      .map((entry) => ({
        entry,
        rows: [buildSubagentHeader(entry, parseSubagentDisplay(entry.update.display), false)],
      })),
  ].sort((a, b) => b.entry.updatedSeq - a.entry.updatedSeq);
  for (const { rows } of historyByRecency) {
    if (remainingToolLines === 0) break;
    let selectedRows = rows;
    if (rows.length > remainingToolLines) {
      selectedRows =
        remainingToolLines === 1
          ? rows.slice(0, 1)
          : [rows[0]!, ...rows.slice(-(remainingToolLines - 1))];
    }
    toolChunks.unshift(selectedRows);
    remainingToolLines -= selectedRows.length;
  }

  return [...toolChunks.flat(), ...agentLines]
    .slice(-PROGRESS_MAX_LINES)
    .map((line) => clampWithEllipsis(line, PROGRESS_LINE_MAX_CHARS));
}

export function toPreviewTail(
  text: string,
  maxChars = PREVIEW_TEXT_TAIL_CHARS,
  preferCompleteBlock = false,
): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return "...".slice(0, maxChars);

  const tailLength = maxChars - 3;
  const rawStart = text.length - tailLength;
  if (!preferCompleteBlock) return `...${text.slice(rawStart)}`;

  const completeBlockStart = text.indexOf("\n\n", rawStart);
  if (completeBlockStart >= 0) {
    const completeBlocks = text.slice(completeBlockStart + 2);
    if (completeBlocks.length > 0 && completeBlocks.length <= tailLength) {
      return `...${completeBlocks}`;
    }
  }

  return `...${text.slice(rawStart)}`;
}

export function buildOutputAllowedMentions(input: {
  notificationsEnabled: boolean;
  previewMode: boolean;
  isReply: boolean;
  isFinalLane: boolean;
}): MessageCreateOptions["allowedMentions"] {
  if (!input.notificationsEnabled) {
    return { parse: [], repliedUser: false };
  }

  // In preview mode, transient messages are deleted; avoid notifying from them.
  if (input.previewMode && !input.isFinalLane) {
    return { parse: [], repliedUser: false };
  }

  return {
    parse: [...NOTIFY_PARSE_USERS],
    repliedUser: input.isReply,
  };
}

function buildFinalStatsFieldValue(line: string): string {
  const wrapped = line.startsWith("*") && line.endsWith("*") ? line : `*${line}*`;
  const maxLength = 1024;
  const overflow = "...*";
  if (wrapped.length <= maxLength) return wrapped;
  return wrapped.slice(0, maxLength - overflow.length) + overflow;
}

const DISCORD_MAX_FILES_PER_MESSAGE = 10;
const MIB = 1024 * 1024;
const DISCORD_DEFAULT_FILE_LIMIT_BYTES = 20 * MIB;
const DISCORD_REQUEST_LIMIT_BYTES = 25 * MIB;
// The JSON payload and multipart framing share the request limit with the files.
const DISCORD_REQUEST_FILE_BUDGET_BYTES = DISCORD_REQUEST_LIMIT_BYTES - MIB;

/** Discord raises the per-file upload limit for boosted guilds; DMs keep the default. */
function discordFileLimitBytes(channel: Channel): number {
  const tier = "guild" in channel ? channel.guild?.premiumTier : undefined;
  switch (tier) {
    case GuildPremiumTier.Tier2:
      return 50 * MIB;
    case GuildPremiumTier.Tier3:
      return 100 * MIB;
    default:
      return DISCORD_DEFAULT_FILE_LIMIT_BYTES;
  }
}

type AttachmentBatch = {
  batch: DiscordUpload[];
  rest: DiscordUpload[];
  skipped: DiscordUpload[];
};

/**
 * A single file over the request budget but within the per-file limit still goes alone, because
 * boosted guilds accept files larger than the budget.
 */
function takeAttachmentBatch(
  attachments: readonly DiscordUpload[],
  maxFiles: number,
  fileLimitBytes: number,
): AttachmentBatch {
  const batch: DiscordUpload[] = [];
  const skipped: DiscordUpload[] = [];
  let bytes = 0;
  let index = 0;
  for (; index < attachments.length; index++) {
    const attachment = attachments[index]!;
    const size = attachment.bytes.byteLength;
    if (size > fileLimitBytes) {
      skipped.push(attachment);
      continue;
    }
    if (batch.length >= maxFiles) break;
    if (batch.length > 0 && bytes + size > DISCORD_REQUEST_FILE_BUDGET_BYTES) break;
    batch.push(attachment);
    bytes += size;
  }
  return { batch, rest: attachments.slice(index), skipped };
}

function formatMib(bytes: number): string {
  return `${(bytes / MIB).toFixed(1).replace(/\.0$/, "")} MiB`;
}

function skippedAttachmentNotice(
  skipped: readonly DiscordUpload[],
  fileLimitBytes: number,
): string {
  const lines = skipped.map(
    (attachment) =>
      `Skipped attachment \`${attachment.filename.replaceAll("`", "")}\` (${formatMib(
        attachment.bytes.byteLength,
      )}): over the ${formatMib(fileLimitBytes)} Discord upload limit for this channel.`,
  );
  const notice = lines.join("\n");
  if (notice.length <= DISCORD_CONTENT_MAX_CHARS) return notice;
  return `${notice.slice(0, DISCORD_CONTENT_MAX_CHARS - 1)}…`;
}

async function fetchTextChannelResult(
  client: Client,
  channelId: string,
): Promise<ResultType<Channel & SendableDiscordChannel, DiscordOutputChannelUnavailable>> {
  const ch = await client.channels.fetch(channelId);
  if (!isTextSendableChannel(ch)) {
    return Result.err(
      new DiscordOutputChannelUnavailable({
        message: `Discord channel not found or not text-based: ${channelId}`,
      }),
    );
  }
  return Result.ok(ch);
}

function toDiscordFiles(attachments: readonly DiscordUpload[]): MessageCreateOptions["files"] {
  if (attachments.length === 0) return undefined;

  // Discord infers the mime-type from the filename; passing `contentType` is not part of the public
  // type.
  return attachments.map((a) => ({
    attachment: Buffer.from(a.bytes),
    name: a.filename,
    ...(a.description ? { description: a.description } : {}),
  }));
}

async function editMessage(
  msg: Message,
  options: Parameters<Message["edit"]>[0],
): Promise<EmbedEditOutcome> {
  const edited = await Result.tryPromise({
    try: () => msg.edit(options),
    catch: captureDiscordSurfaceError,
  });
  return edited.match<EmbedEditOutcome>({
    ok: () => ({ kind: "edited" }),
    err: (cause) => {
      if (Panic.is(cause)) return adaptToolResultToHost(Result.err(cause));
      if (classifyDiscordSurfaceError("edit-message", cause) instanceof SurfaceMessageNotFound) {
        return { kind: "not-found" };
      }
      return { kind: "failed", cause };
    },
  });
}

async function captureDiscordCall<T>(call: () => Promise<T>): Promise<ResultType<T, Error>> {
  const captured = await Result.tryPromise({ try: call, catch: captureDiscordSurfaceError });
  if (captured.isErr()) {
    const cause = captured.error;
    if (Panic.is(cause)) return adaptToolResultToHost(Result.err(cause));
    return Result.err(cause);
  }
  return Result.ok(captured.value);
}

function showsText(message: Message, { content, embeds = [] }: DiscordPart): boolean {
  const descriptions = embeds.map((embed) =>
    embed instanceof EmbedBuilder ? (embed.data.description ?? "") : "",
  );
  return (
    (message.content ?? "").trim() === (content ?? "").trim() &&
    descriptions.every(
      (description, index) =>
        (message.embeds?.[index]?.description ?? "").trim() === description.trim(),
    )
  );
}

function shownText(message: Message): string {
  return (message.embeds?.[0]?.description ?? message.content ?? "").trim();
}

/** A long answer continues in further messages, so its first one shows only the beginning. */
function beginsText(message: Message, text: string): boolean {
  const shown = shownText(message);
  return shown === text || (shown.length >= LONG_TEXT_CHARS && text.startsWith(shown));
}

/** Discord leaves the reference out when the message was gone by then. */
function mayReplyTo({ reference }: Message, messageId: string | undefined): boolean {
  return !reference || reference.messageId === messageId;
}

/** Discord and Markdown change punctuation in text and file names. */
function lettersOf(text: string | null | undefined): string {
  return (text ?? "").replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
}

function missingFiles(
  message: Message,
  files: readonly DiscordUpload[],
  counted?: Set<string>,
): DiscordUpload[] {
  const attached = [...message.attachments.values()].filter(({ id }) => !counted?.has(id));
  return files.filter(({ filename }) => {
    const index = attached.findIndex(({ name }) => name === filename);
    if (index < 0) return true;
    counted?.add(attached[index]!.id);
    attached.splice(index, 1);
    return false;
  });
}

function showsContent(message: Message, content: DiscordPart, mayLackFiles = false): boolean {
  if (!showsText(message, content)) return false;
  const files = content.files ?? [];
  if (mayLackFiles) return missingFiles(message, files).length === 0;
  const names = [...message.attachments.values()].map(({ name }) => lettersOf(name));
  return (
    names.length === files.length && files.every((file, i) => names[i] === lettersOf(file.filename))
  );
}

/** A message that shows the answer while it is written, and offers to cancel it. */
function isLivePart(part: string): boolean {
  return part.startsWith("preview:") || part.startsWith("text:");
}

/** Whether a user can take the message for an answer that is done, and not for a preview. */
function isDone(message: Message): boolean {
  return message.components.length === 0 && !message.flags.has(MessageFlags.SuppressNotifications);
}

function offersToCancel(message: Message, cancelCustomId: string): boolean {
  return message.components.some(
    (row) =>
      row.type === ComponentType.ActionRow &&
      row.components.some(({ customId }) => customId === cancelCustomId),
  );
}

function scheduleUnrefTimeout(callback: () => void, delayMs: number): () => void {
  const timeout = setTimeout(callback, delayMs);
  timeout.unref();
  return () => clearTimeout(timeout);
}

/** The time of the message that asked for the output, so that time in the queue counts too. */
function requestMessageSentAtMs(requestId: string | undefined): number | null {
  const parsed = requestId ? parseRequestId(requestId) : null;
  // A job wake names the message that started the job, which can be hours old.
  if (parsed?.kind !== "discord_message" || parsed.wakeId) return null;
  if (!/^\d+$/u.test(parsed.messageId)) return null;
  return SnowflakeUtil.timestampFrom(parsed.messageId);
}

export class DiscordOutputStream implements SurfaceOutputStream {
  private readonly created: MsgRef[] = [];
  private readonly messages: AnswerMessages;
  private readonly lane: number;
  readonly postsWholeText: boolean;
  /** The parts of the finished answer. */
  private readonly postedParts = new Set<string>();
  /** By message, until when an edit without an answer can still change it. */
  private readonly uncertainEdits = new Map<string, { until: number; progress: boolean }>();
  private readonly toolLines: DiscordProgressEntry[] = [];
  private readonly subagentLines: DiscordProgressEntry[] = [];
  private progressUpdateSeq = 0;
  private readonly requestStartedAtMs: number;
  private readonly workingIndicators: readonly string[];
  private readonly workingIndicatorQueue: string[];
  private statsForNerdsLine: string | null = null;
  private hasReasoningStatus = false;
  private reasoningDetailText = "";
  private activeWorkingIndicator = "";
  private activeWorkingIndicatorSetAtMs = 0;
  private nextWorkingIndicatorRotateAtMs = 0;
  private latestTaskProgressKey: string | null = null;
  private pendingTaskDrivenIndicatorChange = false;

  private textAcc = "";
  private previewTextAcc = "";
  private pendingAttachments: DiscordUpload[] = [];
  private readonly countedAttachments = new Set<string>();
  private readonly retainedMessages = new Map<string, Message>();
  private matchedFileReply: Message | undefined;
  private readonly skippedAttachments = new Set<DiscordUpload>();
  private fileLimitBytes = DISCORD_DEFAULT_FILE_LIMIT_BYTES;

  private firstMsg: Message | null = null;
  private lastMsg: Message | null = null;
  private readonly done: { promise: Promise<void>; resolve(): void };

  private cancelCustomId: string | null = null;

  private starting: Promise<void> | null = null;
  private running: Promise<void> | null = null;
  private readonly previewClockStartMs: number;
  private hasCommentary = false;
  private previewTimer: { readonly dueAtMs: number; cancel(): void } | null = null;
  private timedPreview: Promise<void> = Promise.resolve();
  private embedPusher: EmbedPusher | null = null;
  private displayFailed = false;
  // Only an answer waits for Discord. A cancel, a tool call, or a notice gets one attempt.
  private finalRetries = RetryBudget.none();
  private finishing: Promise<SurfaceOperationResult<SurfaceOutputResult>> | null = null;
  /** True once `finish` or `abort` runs, so that no later push can start the output. */
  private ending = false;
  /** Set while Discord does not serve a recovered message. */
  private isRecoveryOverdue = false;
  private hasFinishedInline = false;
  private finalTextSegments: readonly string[] | null = null;
  private renderedTextCacheInput: string | null = null;
  private renderedTextCachePhase: DiscordMarkdownMathRenderPhase | null = null;
  private renderedTextCacheOutput = "";

  private earlier = new EarlierMessages((options) => this.readChannel(options));
  /** What a final reply of an earlier start can show, once the text says that the answer is cancelled. */
  private textBeforeCancel: string | null = null;
  /** Set when one creation can have given two messages. */
  private hasDoubled = false;
  /** Set while an earlier message with the same text is still there, so that only one of the two is done. */
  private keepsCancelButton = false;

  constructor(
    private readonly deps: {
      client: Client;
      sessionRef: SessionRef;
      opts?: StartOutputOpts;
      runWrite?: <T>(write: () => Promise<T>) => Promise<T>;
      rewriteText?: (text: string) => string;
      markdownTableRender?: MarkdownTableRenderOptions;
      renderTableImages?: typeof renderDiscordTableImages;
      markdownMathRender?: DiscordMarkdownMathRenderOptions;
      outputMode: DiscordOutputMode;
      outputPreviewModeFinalStyle?: DiscordPreviewFinalOutputStyle;
      outputPreviewModeFinalText?: DiscordPreviewFinalText;
      /** A run that ends sooner posts only its final reply. Without it, the preview shows at once. */
      outputPreviewDelayMs?: DiscordOutputPreviewDelayMs;
      outputNotification?: boolean;
      reasoningDisplayMode: "none" | "simple" | "detailed";
      workingIndicators: readonly string[];
      retryClock?: RetryClock;
      scheduleTimeout?: (callback: () => void, delayMs: number) => () => void;
    },
  ) {
    this.messages = this.deps.opts?.messages ?? new AnswerMessages();
    this.lane = this.deps.opts?.lane ?? 0;
    this.postsWholeText = this.deps.outputMode === "preview";
    const { resumeAt } = this.deps.opts ?? {};
    if (resumeAt) this.messages.adopt(this.livePart(0), resumeAt);
    const startTs = this.deps.opts?.requestStartedAtMs;
    this.requestStartedAtMs =
      typeof startTs === "number" && Number.isFinite(startTs) ? Math.max(0, startTs) : Date.now();
    this.previewClockStartMs = Math.min(
      this.requestStartedAtMs,
      requestMessageSentAtMs(this.deps.opts?.requestId) ?? this.requestStartedAtMs,
    );

    const normalizedIndicators = this.deps.workingIndicators
      .map((word) => word.trim())
      .filter((word) => word.length > 0);

    this.workingIndicators = normalizedIndicators.length > 0 ? normalizedIndicators : ["Working"];
    this.workingIndicatorQueue = createWorkingIndicatorQueue(this.workingIndicators);

    let resolveFn: (() => void) | null = null;
    const promise = new Promise<void>((resolve) => {
      resolveFn = resolve;
    });
    this.done = {
      promise,
      resolve: () => {
        resolveFn?.();
      },
    };
  }

  private notifyCreated(msgRef: MsgRef) {
    callSyncOr(() => this.deps.opts?.onMessageCreated?.(msgRef), null);
  }

  /** A message that shows the answer while it is written. In preview mode, none of them stays. */
  private livePart(index: number): string {
    return `${this.isPreviewMode() ? "preview" : "text"}:${this.lane}:${index}`;
  }

  private isPreviewMode(): boolean {
    return this.deps.outputMode === "preview";
  }

  private usesFlatPreviewFinalText(): boolean {
    return (
      this.isPreviewMode() &&
      this.deps.outputPreviewModeFinalStyle === "plain" &&
      this.deps.outputPreviewModeFinalText === "flat"
    );
  }

  private previewDueAtMs(): number {
    // A recovered preview is already in the channel, so nothing is gained by waiting.
    const delay = this.deps.outputPreviewDelayMs;
    if (!delay || !this.isPreviewMode() || this.messages.find(this.livePart(0))?.ref) return 0;
    return (
      this.previewClockStartMs +
      (this.hasCommentary ? delay.withCommentary : delay.withoutCommentary)
    );
  }

  /** False once a preview may be in the channel, even if Discord's answer to its creation was lost. */
  private isPreviewWithheld(): boolean {
    return this.isPreviewMode() && this.running === null && !this.messages.find(this.livePart(0));
  }

  private async showProgress(): Promise<void> {
    if (this.deps.opts?.withoutPreview && this.isPreviewMode() && !this.running) return;
    const dueAtMs = this.previewDueAtMs();
    const waitMs = dueAtMs - Date.now();
    if (this.running || waitMs <= 0) {
      await this.displayBestEffort(() => this.startOnce());
      return;
    }
    if (this.previewTimer?.dueAtMs === dueAtMs) return;
    this.previewTimer?.cancel();
    const schedule = this.deps.scheduleTimeout ?? scheduleUnrefTimeout;
    const cancel = schedule(() => {
      this.timedPreview = this.displayBestEffort(() => this.startOnce());
      // A defect is reported by the finish or abort that awaits this promise.
      void Promise.allSettled([this.timedPreview]);
    }, waitMs);
    this.previewTimer = { dueAtMs, cancel };
  }

  private async stopPreviewTimer(): Promise<void> {
    this.previewTimer?.cancel();
    await this.timedPreview;
  }

  private getRenderedText(phase: DiscordMarkdownMathRenderPhase): string {
    if (this.renderedTextCacheInput === this.textAcc && this.renderedTextCachePhase === phase) {
      return this.renderedTextCacheOutput;
    }

    const rendered = this.renderText(this.textAcc, phase);

    this.renderedTextCacheInput = this.textAcc;
    this.renderedTextCachePhase = phase;
    this.renderedTextCacheOutput = rendered;
    return rendered;
  }

  private renderText(text: string, phase: DiscordMarkdownMathRenderPhase): string {
    return this.renderPreparedText(this.prepareText(text), phase);
  }

  private prepareText(text: string): string {
    const rewrite = this.deps.rewriteText;
    return normalizeDiscordBlockquotes(rewrite ? rewrite(text) : text);
  }

  private renderPreparedText(text: string, phase: DiscordMarkdownMathRenderPhase): string {
    let rendered = text;

    const tableRender = this.deps.markdownTableRender;
    if (tableRender) {
      rendered = renderMarkdownTablesAsCodeBlocks(rendered, tableRender);
    }

    const mathRender = this.deps.markdownMathRender;
    if (mathRender) {
      rendered = renderDiscordMarkdownMath(rendered, mathRender, phase);
    }

    return rendered;
  }

  private getStreamingDisplayText(isStreaming: boolean): string {
    const phase = isStreaming ? "streaming" : "terminal";
    const rendered = this.usesFlatPreviewFinalText()
      ? this.renderText(this.previewTextAcc, phase)
      : this.getRenderedText(phase);
    if (!this.isPreviewMode()) return rendered;
    return toPreviewTail(rendered, PREVIEW_TEXT_TAIL_CHARS, this.usesFlatPreviewFinalText());
  }

  private getAllowedMentions(input: {
    isReply: boolean;
    isFinalLane: boolean;
  }): MessageCreateOptions["allowedMentions"] {
    return buildOutputAllowedMentions({
      notificationsEnabled: this.deps.outputNotification === true,
      previewMode: this.isPreviewMode(),
      isReply: input.isReply,
      isFinalLane: input.isFinalLane,
    });
  }

  /**
   * Deletes what no user should see at the end. What Discord does not delete stays recorded, so that the
   * relay comes back to it. So does a message that is done, unless something has replaced it: it can be the only one
   * that has the answer.
   */
  private async removeDiscarded(isReplaced: (key: string) => boolean): Promise<void> {
    this.messages.discard(({ ref }) => !ref);
    for (const message of this.messages.list().toReversed()) {
      if (message.part !== null) continue;
      await this.displayBestEffort(() => this.removeMessage(message, isReplaced(message.key)));
    }
    for (const { ref } of this.messages.list()) {
      const until = ref && this.uncertainEdits.get(ref.messageId)?.until;
      if (until !== undefined) this.messages.recheckIn(until - Date.now());
    }
  }

  private async removeMessage(message: AnswerMessage, isReplaced: boolean): Promise<void> {
    const ref = message.ref ?? (await this.findUnheardMessage(message));
    if (ref && this.messages.hasActiveRef(ref)) {
      this.messages.removed(message.key);
      return;
    }
    const posted = ref && (await this.retryFinal(() => this.fetchPosted(ref)));
    if (posted && !isReplaced && (isDone(posted) || this.mayStillChange(posted))) return;
    if (posted) {
      this.checkRepairDeadline();
      const deleted = await captureDiscordCall(() => this.runWrite(() => posted.delete()));
      if (deleted.isErr()) {
        const { error } = deleted;
        const isGone =
          classifyDiscordSurfaceError("delete-message", error) instanceof SurfaceMessageNotFound;
        if (!isGone) return adaptToolResultToHost(Result.err(error));
      }
    }
    this.messages.removed(message.key);
  }

  /** Discord tells which message a lost answer was about when it gets the same creation again. */
  private async findUnheardMessage(message: AnswerMessage): Promise<MsgRef | null> {
    if (hasForgottenNonce(message)) return await this.findForgottenMessage(message);
    const { key } = message;
    const { channelId } = this.deps.sessionRef;
    const channel = await this.fetchFinalChannel(channelId);
    this.checkRepairDeadline();
    const repeated = await captureDiscordCall<Message>(() =>
      this.runWrite<Message>(() =>
        channel.send({
          nonce: key,
          enforceNonce: true,
          content: REPLYING_PLACEHOLDER,
          components: this.buildCancelComponents(false),
          flags: MessageFlags.SuppressNotifications,
          allowedMentions: { parse: [], repliedUser: false },
        }),
      ),
    );
    if (repeated.isErr()) {
      if (!isUncertainFailure(repeated.error)) return null;
      return adaptToolResultToHost(Result.err(repeated.error));
    }
    const ref = asDiscordMsgRef(channelId, repeated.value.id);
    this.messages.created(key, ref);
    return ref;
  }

  /**
   * Finds a message that nobody has heard of after Discord has forgotten its nonce. A live message has a Cancel button,
   * because nobody could change it. A final reply has none, so its text tells which one it is.
   */
  private async findForgottenMessage(message: AnswerMessage): Promise<MsgRef | null> {
    const { key, part, createdAt } = message;
    const isFinal = part?.startsWith("final:") ?? false;
    const live = isFinal ? null : await this.findUnrecordedLiveMessage(createdAt);
    const found = live ?? (await this.findUnrecordedFinal(createdAt));
    if (!found) return null;
    const ref = asDiscordMsgRef(this.deps.sessionRef.channelId, found.id);
    this.messages.created(key, ref);
    return ref;
  }

  private async findUnrecordedLiveMessage(createdAt?: number): Promise<Message | null> {
    const cancelCustomId = this.buildCancelCustomId();
    if (!cancelCustomId) return null;
    const recorded = new Set(this.messages.list().map(({ ref }) => ref?.messageId));
    return await this.findEarlier(
      (message) => !recorded.has(message.id) && offersToCancel(message, cancelCustomId),
      createdAt,
    );
  }

  /** Only the last part of an answer can be short. Other short messages can be ones that the agent has sent itself. */
  private async findUnrecordedFinal(createdAt: number): Promise<Message | null> {
    const text = lettersOf(this.textBeforeCancel ?? this.getRenderedText("terminal"));
    const recorded = new Set(this.messages.list().map(({ ref }) => ref?.messageId));
    return await this.findEarlier(
      (message) => {
        const shown = lettersOf(shownText(message));
        if (recorded.has(message.id) || !isDone(message) || !shown) return false;
        const isLong = shownText(message).length >= LONG_TEXT_CHARS;
        return text.endsWith(shown) || (isLong && text.includes(shown));
      },
      createdAt,
      ({ reference }) => {
        const parent = reference?.messageId;
        return parent !== this.deps.opts?.replyTo?.messageId && !(parent && recorded.has(parent));
      },
    );
  }

  /** Whether an earlier start of Core can have posted this part although nothing says which message it is. */
  private isInDoubt(recorded: AnswerMessage | undefined): boolean {
    if (recorded?.ref) return false;
    if (this.deps.opts?.mayBePosted) return true;
    return recorded !== undefined && hasForgottenNonce(recorded);
  }

  private async findEarlier(
    isIt: (message: Message) => boolean,
    createdAt?: number,
    requiresOwner?: (message: Message) => boolean,
  ): Promise<Message | null> {
    const { client, opts, sessionRef } = this.deps;
    const behind = opts?.replyTo ? [opts.replyTo.messageId] : [];
    if (createdAt !== undefined) behind.push(idBefore(createdAt));
    return await this.earlier.find((message) => {
      if (message.author.id !== client.user?.id || !isIt(message)) return false;
      const ref = asDiscordMsgRef(sessionRef.channelId, message.id);
      if (this.messages.wasRemoved(ref)) return false;
      const owner = this.messageOwnership(ref);
      if (owner === "other") return false;
      return owner === "own" || !requiresOwner?.(message);
    }, behind);
  }

  private messageOwnership(ref: MsgRef): "own" | "other" | "unknown" {
    const { opts } = this.deps;
    const ownership = opts?.messageOwnership?.(ref);
    if (ownership === "unread") {
      this.messages.recheckIn(0);
      return adaptToolResultToHost(
        Result.err(
          new SurfaceUnavailable({
            platform: "discord",
            operation: "read-message",
            message: "Could not read Discord answer ownership",
          }),
        ),
      );
    }
    if (ownership) return ownership;
    return opts?.isOfOtherRequest?.(ref) ? "other" : "unknown";
  }

  private async readChannel(options: {
    readonly after?: string;
    readonly limit: number;
  }): Promise<Collection<string, Message>> {
    const channel = await this.fetchFinalChannel(this.deps.sessionRef.channelId);
    if (!("messages" in channel)) return new Collection();
    const read = await captureDiscordCall(() =>
      channel.messages.fetch({ ...options, cache: false }),
    );
    return adaptToolResultToHost(
      read.tryRecover((error) =>
        isUncertainFailure(error)
          ? Result.err(error)
          : Result.ok(new Collection<string, Message>()),
      ),
    );
  }

  private async recoverFinalPart(
    part: string,
    content: DiscordPart,
    repliesTo: string | undefined,
  ): Promise<Message | undefined> {
    const recorded = this.messages.find(part);
    if (recorded?.ref) {
      const posted =
        this.retainedMessages.get(recorded.ref.messageId) ??
        (await this.retryFinal(() => this.fetchPosted(recorded.ref!)));
      if (posted) return posted;
      this.messages.removed(recorded.key);
    }
    const candidates = this.messages.list();
    const hasKept = candidates.some(({ part }) => part?.startsWith("kept:"));
    if (!hasKept && !this.isInDoubt(this.messages.find(part))) return;
    const used = new Set(
      candidates
        .filter(({ part }) => part !== null && !/^(?:preview|kept):/u.test(part))
        .map(({ ref }) => ref?.messageId),
    );
    const known = new Set(candidates.map(({ ref }) => ref?.messageId));
    const find = (withFiles: boolean) =>
      this.findEarlier(
        (message) =>
          !used.has(message.id) &&
          isDone(message) &&
          mayReplyTo(message, repliesTo) &&
          (withFiles
            ? showsContent(message, content, this.deps.opts?.mayLackFiles)
            : !!shownText(message) && showsText(message, content)),
        recorded?.createdAt,
        // A flat continuation can repeat another answer verbatim.
        (message) =>
          !message.reference &&
          !known.has(message.id) &&
          (!withFiles || part !== "final:0" || !!repliesTo),
      );
    const found = await this.retryFinal(async () => (await find(true)) ?? (await find(false)));
    if (!found) return;
    const ref = asDiscordMsgRef(this.deps.sessionRef.channelId, found.id);
    const posted = await this.retryFinal(() => this.fetchPosted(ref));
    if (!posted) return;
    this.messages.take(part, ref);
    return posted;
  }

  /**
   * Deletes the live messages that no record has: one with a Cancel button, one that shows the end of the answer, or one
   * that goes on below another message of it.
   */
  private async discardUnrecordedLiveMessages(): Promise<void> {
    if (!this.deps.opts?.mayBePosted && !this.hasDoubled) return;
    while (true) {
      const found =
        (await this.findUnrecordedLiveMessage()) ??
        (await this.findUnrecordedEnd()) ??
        (await this.findUnrecordedReply());
      if (!found) return;
      this.messages.take(null, asDiscordMsgRef(this.deps.sessionRef.channelId, found.id));
    }
  }

  /** Discards what an earlier run has posted without a record of it. Inline, that can also be what this output shows. */
  private async discardUnrecordedAnswer(): Promise<void> {
    const { repeatedText = "" } = this.deps.opts ?? {};
    if (!this.isPreviewMode()) await this.discardUnrecordedText(this.getRenderedText("terminal"));
    await this.discardUnrecordedText(this.renderText(repeatedText, "terminal"));
  }

  /** The rest of a long answer replies to its first message. */
  private async discardUnrecordedText(answer: string): Promise<void> {
    const text = answer.trim();
    if (!this.deps.opts?.mayBePosted || !text) return;
    const recorded = new Set(this.messages.list().map(({ ref }) => ref?.messageId));
    const isUnrecorded = (message: Message) =>
      !recorded.has(message.id) && message.components.length === 0;
    let repliesTo = this.deps.opts.replyTo?.messageId;
    let found = await this.findEarlier(
      (message) =>
        isUnrecorded(message) && mayReplyTo(message, repliesTo) && beginsText(message, text),
      undefined,
      (message) => !!repliesTo && !message.reference,
    );
    while (found) {
      repliesTo = found.id;
      recorded.add(found.id);
      this.messages.take(null, asDiscordMsgRef(this.deps.sessionRef.channelId, found.id));
      found = await this.findEarlier(
        (message) =>
          isUnrecorded(message) &&
          message.reference?.messageId === repliesTo &&
          text.includes(shownText(message)),
      );
    }
  }

  /**
   * Whether the messages of an earlier start that are done have all that the cancelled answer has. Then they stay, and
   * no cancel takes their place. Null when Discord does not say.
   */
  private async keepEarlierAnswer(): Promise<boolean | null> {
    const kept = await captureDiscordCall(async () => {
      const done: { readonly key: string; readonly message: Message }[] = [];
      for (const recorded of this.messages.list()) {
        const { key, part } = recorded;
        const canBeDone = part === null || /^(?:final|kept):/u.test(part);
        if (!canBeDone) continue;
        const isForgotten = !recorded.ref && hasForgottenNonce(recorded);
        const ref = isForgotten ? await this.findForgottenMessage(recorded) : recorded.ref;
        if (!ref) continue;
        const message = await this.retryFinal(() => this.fetchPosted(ref));
        if (message && isDone(message)) done.push({ key, message });
      }
      const text = done.map(({ message }) => shownText(message)).join("");
      const files = done.reduce((count, { message }) => count + message.attachments.size, 0);
      const hasAll =
        lettersOf(text).includes(lettersOf(this.textAcc)) &&
        files >= this.pendingAttachments.length;
      return hasAll ? done : [];
    });
    return kept.match({
      ok: (done) => {
        for (const { message } of done) {
          const ref = asDiscordMsgRef(this.deps.sessionRef.channelId, message.id);
          this.messages.take(`kept:${message.id}`, ref);
        }
        return done.length > 0;
      },
      err: () => null,
    });
  }

  private async endBehindEarlierAnswer(): Promise<void> {
    this.done.resolve();
    await this.displayBestEffort(async () => await (this.running ?? undefined));
    if (this.displayFailed) await this.embedPusher?.freeze();
    this.messages.discard(({ part }) => !part!.startsWith("kept:"));
    await this.removeDiscarded(() => true);
  }

  private buildCancelCustomId(): string | null {
    const { opts, sessionRef } = this.deps;
    if (!opts?.requestId) return null;
    return buildCancelCustomId({ sessionId: sessionRef.channelId, requestId: opts.requestId });
  }

  private buildCancelComponents(enabled: boolean): MessageCreateOptions["components"] {
    const customId = this.buildCancelCustomId();
    if (!customId) return undefined;
    const btn = new ButtonBuilder()
      .setCustomId(customId)
      .setLabel("Cancel")
      .setStyle(ButtonStyle.Danger)
      .setDisabled(!enabled);
    return [new ActionRowBuilder<ButtonBuilder>().addComponents(btn)];
  }

  /** Null when the message is gone. */
  private async fetchPosted(ref: MsgRef, { force = false } = {}): Promise<Message | null> {
    if (this.messageOwnership(ref) === "other") return null;
    const channel = await this.deps.client.channels.fetch(ref.channelId);
    if (!channel || !("messages" in channel) || !channel.messages?.fetch) return null;
    const fetched = await captureDiscordCall(() =>
      channel.messages.fetch({ message: ref.messageId, force }),
    );
    const found = fetched.tryRecover((error): ResultType<null, Error> => {
      const classified = classifyDiscordSurfaceError("read-message", error);
      return classified instanceof SurfaceMessageNotFound ? Result.ok(null) : Result.err(error);
    });
    return adaptToolResultToHost(found);
  }

  private shouldShowProgressTitle(): boolean {
    if (this.toolLines.length > 0 || this.subagentLines.length > 0) return true;
    return this.deps.reasoningDisplayMode !== "none" && this.hasReasoningStatus;
  }

  private scheduleNextWorkingIndicatorRotation(nowMs: number): void {
    const spread = WORKING_INDICATOR_ROTATE_MAX_MS - WORKING_INDICATOR_ROTATE_MIN_MS;
    const randomOffset = Math.floor(Math.random() * (spread + 1));
    this.nextWorkingIndicatorRotateAtMs = nowMs + WORKING_INDICATOR_ROTATE_MIN_MS + randomOffset;
  }

  private markTaskProgress(nextTaskKey: string): void {
    if (this.latestTaskProgressKey === nextTaskKey) return;
    this.latestTaskProgressKey = nextTaskKey;
    this.pendingTaskDrivenIndicatorChange = true;
  }

  private rotateWorkingIndicator(nowMs: number): void {
    this.activeWorkingIndicator = this.pickRandomWorkingIndicator(this.activeWorkingIndicator);
    this.activeWorkingIndicatorSetAtMs = nowMs;
    this.pendingTaskDrivenIndicatorChange = false;
    this.scheduleNextWorkingIndicatorRotation(nowMs);
  }

  private pickRandomWorkingIndicator(previous?: string): string {
    if (this.workingIndicatorQueue.length === 0) return "Working";
    if (this.workingIndicatorQueue.length === 1) {
      return this.workingIndicatorQueue[0] ?? "Working";
    }

    const next = this.workingIndicatorQueue.shift();
    if (!next) return this.workingIndicators[0] ?? "Working";

    if (previous && next === previous) {
      const alternate = this.workingIndicatorQueue.shift();
      if (alternate) {
        this.workingIndicatorQueue.push(next);
        this.workingIndicatorQueue.push(alternate);
        return alternate;
      }
    }

    this.workingIndicatorQueue.push(next);
    return next;
  }

  private getWorkingIndicator(nowMs: number): string {
    if (this.activeWorkingIndicator.length === 0) {
      this.activeWorkingIndicator = this.pickRandomWorkingIndicator();
      this.activeWorkingIndicatorSetAtMs = nowMs;
      this.pendingTaskDrivenIndicatorChange = false;
      this.scheduleNextWorkingIndicatorRotation(nowMs);
      return this.activeWorkingIndicator;
    }

    if (this.workingIndicators.length < 2) {
      this.pendingTaskDrivenIndicatorChange = false;
      return this.activeWorkingIndicator;
    }

    const workingIndicatorAgeMs = Math.max(0, nowMs - this.activeWorkingIndicatorSetAtMs);
    const shouldForceRotateForTaskProgress =
      this.pendingTaskDrivenIndicatorChange &&
      workingIndicatorAgeMs >= TASK_CHANGE_FORCE_ROTATE_MIN_WORD_AGE_MS;

    if (shouldForceRotateForTaskProgress) {
      this.rotateWorkingIndicator(nowMs);
      return this.activeWorkingIndicator;
    }

    if (this.nextWorkingIndicatorRotateAtMs > 0 && nowMs >= this.nextWorkingIndicatorRotateAtMs) {
      this.rotateWorkingIndicator(nowMs);
    }

    return this.activeWorkingIndicator;
  }

  private getProgressTitle(): string | null {
    if (!this.shouldShowProgressTitle()) return null;

    const nowMs = Date.now();
    // Discord's progress title is intentionally a rotating product indicator.
    // Provider reasoning summaries belong in the detailed block below, not here.
    const indicator = this.getWorkingIndicator(nowMs);
    return buildWorkingTitle({
      nowMs,
      startedAtMs: this.requestStartedAtMs,
      indicator,
    });
  }

  private getReasoningValue(): string | null {
    if (this.deps.reasoningDisplayMode !== "detailed") return null;

    const clamped = clampReasoningDetail(this.reasoningDetailText, PROGRESS_REASONING_MAX_CHARS);
    if (!clamped) return null;

    return clampWithEllipsis(formatReasoningAsBlockquote(clamped), PROGRESS_REASONING_MAX_CHARS);
  }

  private isProgressTimerLive(): boolean {
    return this.shouldShowProgressTitle();
  }

  /** For output that a later message or edit shows again, so that its failure stops nothing. */
  private async displayBestEffort(effect: () => Promise<void>): Promise<void> {
    const shown = await captureDiscordOutputOperation("push-output", effect);
    shown.match({ ok: () => undefined, err: (error) => this.noteDisplayFailure(error) });
  }

  /** A message that the search did not find for want of an answer is found by a later output. */
  private async searchOrComeBack(search: () => Promise<void>): Promise<void> {
    const searched = await captureDiscordOutputOperation("push-output", search);
    if (searched.isErr()) this.messages.recheckIn(0);
  }

  private noteDisplayFailure(error: Error): void {
    if (this.displayFailed) return;
    this.displayFailed = true;
    outputLogger.warn("discord output is behind", {
      requestId: this.deps.opts?.requestId,
      channelId: this.deps.sessionRef.channelId,
      errorMessage: redactErrorTextForLog(error.message),
    });
  }

  private runWrite<T>(write: () => Promise<T>): Promise<T> {
    return this.deps.runWrite?.(write) ?? write();
  }

  private checkRepairDeadline(): void {
    if (this.deps.opts?.mayStillWrite?.() !== false) return;
    this.finalRetries.cancel();
    this.done.resolve();
    return adaptToolResultToHost(
      Result.err(
        new SurfaceUnavailable({
          platform: "discord",
          operation: "finish-output",
          message: "The answer repair deadline has passed",
        }),
      ),
    );
  }

  /** Discord returns the first message for a repeated nonce, so a retry cannot leave a second one. */
  private async createOnce(
    part: string,
    create: (once: DiscordCreateOptions) => Promise<Message>,
    options: Pick<MessageCreateOptions, "flags"> = {},
  ): Promise<Message> {
    this.checkRepairDeadline();
    const pending = this.messages.find(part);
    const claimed = pending ?? this.messages.claim(part);
    const { key } = claimed;
    const startedAt = Date.now();
    const sent = await captureDiscordCall(() =>
      this.runWrite(() => create({ nonce: key, enforceNonce: true, ...options })),
    );
    // An earlier attempt can still arrive, and gives a new message once this one is deleted.
    const isLost = sent.match({ ok: () => false, err: isUncertainFailure });
    const isRepeated = isLost || Date.now() - startedAt >= CLIENT_TIMEOUT_MS;
    if (isRepeated && isLivePart(part)) this.messages.recheckIn(LATE_EDIT_LIMIT_MS);
    const message = adaptToolResultToHost(
      sent.tapError((error) => {
        if (!isUncertainFailure(error)) this.messages.removed(key);
      }),
    );
    // discord.js repeats a request without an answer for so long that its last attempt can give a second message.
    if (hasForgottenNonce(claimed)) {
      this.hasDoubled = true;
      this.earlier = new EarlierMessages((options) => this.readChannel(options));
    }
    const ref = asDiscordMsgRef(this.deps.sessionRef.channelId, message.id);
    if (
      pending &&
      !pending.ref &&
      (this.messages.hasActiveRef(ref) || this.messageOwnership(ref) === "other")
    ) {
      this.messages.removed(key);
      return await this.createOnce(part, create, options);
    }
    this.messages.created(key, ref);
    this.noteShown(message);
    return message;
  }

  private noteShown(message: Message): void {
    const ref = asDiscordMsgRef(this.deps.sessionRef.channelId, message.id);
    this.created.push(ref);
    this.notifyCreated(ref);
  }

  /** Shows `options` in the live message that is already there, or in a new one. */
  private async showLive(
    index: number,
    options: Parameters<Message["edit"]>[0],
    create: (once: DiscordCreateOptions) => Promise<Message>,
  ): Promise<Message> {
    const taken = await this.takeOver(index, options);
    if (taken) return taken;
    const part = this.livePart(index);
    const isRepeated = this.messages.find(part) !== undefined;
    const message = await this.createOnce(
      part,
      create,
      this.isPreviewMode() ? { flags: MessageFlags.SuppressNotifications } : {},
    );
    if (isRepeated) await this.replaceEarlierContent(message, options);
    return message;
  }

  /** The repeated creation of a message returns it with what the first attempt said, such as a placeholder. */
  private async replaceEarlierContent(
    message: Message,
    options: Parameters<Message["edit"]>[0],
  ): Promise<void> {
    const edited = await this.editShown(message, options);
    if (edited.kind !== "failed" || !isUncertainFailure(edited.cause)) return;
    if (!this.ending) return adaptToolResultToHost(Result.err(edited.cause));
    this.messages.recheckIn(0);
  }

  private async takeEarlierLiveMessage(index: number): Promise<void> {
    const part = this.livePart(index);
    const recorded = this.messages.find(part);
    if (!this.isInDoubt(recorded)) return;
    const found =
      index > 0
        ? await this.findUnrecordedRest(index, recorded?.createdAt)
        : ((await this.findUnrecordedLiveMessage(recorded?.createdAt)) ??
          (await this.findUnrecordedEnd()));
    if (found) this.messages.take(part, asDiscordMsgRef(this.deps.sessionRef.channelId, found.id));
  }

  /** A later part of a long inline answer replies to the one before it. */
  private async findUnrecordedRest(index: number, createdAt?: number): Promise<Message | null> {
    const before = this.messages.find(this.livePart(index - 1))?.ref;
    if (!before) return null;
    const active = new Set(
      this.messages
        .list()
        .filter(({ part }) => part !== null)
        .map(({ ref }) => ref?.messageId),
    );
    const text = lettersOf(this.getStreamingDisplayText(false));
    return await this.findEarlier(
      (message) =>
        !active.has(message.id) &&
        message.reference?.messageId === before.messageId &&
        text.includes(lettersOf(shownText(message))),
      createdAt,
    );
  }

  /**
   * An earlier start can have been ahead of the text when an output looked for the part, and a steer can have split
   * that text since. What an agent sends as a reply to its own answer is plain text unless it asks for an embed, and
   * stays.
   */
  private async findUnrecordedReply(): Promise<Message | null> {
    const { channelId } = this.deps.sessionRef;
    const recorded = new Set(this.messages.list().flatMap(({ ref }) => ref?.messageId ?? []));
    const isOfAnswer = (id: string) =>
      recorded.has(id) || this.messages.wasRemoved(asDiscordMsgRef(channelId, id));
    const above = this.messages.textAbove(this.lane);
    const text = lettersOf(above) + lettersOf(this.getRenderedText("terminal"));
    return await this.findEarlier(({ id, reference, embeds }) => {
      const parent = reference?.messageId;
      if (!parent || !isOfAnswer(parent) || isOfAnswer(id)) return false;
      const shown = lettersOf(embeds[0]?.description);
      return shown.length > 0 && text.includes(shown);
    });
  }

  /** A live message that has ended has no button any more, but it shows the end of the text. */
  private async findUnrecordedEnd(): Promise<Message | null> {
    const text = this.getStreamingDisplayText(false).trim();
    if (!this.ending || !text) return null;
    const recorded = new Set(this.messages.list().map(({ ref }) => ref?.messageId));
    return await this.findEarlier(
      (message) =>
        !recorded.has(message.id) &&
        message.components.length === 0 &&
        mayReplyTo(message, this.deps.opts?.replyTo?.messageId) &&
        shownText(message) === text,
      undefined,
      (message) => !!this.deps.opts?.replyTo && !message.reference,
    );
  }

  /** Goes on with a message that an earlier output has begun. Returns null when there is none to go on with. */
  private async takeOver(
    index: number,
    options: Parameters<Message["edit"]>[0],
  ): Promise<Message | null> {
    await this.takeEarlierLiveMessage(index);
    const recorded = this.messages.find(this.livePart(index));
    const ref = recorded?.ref;
    if (!ref) return null;
    const message = await this.fetchRecoveredMessage(ref);
    if (!message) return null;
    if (this.isFinalReply(message) || this.shouldReplace(message, index, "recovered")) {
      this.messages.discard(({ key }) => key === recorded.key);
      return null;
    }
    const edited = await this.editShown(message, options);
    if (edited.kind === "edited") {
      this.noteShown(message);
      return message;
    }
    if (edited.kind === "failed" && this.waitsFor(edited.cause)) {
      return adaptToolResultToHost(Result.err(edited.cause));
    }
    this.messages.discard(({ key }) => key === recorded.key);
    return null;
  }

  /**
   * Whether the message that is already there stays the one to go on with. An inline one can have the whole answer, so a
   * second one next to it would show the same.
   */
  private waitsFor(error: Error): boolean {
    return (!this.ending || !this.isPreviewMode()) && discordRetryAfterMs(error) !== null;
  }

  /** The transcript has the messages of an answer, but not which of them were previews. */
  private isFinalReply(message: Message): boolean {
    return this.isPreviewMode() && isDone(message);
  }

  /** A retry of an old progress edit can still replace this embed, even while Core is offline. */
  private mayStillChange(message: Message, source: "current" | "recovered" = "recovered"): boolean {
    if (this.isPreviewMode() || message.attachments.size) return false;
    if (this.uncertainEdits.get(message.id)?.progress) return true;
    return (
      source === "recovered" &&
      !!this.deps.opts?.mayBePosted &&
      message.embeds.some(({ color }) => color === Colors.Yellow)
    );
  }

  private shouldReplace(message: Message, index: number, source: "current" | "recovered"): boolean {
    // Replacing a middle chunk would put it below the replies to it and break their references.
    if (this.messages.find(this.livePart(index + 1))?.ref) return false;
    return this.mayStillChange(message, source);
  }

  private async editShown(
    message: Message,
    options: Parameters<Message["edit"]>[0],
  ): Promise<EmbedEditOutcome> {
    this.checkRepairDeadline();
    const startedAt = Date.now();
    const progress =
      !this.ending ||
      (typeof options === "object" &&
        "embeds" in options &&
        options.embeds?.some(
          (embed) => embed instanceof EmbedBuilder && embed.data.color === Colors.Yellow,
        ) === true);
    const edited = await this.runWrite(() => editMessage(message, options));
    // The client cache can still return the deleted chunk when the pusher asks for a replacement.
    if (edited.kind === "not-found") {
      this.messages.removedRef(asDiscordMsgRef(message.channelId, message.id));
      return edited;
    }
    const isRepeated = Date.now() - startedAt >= CLIENT_TIMEOUT_MS;
    if (isRepeated || (edited.kind === "failed" && isUncertainFailure(edited.cause))) {
      const earlier = this.uncertainEdits.get(message.id);
      this.uncertainEdits.set(message.id, {
        until: Math.max(earlier?.until ?? 0, Date.now() + LATE_EDIT_LIMIT_MS),
        progress: progress || earlier?.progress === true,
      });
    }
    return edited;
  }

  private async retryFinal<T>(call: () => Promise<T>): Promise<T> {
    const settled = await retryTemporary(
      this.finalRetries,
      () =>
        captureDiscordCall(() => {
          this.checkRepairDeadline();
          return call();
        }),
      discordRetryAfterMs,
    );
    return adaptToolResultToHost(settled);
  }

  /** Posts a part of the finished answer, unless an earlier start of Core has posted it. */
  private async createFinalMessage(
    part: string,
    requested: DiscordPart,
    repliesTo: string | undefined,
    create: (options: DiscordCreateOptions & DiscordPartContent) => Promise<Message>,
    overflow?: DiscordUpload[],
  ): Promise<Message> {
    this.postedParts.add(part);
    const empty = !requested.content && !requested.embeds?.length && !requested.files?.length;
    const fallback = empty ? { ...requested, content: "*<empty_string>*" } : requested;
    const posted = await this.recoverFinalPart(part, fallback, repliesTo);
    const recorded = this.messages.find(part);
    if (empty && !posted && !recorded && this.matchedFileReply) {
      this.noteShown(this.matchedFileReply);
      return this.matchedFileReply;
    }
    if (posted) this.noteShown(posted);
    const body = this.deps.opts?.mayLackFiles && posted?.attachments.size ? requested : fallback;
    const content = posted ? {} : { ...body, files: toDiscordFiles(body.files ?? []) };
    const message =
      posted ??
      (await this.retryFinal(() =>
        this.createOnce(part, (once) => create({ ...once, ...content })),
      ));
    const mayLackFiles = this.deps.opts?.mayLackFiles;
    if (!recorded || (!mayLackFiles && showsContent(message, body))) return message;
    const retained = mayLackFiles ? [...message.attachments.keys()].map((id) => ({ id })) : [];
    const files = mayLackFiles
      ? missingFiles(message, body.files ?? [], this.countedAttachments)
      : (body.files ?? []);
    // A partial replay cannot take back files that only Discord remembers. Carry the excess to the next reply.
    const available = DISCORD_MAX_FILES_PER_MESSAGE - retained.length;
    if (files.length > available) overflow?.unshift(...files.slice(available));
    const added = toDiscordFiles(files.slice(0, available));
    const edit = {
      content: body.content ?? null,
      embeds: body.embeds ?? [],
      ...(added || (!mayLackFiles && message.attachments.size > 0)
        ? { files: added ?? [], attachments: retained }
        : {}),
    };
    if (!added && mayLackFiles && showsText(message, body)) return message;
    await this.retryFinal(async () => {
      const edited = await this.runWrite(() => editMessage(message, edit));
      if (edited.kind === "failed") return adaptToolResultToHost(Result.err(edited.cause));
    });
    return message;
  }

  private async fetchFinalChannel(channelId: string): Promise<Channel & SendableDiscordChannel> {
    const fetched = await this.retryFinal(() =>
      fetchTextChannelResult(this.deps.client, channelId),
    );
    return adaptToolResultToHost(fetched);
  }

  /** While the run goes on, a temporary failure leaves the start to the next push or the end. */
  private async fetchRecoveredMessage(ref: MsgRef): Promise<Message | null> {
    const fetched = await retryTemporary(
      this.finalRetries,
      // An out-of-order gateway update can make a completed reply look like a live preview again.
      () =>
        captureDiscordCall(() => {
          this.checkRepairDeadline();
          return this.fetchPosted(ref, { force: true });
        }),
      discordRetryAfterMs,
    );
    this.isRecoveryOverdue = false;
    const message = fetched.tap((found) => {
      if (!found) this.messages.removedRef(ref);
    });
    return adaptToolResultToHost(
      message.tryRecover((error) => this.giveUpRecoveredMessage(ref, error)),
    );
  }

  private giveUpRecoveredMessage(ref: MsgRef, error: Error): ResultType<null, Error> {
    if (this.waitsFor(error)) {
      this.isRecoveryOverdue = true;
      return Result.err(error);
    }
    this.messages.discard((message) => message.ref?.messageId === ref.messageId);
    outputLogger.warn("recovered discord output could not be fetched; posting a new message", {
      requestId: this.deps.opts?.requestId,
      channelId: ref.channelId,
      messageId: ref.messageId,
      errorMessage: redactErrorTextForLog(error.message),
    });
    return Result.ok(null);
  }

  /** The preview timer and a push can ask at the same time, and must share one first message. */
  private startOnce(): Promise<void> {
    this.starting ??= this.ensureStarted().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private hasDisplayContent(): boolean {
    const hasText = this.usesFlatPreviewFinalText()
      ? this.getStreamingDisplayText(true).length > 0
      : this.textAcc.length > 0;
    return (
      hasText ||
      this.toolLines.length > 0 ||
      this.subagentLines.length > 0 ||
      this.hasReasoningStatus ||
      this.statsForNerdsLine !== null
    );
  }

  private async ensureStarted(): Promise<void> {
    if (this.running) return;

    // Replay can begin with just a prefix. A crash before the next push must leave the whole answer intact.
    const recovered = !this.isPreviewMode() && this.messages.find(this.livePart(0))?.ref;
    if (recovered && !this.ending) {
      if (this.hasFinishedInline || !this.textAcc.trim()) return;
      const message = await this.fetchRecoveredMessage(recovered);
      if (
        message &&
        isDone(message) &&
        (this.messages.find(this.livePart(1))?.ref ||
          shownText(message).startsWith(this.getStreamingDisplayText(false).trim()))
      ) {
        this.hasFinishedInline = true;
        return;
      }
    }

    const { client, sessionRef } = this.deps;
    const sessionResult = discordOutputSessionResult(sessionRef);
    const discordSessionRef = adaptToolResultToHost(sessionResult);

    const channelResult = await fetchTextChannelResult(client, discordSessionRef.channelId);
    const channel = adaptToolResultToHost(channelResult);
    this.fileLimitBytes = discordFileLimitBytes(channel);
    this.cancelCustomId = this.buildCancelCustomId();

    // An output that ends without displayable text or progress gets one placeholder, because an
    // embed pusher has nothing to create.
    if (!this.hasDisplayContent()) {
      const placeholder = {
        content: REPLYING_PLACEHOLDER,
        components: this.buildCancelComponents(true),
      };
      const first = await this.showLive(0, { ...placeholder, embeds: [] }, (once) =>
        channel.send({
          ...once,
          ...placeholder,
          reply:
            this.deps.opts?.replyTo && this.deps.opts.replyTo.platform === "discord"
              ? { messageReference: this.deps.opts.replyTo.messageId }
              : undefined,
          allowedMentions: this.getAllowedMentions({ isReply: true, isFinalLane: false }),
        }),
      );
      this.firstMsg = first;
      this.lastMsg = first;
      this.running = Promise.resolve();
      return;
    }

    const getMaxLength = (isStreaming: boolean) => {
      const max = 4096 - CLOSING_TAG_BUFFER;
      return isStreaming ? max - STREAMING_INDICATOR.length : max;
    };

    const firstMessageReady = Promise.withResolvers<void>();
    const startFinished = Boolean(recovered && this.ending);
    this.embedPusher = createEmbedPusher({
      startFinished,
      createFirst: async (emb) => {
        const shown = await captureDiscordCall(
          async () =>
            await this.showLive(
              0,
              {
                content: null,
                embeds: [emb],
                components:
                  startFinished && !this.keepsCancelButton ? [] : this.buildCancelComponents(true),
              },
              (once) =>
                channel.send({
                  ...once,
                  embeds: [emb],
                  reply:
                    this.deps.opts?.replyTo && this.deps.opts.replyTo.platform === "discord"
                      ? { messageReference: this.deps.opts.replyTo.messageId }
                      : undefined,
                  components: this.buildCancelComponents(true),
                  allowedMentions: this.getAllowedMentions({ isReply: true, isFinalLane: false }),
                }),
            ),
        );
        return shown.map((first) => {
          this.firstMsg = first;
          this.lastMsg = first;
          firstMessageReady.resolve();
          return first;
        });
      },
      // Notifies immediately so the router can treat replies-to-this message as "active".
      createReply: (parent, emb, index) =>
        captureDiscordCall(
          async () =>
            await this.showLive(index, { content: null, embeds: [emb], components: [] }, (once) =>
              parent.reply({
                ...once,
                embeds: [emb],
                allowedMentions: this.getAllowedMentions({ isReply: false, isFinalLane: false }),
              }),
            ),
        ),
      repeatsCreate: (index) => {
        const recorded = this.messages.find(this.livePart(index));
        return recorded !== undefined && !recorded.ref;
      },
      replaceBeforeEnd: (message, index) => {
        if (!this.shouldReplace(message, index, "current")) return false;
        this.messages.discard(({ ref }) => ref?.messageId === message.id);
        return true;
      },
      getContent: (isStreaming) => this.getStreamingDisplayText(isStreaming),
      getProgressTitle: () => this.getProgressTitle(),
      getReasoningValue: () => this.getReasoningValue(),
      shouldHeartbeatProgress: () => this.isProgressTimerLive(),
      getActionsLines: () =>
        buildDiscordProgressLines({ tools: this.toolLines, subagents: this.subagentLines }),
      getStatsLine: () => this.statsForNerdsLine,
      getMaxLength,
      streamDone: this.done.promise,
      editMessage: (message, options) => this.editShown(message, options),
      onFailedTick: (error) => {
        this.noteDisplayFailure(error.cause);
        firstMessageReady.resolve();
      },
      waitToRepeatLastTick: async (cause) => {
        if (this.isPreviewMode()) return false;
        const retryAfterMs = discordRetryAfterMs(cause);
        return retryAfterMs !== null && (await this.finalRetries.wait(retryAfterMs));
      },
      getFirstMessageEditExtras: (isStreaming) => ({
        components: isStreaming || this.keepsCancelButton ? this.buildCancelComponents(true) : [],
      }),
    });
    const pusher = this.embedPusher;
    this.running = (async () => {
      this.lastMsg = adaptToolResultToHost(await pusher.run()).lastMsg;
    })();
    const runningSettlement = Promise.allSettled([this.running]);
    void runningSettlement.then(([settled]) => {
      if (settled?.status === "rejected") firstMessageReady.reject(settled.reason);
      firstMessageReady.resolve();
    });
    await firstMessageReady.promise;
  }

  async push(
    part: SurfaceOutputPart,
  ): Promise<SurfaceOperationResult<SurfaceOutputPartDisposition>> {
    return await captureDiscordOutputOperation("push-output", () => this.pushOutput(part));
  }

  private async pushOutput(part: SurfaceOutputPart): Promise<SurfaceOutputPartDisposition> {
    const disposition = this.applyOutputPartLocally(part);
    // An inline output stays in the message that it starts with, and the placeholder never changes.
    if (!this.isPreviewMode() && !this.running && !this.hasDisplayContent()) return disposition;
    if (
      part.type !== "attachment.add" &&
      !(part.type === "reasoning.status" && this.deps.reasoningDisplayMode === "none")
    ) {
      await this.showProgress();
    }
    return disposition;
  }

  private applyOutputPartLocally(part: SurfaceOutputPart): SurfaceOutputPartDisposition {
    switch (part.type) {
      case "text.delta":
        this.finalTextSegments = null;
        this.textAcc += part.delta;
        if (part.phase === "commentary" && part.delta.trim()) this.hasCommentary = true;
        if (!this.usesFlatPreviewFinalText() || part.phase !== "final_answer") {
          this.previewTextAcc += part.delta;
        }
        return "visible";
      case "text.set":
        this.textAcc = part.text;
        if (part.phase === "commentary" && part.text.trim()) this.hasCommentary = true;
        this.finalTextSegments = part.finalSegments?.slice() ?? null;
        if (
          this.usesFlatPreviewFinalText() &&
          part.phase === "final_answer" &&
          part.finalSegments &&
          part.finalSegments.length > 1
        ) {
          this.previewTextAcc = part.finalSegments[0] ?? this.previewTextAcc;
        } else if (!this.usesFlatPreviewFinalText() || part.phase !== "final_answer") {
          this.previewTextAcc = part.text;
        }
        return "visible";
      case "meta.stats":
        this.statsForNerdsLine = part.line.trim().length > 0 ? part.line : null;
        return "visible";
      case "reasoning.status": {
        if (this.deps.reasoningDisplayMode === "none") {
          return "terminal";
        }
        if (!this.hasReasoningStatus) {
          this.markTaskProgress("reasoning");
        }
        this.hasReasoningStatus = true;
        this.reasoningDetailText = part.update.detailText ?? "";
        return "visible";
      }
      case "tool.status": {
        if (part.update.status === "start" || part.update.status === "update") {
          this.markTaskProgress(`tool:${part.update.toolCallId}`);
        }
        const subagentIdx = this.subagentLines.findIndex(
          (entry) => entry.toolCallId === part.update.toolCallId,
        );
        const isSubagent = subagentIdx >= 0 || isSubagentToolDisplay(part.update.display);
        const entries = isSubagent ? this.subagentLines : this.toolLines;
        const idx = entries.findIndex((entry) => entry.toolCallId === part.update.toolCallId);
        const previous = idx >= 0 ? entries[idx]?.update : undefined;
        const update = isSubagent ? mergeSubagentToolStatus(previous, part.update) : part.update;
        const entry = {
          toolCallId: update.toolCallId,
          update,
          updatedSeq: ++this.progressUpdateSeq,
        } satisfies DiscordProgressEntry;
        if (idx >= 0) {
          entries[idx] = entry;
        } else {
          entries.push(entry);
        }
        if (isSubagent) {
          const ordinaryIdx = this.toolLines.findIndex(
            (candidate) => candidate.toolCallId === update.toolCallId,
          );
          if (ordinaryIdx >= 0) this.toolLines.splice(ordinaryIdx, 1);
        }
        return "visible";
      }
      case "attachment.add": {
        // Buffer during stream; attach at terminal phase so files land on final message.
        this.pendingAttachments.push(part.attachment);
        return "visible";
      }
      default: {
        const _exhaustive: never = part;
        return _exhaustive;
      }
    }
  }

  private async flushPendingAttachments(replyTo: Message): Promise<MsgRef[]> {
    const created: MsgRef[] = [];
    let remaining = this.pendingAttachments;
    for (let index = 0; remaining.length > 0; index += 1) {
      const { batch: chunk, rest } = this.takeUploadBatch(remaining, DISCORD_MAX_FILES_PER_MESSAGE);
      remaining = rest;
      if (chunk.length === 0) break;
      const msg = await this.createFinalMessage(
        `files:${this.lane}:${index}`,
        { files: chunk },
        replyTo.id,
        (options) =>
          replyTo.reply({ ...options, allowedMentions: { parse: [], repliedUser: false } }),
        rest,
      );
      created.push(asDiscordMsgRef(this.deps.sessionRef.channelId, msg.id));
      this.lastMsg = msg;
    }

    this.pendingAttachments = [];
    return created;
  }

  /** Records files over the per-file limit so the terminal notice can name them. */
  private takeUploadBatch(
    attachments: readonly DiscordUpload[],
    maxFiles: number,
  ): { batch: DiscordUpload[]; rest: DiscordUpload[] } {
    const { batch, rest, skipped } = takeAttachmentBatch(
      attachments,
      maxFiles,
      this.fileLimitBytes,
    );
    for (const attachment of skipped) this.skippedAttachments.add(attachment);
    return { batch, rest };
  }

  private async postSkippedAttachmentNotice(replyTo: Message): Promise<MsgRef[]> {
    if (this.skippedAttachments.size === 0) return [];

    const content = skippedAttachmentNotice([...this.skippedAttachments], this.fileLimitBytes);
    this.skippedAttachments.clear();
    const msg = await this.createFinalMessage(
      `notice:${this.lane}`,
      { content },
      replyTo.id,
      (options) =>
        replyTo.reply({ ...options, allowedMentions: { parse: [], repliedUser: false } }),
    );
    this.lastMsg = msg;
    return [asDiscordMsgRef(this.deps.sessionRef.channelId, msg.id)];
  }

  /**
   * The final reply of preview mode has only the files of this output. Any other message can have some from an
   * earlier start of Core.
   */
  private async attachPendingAttachmentsToFinalMessage(
    target: Message,
    mayHaveFiles = !this.isPreviewMode(),
  ): Promise<MsgRef[]> {
    const created = await this.attachPendingFiles(target, mayHaveFiles);
    const notice = await this.postSkippedAttachmentNotice(this.lastMsg ?? target);
    return [...created, ...notice];
  }

  /** Lost events can change batch boundaries. Count every retained upload before filling an earlier reply. */
  private async matchVisibleFiles(finalParts: number): Promise<void> {
    if (!this.deps.opts?.mayLackFiles) return;
    for (const { part, ref } of this.messages.list()) {
      if (this.pendingAttachments.length === 0) break;
      if (!ref || !part || this.retainedMessages.has(ref.messageId)) continue;
      const [kind, index] = part.split(":");
      // Inline reanchors split the file list. A preview carries the whole answer across moves.
      if (kind !== "final" && !this.isPreviewMode() && Number(index) !== this.lane) continue;
      const final = kind === "final" && Number(index) < finalParts;
      if (!final && !this.isPartOfAnswer(part)) continue;
      const posted = await this.retryFinal(() => this.fetchPosted(ref, { force: true }));
      if (!posted) continue;
      this.retainedMessages.set(ref.messageId, posted);
      if (this.dropAttachedFiles(posted) && kind === "files") this.matchedFileReply = posted;
    }
  }

  /** Leaves out the files that an earlier start of Core has attached to the message. */
  private dropAttachedFiles(target: Message): boolean {
    const pending = this.pendingAttachments;
    this.pendingAttachments = missingFiles(
      target,
      pending,
      this.deps.opts?.mayLackFiles ? this.countedAttachments : undefined,
    );
    return this.pendingAttachments.length < pending.length;
  }

  private async attachPendingFiles(anchor: Message, mayHaveFiles: boolean): Promise<MsgRef[]> {
    if (!mayHaveFiles && this.deps.opts?.mayLackFiles) return this.flushPendingAttachments(anchor);
    await this.matchVisibleFiles(0);
    const target = this.retainedMessages.get(anchor.id) ?? anchor;
    const wasAttached = mayHaveFiles && this.dropAttachedFiles(target);
    if (this.pendingAttachments.length === 0) return [];
    if (wasAttached) return this.flushPendingAttachments(target);

    const available = DISCORD_MAX_FILES_PER_MESSAGE - target.attachments.size;
    if (available <= 0) return this.flushPendingAttachments(target);
    const { batch: filesForFinal, rest: overflow } = this.takeUploadBatch(
      this.pendingAttachments,
      available,
    );

    if (filesForFinal.length === 0) {
      this.pendingAttachments = overflow;
      return [];
    }

    const keepAttachmentIds = [...target.attachments.keys()].map((id) => ({ id }));
    this.checkRepairDeadline();
    const edited = await this.runWrite(() =>
      editMessage(target, {
        files: toDiscordFiles(filesForFinal),
        attachments: keepAttachmentIds.length > 0 ? keepAttachmentIds : undefined,
      }),
    );

    if (edited.kind !== "edited") {
      // Discord can have attached them although it did not say so.
      const ref = asDiscordMsgRef(target.channelId, target.id);
      const read = await captureDiscordCall(() => this.retryFinal(() => this.fetchPosted(ref)));
      const current = adaptToolResultToHost(
        read.tryRecover((error) => {
          if (discordRetryAfterMs(error) === null) return Result.ok(null);
          this.messages.recheckIn(0);
          return Result.err(error);
        }),
      );
      if (current) this.dropAttachedFiles(current);
      // Fallback: if edit-with-files fails, preserve delivery via follow-up attachment replies.
      return this.flushPendingAttachments(target);
    }

    this.lastMsg = target;
    this.pendingAttachments = overflow;

    if (this.pendingAttachments.length === 0) {
      return [];
    }

    return this.flushPendingAttachments(target);
  }

  private async postFinalReplyEmbeds(): Promise<{ created: MsgRef[]; lastMsg: Message }> {
    const { sessionRef } = this.deps;
    const sessionResult = discordOutputSessionResult(sessionRef);
    const discordSessionRef = adaptToolResultToHost(sessionResult);

    const channel = await this.fetchFinalChannel(discordSessionRef.channelId);
    this.fileLimitBytes = discordFileLimitBytes(channel);
    const fullText = this.getRenderedText("terminal");
    const content = fullText.length > 0 ? fullText : "*<empty_string>*";

    const maxChunkLength = 4096 - CLOSING_TAG_BUFFER;
    const chunks = chunkMarkdownForEmbeds(content, {
      maxChunkLength,
      maxLastChunkLength: maxChunkLength,
      hardMaxChunkLength: 4096,
      completeLastChunk: true,
    });

    const displayChunks = chunks.length > 0 ? chunks : ["*<empty_string>*"];
    await this.matchVisibleFiles(displayChunks.length);
    const { batch: filesForLastMessage, rest: overflowAttachments } = this.takeUploadBatch(
      this.pendingAttachments,
      DISCORD_MAX_FILES_PER_MESSAGE,
    );

    const createdMsgs: Message[] = [];
    let parent: Message | null = null;

    for (let i = 0; i < displayChunks.length; i++) {
      const chunk = displayChunks[i] ?? "";
      const isLast = i === displayChunks.length - 1;

      const emb = new EmbedBuilder()
        .setDescription(chunk || "*<empty_string>*")
        .setColor(Colors.Blue);

      if (isLast && this.statsForNerdsLine) {
        emb.addFields({
          name: " ",
          value: buildFinalStatsFieldValue(this.statsForNerdsLine),
          inline: false,
        });
      }

      const previous: Message | null = parent;
      const content = {
        embeds: [emb],
        files: isLast ? filesForLastMessage : undefined,
      };
      const msg: Message = await this.createFinalMessage(
        `final:${i}`,
        content,
        previous?.id ?? this.deps.opts?.replyTo?.messageId,
        async (options): Promise<Message> =>
          previous === null
            ? await channel.send({
                ...options,
                reply:
                  this.deps.opts?.replyTo && this.deps.opts.replyTo.platform === "discord"
                    ? { messageReference: this.deps.opts.replyTo.messageId }
                    : undefined,
                allowedMentions: this.getAllowedMentions({ isReply: true, isFinalLane: true }),
              })
            : await previous.reply({
                ...options,
                allowedMentions: this.getAllowedMentions({ isReply: false, isFinalLane: true }),
              }),
        overflowAttachments,
      );

      createdMsgs.push(msg);
      parent = msg;
    }

    const created = createdMsgs.map((msg) => asDiscordMsgRef(discordSessionRef.channelId, msg.id));

    const lastMessageResult = finalDiscordMessageResult(createdMsgs[createdMsgs.length - 1]);
    const lastMsg = adaptToolResultToHost(lastMessageResult);

    this.pendingAttachments = overflowAttachments;
    this.lastMsg = lastMsg;
    return {
      created,
      lastMsg,
    };
  }

  private async buildFinalPlainChunks(): Promise<DiscordPlainChunk[]> {
    const maxChunkLength = DISCORD_CONTENT_MAX_CHARS - CLOSING_TAG_BUFFER;
    const selectedFinalTexts =
      this.usesFlatPreviewFinalText() && this.finalTextSegments
        ? this.finalTextSegments.slice(-1)
        : this.finalTextSegments;
    const finalTexts =
      selectedFinalTexts && selectedFinalTexts.length > 0 ? selectedFinalTexts : [this.textAcc];
    const chunkText = (text: string): string[] =>
      chunkMarkdownForEmbeds(text, {
        maxChunkLength,
        maxLastChunkLength: maxChunkLength,
        hardMaxChunkLength: DISCORD_CONTENT_MAX_CHARS,
        completeLastChunk: true,
      });
    const chunks: DiscordPlainChunk[] = [];
    for (const text of finalTexts) {
      if (this.usesFlatPreviewFinalText() && this.deps.markdownTableRender?.style === "image") {
        chunks.push(
          ...(await buildDiscordTableChunks(this.prepareText(text), {
            renderText: (segment) => this.renderPreparedText(segment, "terminal"),
            chunkText,
            renderImages: (tables) =>
              (this.deps.renderTableImages ?? renderDiscordTableImages)(tables, {
                requestId: this.deps.opts?.requestId,
                channelId: this.deps.sessionRef.channelId,
              }),
          })),
        );
        continue;
      }
      chunks.push(
        ...chunkText(this.renderText(text, "terminal")).map((chunk) => ({ text: chunk })),
      );
    }
    if (chunks.length === 0) chunks.push({ text: "" });
    if (chunks.at(-1)?.tableImage && this.pendingAttachments.length > 0) chunks.push({ text: "" });
    return chunks;
  }

  private async postFinalReplyPlain(): Promise<{ created: MsgRef[]; lastMsg: Message }> {
    const { sessionRef } = this.deps;
    const sessionResult = discordOutputSessionResult(sessionRef);
    const discordSessionRef = adaptToolResultToHost(sessionResult);
    const imageOutput = this.deps.markdownTableRender?.style === "image";
    const logContext = {
      requestId: this.deps.opts?.requestId,
      channelId: discordSessionRef.channelId,
    };
    const preparationStartedAt = performance.now();
    const channel = await this.fetchFinalChannel(discordSessionRef.channelId);
    this.fileLimitBytes = discordFileLimitBytes(channel);
    const channelFetchedAt = performance.now();
    const displayChunks = await this.buildFinalPlainChunks();
    await this.matchVisibleFiles(displayChunks.length);
    if (imageOutput) {
      outputLogger.debug("table_image.output.prepared", {
        ...logContext,
        channelFetchMs: channelFetchedAt - preparationStartedAt,
        buildChunksMs: performance.now() - channelFetchedAt,
        chunkCount: displayChunks.length,
      });
    }

    const { batch: filesForLastMessage, rest: overflowAttachments } = this.takeUploadBatch(
      this.pendingAttachments,
      DISCORD_MAX_FILES_PER_MESSAGE,
    );

    const createdMsgs: Message[] = [];
    let parent: Message | null = null;

    const sendChunk = async (options: MessageCreateOptions): Promise<Message> => {
      if (parent === null) {
        return await channel.send({
          ...options,
          reply:
            this.deps.opts?.replyTo && this.deps.opts.replyTo.platform === "discord"
              ? { messageReference: this.deps.opts.replyTo.messageId }
              : undefined,
          allowedMentions: this.getAllowedMentions({ isReply: true, isFinalLane: true }),
        });
      }
      if (this.usesFlatPreviewFinalText()) {
        return await channel.send({
          ...options,
          allowedMentions: this.getAllowedMentions({ isReply: false, isFinalLane: true }),
        });
      }
      return await parent.reply({
        ...options,
        allowedMentions: this.getAllowedMentions({ isReply: false, isFinalLane: true }),
      });
    };

    for (let i = 0; i < displayChunks.length; i++) {
      const chunk = displayChunks[i]!;
      const isLast = i === displayChunks.length - 1;
      const embeds =
        isLast && this.statsForNerdsLine
          ? [
              new EmbedBuilder().setColor(Colors.Blue).addFields({
                name: " ",
                value: buildFinalStatsFieldValue(this.statsForNerdsLine),
                inline: false,
              }),
            ]
          : undefined;

      let files = isLast ? filesForLastMessage : [];
      if (chunk.tableImage) files = [chunk.tableImage];
      const sendStartedAt = performance.now();
      if (imageOutput) {
        outputLogger.debug("table_image.output.send.start", {
          ...logContext,
          chunkIndex: i,
          tableImageBytes: chunk.tableImage?.bytes.byteLength ?? 0,
        });
      }
      const text = chunk.text.trim() ? chunk.text : undefined;
      const content = {
        content: text,
        embeds,
        files,
      };
      const chained = this.usesFlatPreviewFinalText() ? undefined : createdMsgs.at(-1)?.id;
      const repliesTo = i === 0 ? this.deps.opts?.replyTo?.messageId : chained;
      const msg = await this.createFinalMessage(
        `final:${i}`,
        content,
        repliesTo,
        sendChunk,
        overflowAttachments,
      );

      if (imageOutput) {
        outputLogger.debug("table_image.output.send.complete", {
          ...logContext,
          chunkIndex: i,
          messageId: msg.id,
          durationMs: performance.now() - sendStartedAt,
        });
      }
      createdMsgs.push(msg);
      parent = msg;
    }

    const created = createdMsgs.map((msg) => asDiscordMsgRef(discordSessionRef.channelId, msg.id));

    const lastMessageResult = finalDiscordMessageResult(createdMsgs[createdMsgs.length - 1]);
    const lastMsg = adaptToolResultToHost(lastMessageResult);

    this.pendingAttachments = overflowAttachments;
    this.lastMsg = lastMsg;
    return {
      created,
      lastMsg,
    };
  }

  async finish(): Promise<SurfaceOperationResult<SurfaceOutputResult>> {
    this.ending = true;
    this.finishing = this.captureFinishOutput(() => this.finishOutput());
    return await this.finishing;
  }

  async sendPlain(
    text: string,
    attachments: readonly SurfaceAttachment[],
  ): Promise<SurfaceOperationResult<SurfaceOutputResult>> {
    this.textAcc = text;
    this.pendingAttachments = [...attachments];
    return await this.captureFinishOutput(async () =>
      this.completeFinalReply(await this.postFinalReplyPlain()),
    );
  }

  async sendEmbeds(
    text: string,
    attachments: readonly SurfaceAttachment[],
  ): Promise<SurfaceOperationResult<SurfaceOutputResult>> {
    this.textAcc = text;
    this.pendingAttachments = [...attachments];
    return await this.captureFinishOutput(async () =>
      this.completeFinalReply(await this.postFinalReplyEmbeds()),
    );
  }

  private async captureFinishOutput(
    effect: () => Promise<SurfaceOutputResult>,
  ): Promise<SurfaceOperationResult<SurfaceOutputResult>> {
    const finished = await captureDiscordOutputOperation("finish-output", effect);
    if (this.created.length === 0) return finished;
    return finished.mapError(
      (error) =>
        new SurfaceOperationPartiallyCompleted({
          platform: "discord",
          operation: "finish-output",
          created: this.created[this.created.length - 1]!,
          message: `Discord output partially completed: ${error.message}`,
        }),
    );
  }

  private async completeFinalReply(finalReply: {
    created: MsgRef[];
    lastMsg: Message;
  }): Promise<SurfaceOutputResult> {
    const attachmentCreated = await this.attachPendingAttachmentsToFinalMessage(finalReply.lastMsg);
    return {
      created: [...finalReply.created, ...attachmentCreated],
      last:
        attachmentCreated.at(-1) ??
        asDiscordMsgRef(finalReply.lastMsg.channelId, finalReply.lastMsg.id),
    };
  }

  private async postPreviewModeReply(): Promise<{ created: MsgRef[]; lastMsg: Message }> {
    const hasOnlyFiles = !this.textAcc.trim() && this.pendingAttachments.length > 0;
    return this.deps.outputPreviewModeFinalStyle === "plain" || hasOnlyFiles
      ? await this.postFinalReplyPlain()
      : await this.postFinalReplyEmbeds();
  }

  private async showFinalText(): Promise<void> {
    await this.startOnce();
    this.done.resolve();
    await this.running;
  }

  private async finishOutput(): Promise<SurfaceOutputResult> {
    this.finalRetries = new RetryBudget(this.deps.retryClock);

    const previewStartedAt = performance.now();
    await this.stopPreviewTimer();
    // A message of an earlier start of Core is only deleted, so it does not need the text first.
    const isRecovered = !this.running && this.messages.find(this.livePart(0))?.ref !== undefined;
    if (this.isPreviewMode() && !this.isPreviewWithheld() && !isRecovered)
      await this.displayBestEffort(() => this.showFinalText());
    const hasOnlyFiles =
      !this.running && !this.hasDisplayContent() && this.pendingAttachments.length > 0;
    if (!this.isPreviewMode() && !hasOnlyFiles) {
      await this.retryFinal(() => this.discardUnrecordedAnswer());
      this.keepsCancelButton = this.messages.list().some(({ part }) => part === null);
      await this.retryFinal(() => this.startOnce());
      await this.showFinalText();
      await this.removeDiscarded(() => true);
    }
    if (this.deps.markdownTableRender?.style === "image") {
      outputLogger.debug("table_image.output.preview.settled", {
        requestId: this.deps.opts?.requestId,
        durationMs: performance.now() - previewStartedAt,
      });
    }

    if (this.isPreviewMode() || hasOnlyFiles) {
      // The preview stays until the final reply lands, so a failed reply never leaves the
      // channel without any visible output.
      const [finalReplySettled] = await Promise.allSettled([this.postPreviewModeReply()]);
      if (finalReplySettled.status === "rejected") {
        if (finalReplySettled.reason instanceof Error) throw finalReplySettled.reason;
        throw new DiscordOutputInvariantViolation({
          message: "Discord final reply rejected with a non-Error value",
        });
      }
      const reply = await this.completeFinalReply(finalReplySettled.value);
      await this.searchOrComeBack(() => this.discardUnrecordedAnswer());
      await this.searchOrComeBack(() => this.discardUnrecordedLiveMessages());
      this.messages.discard(({ part }) => !this.isPartOfAnswer(part!));
      await this.removeDiscarded(() => true);
      return reply;
    }

    await this.removeCancelButton();

    const { sessionRef } = this.deps;
    if (isDiscordSessionRef(sessionRef) && this.pendingAttachments.length > 0) {
      const replyTo = this.lastMsg ?? this.firstMsg;
      if (!replyTo) {
        throw new DiscordOutputInvariantViolation({
          message: "DiscordOutputStream missing reply anchor",
        });
      }
      await this.attachPendingAttachmentsToFinalMessage(replyTo);
    }

    await this.searchOrComeBack(() => this.discardUnrecordedLiveMessages());
    this.messages.discard(({ part }) => !this.isPartOfAnswer(part!));
    await this.removeDiscarded(() => true);
    await this.removeLeftButtons();

    const last = this.created.at(-1);
    if (!last) {
      throw new DiscordOutputInvariantViolation({
        message: "DiscordOutputStream produced no messages",
      });
    }

    return {
      created: this.created.filter((ref) => !this.messages.wasRemoved(ref)),
      last,
    };
  }

  private isPartOfAnswer(part: string): boolean {
    if (this.postedParts.has(part)) return true;
    const [kind, lane, index] = part.split(":");
    if (this.deps.opts?.mayLackFiles && (kind === "files" || kind === "notice")) return true;
    const isInlinePart = kind === "text" || kind === "files" || kind === "notice";
    if (this.isPreviewMode() || !isInlinePart) return false;
    if (Number(lane) !== this.lane) return Number(lane) < this.lane;
    // A text that got shorter leaves messages behind that show what the run has taken back.
    const shown = this.embedPusher?.shownMessages() ?? (this.firstMsg ? 1 : 0);
    return kind === "text" && Number(index) < shown;
  }

  private async removeCancelButton(): Promise<void> {
    if (!this.firstMsg || !this.cancelCustomId) return;
    const edited = await this.editShown(this.firstMsg, { components: [] });
    if (edited.kind === "failed") this.messages.recheckIn(0);
  }

  /** What an earlier start was writing keeps its text and says that the rest is lost. False asks for another attempt. */
  private async endLeftMessages(): Promise<boolean> {
    const ofLane = this.livePart(0).slice(0, -1);
    let isEnded = true;
    for (const { part, ref } of this.messages.list()) {
      if (ref && part?.startsWith(ofLane)) isEnded = (await this.endLeftMessage(ref)) && isEnded;
    }
    return isEnded;
  }

  /** An earlier start can have left a button in another lane, or in the other output mode. */
  private async removeLeftButtons(complete = false): Promise<void> {
    if (!this.deps.opts?.mayBePosted) return;
    for (const { part, ref } of this.messages.list()) {
      if (!ref || !part || !isLivePart(part) || ref.messageId === this.firstMsg?.id) continue;
      const fetched = await captureDiscordCall(() =>
        this.retryFinal(() => this.fetchPosted(ref, { force: true })),
      );
      const isEnded = await fetched.match({
        ok: async (message) => {
          if (!message) return true;
          const edit =
            complete && part.startsWith("text:") ? endStreamingEdit(message, "complete") : null;
          if (!edit && message.components.length === 0) return true;
          return (await this.editShown(message, { ...edit, components: [] })).kind !== "failed";
        },
        err: async () => false,
      });
      if (!isEnded) this.messages.recheckIn(0);
    }
  }

  private async endLeftMessage(ref: MsgRef): Promise<boolean> {
    // The cache can still have a finished answer as it was before its last edit.
    const fetched = await captureDiscordCall(() =>
      this.retryFinal(() => this.fetchPosted(ref, { force: true })),
    );
    const message = fetched.unwrapOr(undefined);
    if (!message) return message === null;
    const lostRest = endStreamingEdit(message, "lost");
    if (!lostRest && message.components.length === 0) return true;
    const edited = await this.editShown(message, { ...lostRest, components: [] });
    return edited.kind !== "failed";
  }

  /** During `finish`, this ends the wait for another attempt. A finished output stays as it is. */
  async abort(_reason?: string): Promise<SurfaceOperationResult<void>> {
    this.finalRetries.cancel();
    const finished = await this.finishing;
    if (finished?.isOk()) return Result.ok(undefined);
    return await captureDiscordOutputOperation("abort-output", () => this.abortOutput(_reason));
  }

  /** An answer that failed to post must not appear after all, so only its cancel shows. */
  private setUnseenCancelText(): void {
    this.textBeforeCancel = this.getRenderedText("terminal");
    const unseenText = this.finishing ? "" : this.textAcc.trimEnd();
    this.textAcc = unseenText ? `${unseenText}\n\nCancelled.` : "Cancelled.";
    this.previewTextAcc = this.textAcc;
  }

  private async attachFilesOfAborted(target: Message): Promise<void> {
    const attached = await captureDiscordCall(() =>
      this.attachPendingAttachmentsToFinalMessage(target, true),
    );
    attached.tapError((error) => {
      this.noteDisplayFailure(error);
      // An abort does not wait for another attempt, so a later output attaches them.
      if (discordRetryAfterMs(error) !== null) this.messages.recheckIn(0);
    });
  }

  private async abortOutput(reason?: string): Promise<void> {
    this.ending = true;
    const isReanchor = reason === "reanchor" || reason === "reanchor_interrupt";
    const isCancel = reason === "cancel";
    const reanchorPlaceholder =
      reason === "reanchor_interrupt" ? "*Interrupted...*" : "*Steering...*";

    await this.stopPreviewTimer();
    // The next output shows all of it again, and deletes this preview when it is done.
    const isMovedPreview = isReanchor && this.isPreviewMode();
    if (isMovedPreview && !this.running) return;
    if (isCancel) {
      await this.searchOrComeBack(() => this.discardUnrecordedAnswer());
    }
    const keepsEarlier = isCancel ? await this.keepEarlierAnswer() : false;
    if (keepsEarlier) return await this.endBehindEarlierAnswer();
    const isUnseenCancel = isCancel && this.isPreviewWithheld();

    if (isUnseenCancel) this.setUnseenCancelText();
    if (isCancel && this.textAcc.trim().length === 0) this.textAcc = "Cancelled.";
    // The preview is all that stays, also of a text that only the final reply would have.
    if (isCancel && !this.finishing) this.previewTextAcc = this.textAcc;

    const isStartOverdue = this.isRecoveryOverdue && !this.finishing;
    const cancelNeedsMessage =
      isCancel &&
      (this.pendingAttachments.length > 0 ||
        isUnseenCancel ||
        this.messages.list().some(({ part }) => part !== null && isLivePart(part)));
    if ((isStartOverdue || cancelNeedsMessage) && !this.firstMsg) {
      // Ensure there is a message that shows the cancel or the text no push could show, and that
      // anchors buffered attachments.
      await this.displayBestEffort(() => this.startOnce());
    }

    if (isReanchor) {
      if (!this.isPreviewMode()) {
        this.messages.leaveText(this.lane, this.getRenderedText("terminal"));
      }
      if (this.textAcc.trim().length === 0) {
        this.textAcc = reanchorPlaceholder;
      }
      if (this.usesFlatPreviewFinalText() && this.previewTextAcc.trim().length === 0) {
        this.previewTextAcc = reanchorPlaceholder;
      }

      // Ensure the placeholder message exists so we can "freeze" it.
      await this.displayBestEffort(() => this.startOnce());
    }

    this.done.resolve();
    await this.displayBestEffort(async () => await (this.running ?? undefined));
    let isShown = this.firstMsg !== null || !(isReanchor || isStartOverdue || cancelNeedsMessage);
    if (this.displayFailed) {
      // An answer that failed, or whose last write was cancelled, must not appear after all.
      const answerEnded = reason === "failed" || this.finishing !== null;
      await this.displayBestEffort(async () => {
        const settled = await (answerEnded
          ? this.embedPusher?.freeze()
          : this.embedPusher?.settle());
        isShown &&= settled ?? true;
      });
    }

    if ((isReanchor || isCancel) && this.firstMsg && !this.embedPusher) {
      const edited = await this.editShown(this.firstMsg, {
        content: toPreviewTail(
          isReanchor
            ? this.getStreamingDisplayText(false) || reanchorPlaceholder
            : this.textAcc || "Cancelled.",
        ),
      });
      isShown &&= edited.kind !== "failed";
    }

    if (this.firstMsg && this.cancelCustomId) {
      const edited = await this.editShown(this.firstMsg, { components: [] });
      isShown &&= edited.kind !== "failed";
    }
    if (reason === "failed" && !this.firstMsg) isShown &&= await this.endLeftMessages();
    if (isMovedPreview) return;
    if (!isShown) this.messages.recheckIn(0);

    if (isReanchor || isCancel) {
      const { sessionRef } = this.deps;
      if (isDiscordSessionRef(sessionRef) && this.pendingAttachments.length > 0) {
        const replyTo = this.lastMsg ?? this.firstMsg;
        if (replyTo) await this.attachFilesOfAborted(replyTo);
      }
    }
    const replaced = new Set<string>();
    if (this.embedPusher && !this.isPreviewMode()) {
      const ofLane = this.livePart(0).slice(0, -1);
      const isSurplus = ({ part }: AnswerMessage) =>
        part !== null && part.startsWith(ofLane) && !this.isPartOfAnswer(part);
      for (const message of this.messages.list().filter(isSurplus)) {
        if (isShown) replaced.add(message.key);
      }
      this.messages.discard(isSurplus);
    }
    // An earlier start of Core can have posted the final reply before it learned of the cancel.
    const isCancelShown = isCancel && this.firstMsg !== null && isShown && keepsEarlier !== null;
    if (isCancelShown && this.isPreviewMode()) {
      this.messages.discard(
        ({ part }) => part!.startsWith("final:") && !this.isPartOfAnswer(part!),
      );
    }
    // The last preview has all that the ones above the steering messages have.
    if ((isCancel || reason === "failed") && this.firstMsg && this.isPreviewMode()) {
      const live = this.livePart(0);
      this.messages.discard(({ part }) => part!.startsWith("preview:") && part !== live);
    }
    if (!isReanchor) await this.searchOrComeBack(() => this.discardUnrecordedLiveMessages());
    if (keepsEarlier === null) this.messages.recheckIn(0);
    const isReplaced = isCancelShown || reason === "skip" || reason === "superseded";
    await this.removeDiscarded((key) => isReplaced || replaced.has(key));
    if (!isReanchor) await this.removeLeftButtons(reason === "skip");
  }
}

export async function sendDiscordStyledMessage(params: {
  client: Client;
  sessionRef: SessionRef;
  content: ContentOpts;
  opts?: StartOutputOpts;
  rewriteText?: (text: string) => string;
  markdownTableRender?: MarkdownTableRenderOptions;
  markdownMathRender?: DiscordMarkdownMathRenderOptions;
  outputNotification?: boolean;
}): Promise<SurfaceOperationResult<MsgRef>> {
  const { text, attachments } = normalizeContent(params.content);
  const out = new DiscordOutputStream({
    client: params.client,
    sessionRef: params.sessionRef,
    opts: params.opts,
    rewriteText: params.rewriteText,
    markdownTableRender: params.markdownTableRender,
    markdownMathRender: params.markdownMathRender,
    outputMode: "inline",
    outputNotification: params.outputNotification,
    reasoningDisplayMode: "none",
    workingIndicators: ["Working"],
  });

  const sent =
    params.content.style === "plain"
      ? await out.sendPlain(text, attachments)
      : await out.sendEmbeds(text, attachments);
  return sent.map((value) => value.last);
}
