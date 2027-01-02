import { Colors, EmbedBuilder, type Message, type MessageEditOptions } from "discord.js";
import { setTimeout } from "node:timers/promises";
import { Result, TaggedError, type Result as ResultType } from "better-result";

import { chunkMarkdownForEmbeds } from "./markdown-chunker";

export type EmbedEditOutcome =
  | { readonly kind: "edited" }
  | { readonly kind: "not-found" }
  | { readonly kind: "failed"; readonly cause: Error };

export type EditEmbedMessage = (
  msg: Message,
  options: Parameters<Message["edit"]>[0],
) => Promise<EmbedEditOutcome>;

export const STREAMING_INDICATOR = " ⚪";
const EDIT_DELAY_MS = 250;
// Discord blocks an address that sends too many refused requests.
const FAILED_TICK_DELAY_MS = 2_000;
export const CLOSING_TAG_BUFFER = 10;
const PROGRESS_HEARTBEAT_MS = 5_000;

const EMBED_COLOR_COMPLETE = Colors.Blue;
const EMBED_COLOR_INCOMPLETE = Colors.Yellow;

export const REPLYING_PLACEHOLDER = "*Replying...*";
const EMPTY_DESCRIPTION = "*<empty_string>*";
const LOST_REST_NOTE = "*The rest of this answer was lost.*";

const PROGRESS_FIELD_MAX_CHARS = 1024;
const PROGRESS_FIELD_TITLE_MAX_CHARS = 256;
const PROGRESS_ACTION_MAX_LINES = 5;

export class DiscordEmbedPusherInvariant extends TaggedError("DiscordEmbedPusherInvariant")<{
  readonly message: string;
}> {}

/** Carries the Discord error so the output stream can classify it. */
export class DiscordEmbedSyncFailed extends TaggedError("DiscordEmbedSyncFailed")<{
  readonly message: string;
  readonly cause: Error;
}> {}

type EmbedPusherError = DiscordEmbedPusherInvariant | DiscordEmbedSyncFailed;

type EmbedPushStep =
  | { readonly kind: "continue" }
  | { readonly kind: "delay" }
  | { readonly kind: "settled" }
  | { readonly kind: "failed-tick"; readonly error: DiscordEmbedSyncFailed }
  | { readonly kind: "failed"; readonly error: DiscordEmbedSyncFailed };

function clampWithEllipsis(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  return `${text.slice(0, maxChars - 1)}…`;
}

function buildActionsValue(lines: readonly string[]): string {
  const clamped = lines.slice(-PROGRESS_ACTION_MAX_LINES);
  return clampWithEllipsis(clamped.join("\n"), PROGRESS_FIELD_MAX_CHARS);
}

export function buildProgressFieldValue(input: {
  reasoningValue?: string | null;
  actionsValue?: string | null;
}): string {
  const actionRows = input.actionsValue
    ? input.actionsValue.split("\n").slice(-PROGRESS_ACTION_MAX_LINES)
    : [];
  const reasoningRows = input.reasoningValue ? input.reasoningValue.split("\n") : [];
  // Detailed reasoning is a separate product lane and must not consume action-row capacity.
  let rows = actionRows;
  if (reasoningRows.length > 0) {
    rows = actionRows.length > 0 ? [...reasoningRows, "", ...actionRows] : reasoningRows;
  }
  return rows.length > 0 ? clampWithEllipsis(rows.join("\n"), PROGRESS_FIELD_MAX_CHARS) : "\u200b";
}

function buildStatsValue(line: string): string {
  const wrapped = line.startsWith("*") && line.endsWith("*") ? line : `*${line}*`;
  const maxLength = 1024;
  const overflow = "...*";
  if (wrapped.length <= maxLength) return wrapped;
  return wrapped.slice(0, maxLength - overflow.length) + overflow;
}

function buildEmbed(params: {
  description: string;
  color: number;
  progressTitle?: string | null;
  reasoningValue?: string | null;
  actionsValue?: string | null;
  statsLine?: string | null;
  isStreaming: boolean;
}): EmbedBuilder {
  const emb = new EmbedBuilder();
  emb.setDescription(params.description || EMPTY_DESCRIPTION);
  emb.setColor(params.color);

  if (params.isStreaming && params.progressTitle) {
    const progressFieldValue = buildProgressFieldValue({
      reasoningValue: params.reasoningValue,
      actionsValue: params.actionsValue,
    });

    emb.addFields({
      name: clampWithEllipsis(params.progressTitle, PROGRESS_FIELD_TITLE_MAX_CHARS),
      value: progressFieldValue,
      inline: false,
    });
  }

  if (!params.isStreaming && params.statsLine) {
    emb.addFields({
      name: " ",
      value: buildStatsValue(params.statsLine),
      inline: false,
    });
  }

  return emb;
}

function addStreamingIndicator(chunk: string): string {
  const lines = chunk.split("\n");
  for (let j = lines.length - 1; j >= 0; j--) {
    const trimmed = (lines[j] ?? "").trim();
    if (trimmed.length === 0) continue;

    if (trimmed === "```" || trimmed === "$$") {
      return chunk + "\n" + STREAMING_INDICATOR.trimStart();
    }
    break;
  }

  return chunk + STREAMING_INDICATOR;
}

/** What ends a message that an earlier process was still writing, or null when it is not such a message. */
export function endStreamingEdit(
  { content, embeds }: Message,
  end: "complete" | "lost",
): Pick<MessageEditOptions, "content" | "embeds"> | null {
  if (content === REPLYING_PLACEHOLDER && end === "lost") return { content: LOST_REST_NOTE };
  const unfinished = embeds.find(({ color }) => color === EMBED_COLOR_INCOMPLETE);
  if (!unfinished) return null;
  const shown = unfinished.description ?? "";
  const text = shown.endsWith(STREAMING_INDICATOR.trimStart())
    ? shown.slice(0, -STREAMING_INDICATOR.trimStart().length).trimEnd()
    : shown;
  const hasText = text !== "" && text !== EMPTY_DESCRIPTION;
  const embed = new EmbedBuilder().setColor(EMBED_COLOR_COMPLETE);
  if (end === "complete") return hasText ? { embeds: [embed.setDescription(text)] } : null;
  if (!hasText) return { embeds: [embed.setDescription(LOST_REST_NOTE)] };
  // A field has room below the longest text, and stands outside its code blocks.
  return { embeds: [embed.setDescription(text).addFields({ name: " ", value: LOST_REST_NOTE })] };
}

type EmbedPusherParams = {
  createFirst: (emb: EmbedBuilder) => Promise<ResultType<Message, Error>>;
  createReply: (
    parent: Message,
    emb: EmbedBuilder,
    index: number,
  ) => Promise<ResultType<Message, Error>>;
  /** True when the next create can return the message of an earlier attempt, with its content. */
  repeatsCreate?: (index: number) => boolean;
  replaceBeforeEnd?: (message: Message, index: number) => boolean;
  getContent: (isStreaming: boolean) => string;
  getProgressTitle?: () => string | null;
  getReasoningValue?: () => string | null;
  shouldHeartbeatProgress?: () => boolean;
  getActionsLines: () => readonly string[];
  getStatsLine?: () => string | null;
  getMaxLength: (isStreaming: boolean) => number;
  streamDone: Promise<void>;
  startFinished?: boolean;
  editMessage: EditEmbedMessage;
  /** With this, a failure before the stream is done only costs its tick. */
  onFailedTick?: (error: DiscordEmbedSyncFailed) => void;
  /** Waits before the last tick is repeated, or resolves to false to give up. */
  waitToRepeatLastTick?: (cause: Error) => Promise<boolean>;
  /** Used for surface controls (e.g. Cancel buttons) that must persist across edits. */
  getFirstMessageEditExtras?: (isStreaming: boolean) => Partial<MessageEditOptions>;
};

type EmbedPusherResult = ResultType<{ lastMsg: Message }, EmbedPusherError>;

export type EmbedPusher = {
  run(): Promise<EmbedPusherResult>;
  /** Tries once more to show the finished content after `run` has failed, and tells whether it is shown. */
  settle(): Promise<boolean>;
  /** Removes the streaming indicator from what is shown, adds nothing, and tells whether it is gone. */
  freeze(): Promise<boolean>;
  /** How many messages the content takes. The ones after them show content that was withdrawn. */
  shownMessages(): number;
};

export function createEmbedPusher(params: EmbedPusherParams): EmbedPusher {
  let streaming = !params.startFinished;
  void params.streamDone.then(() => {
    streaming = false;
  });

  const chunkMessages: Message[] = [];
  let shownMessages = 0;

  const sentDescriptions: string[] = [];
  const sentColors: number[] = [];
  const sentProgressTitle: string[] = [];
  const sentReasoning: string[] = [];
  const sentActions: string[] = [];
  const sentStats: string[] = [];

  let lastProgressHeartbeatAt = 0;

  const syncToDiscord = async (
    content: string,
  ): Promise<ResultType<boolean, DiscordEmbedSyncFailed>> => {
    const maxChunkLength = params.getMaxLength(false);
    const maxLastChunkLength = params.getMaxLength(true);

    let displayChunks = chunkMarkdownForEmbeds(content, {
      maxChunkLength,
      maxLastChunkLength,
      completeLastChunk: true,
    });

    const progressTitle = params.getProgressTitle?.() ?? null;
    const reasoningValue = params.getReasoningValue?.() ?? null;
    const shouldHeartbeatProgress = params.shouldHeartbeatProgress?.() ?? false;
    const heartbeatDue =
      streaming &&
      shouldHeartbeatProgress &&
      Date.now() - lastProgressHeartbeatAt >= PROGRESS_HEARTBEAT_MS;
    const actionsLines = params.getActionsLines();
    const statsLine = params.getStatsLine?.() ?? null;

    // Allow progress / stats to render before any text is produced, and after all of it was withdrawn.
    if (
      displayChunks.length === 0 &&
      (chunkMessages.length > 0 ||
        !!progressTitle ||
        !!reasoningValue ||
        actionsLines.length > 0 ||
        !!statsLine)
    ) {
      displayChunks = [""];
    }
    shownMessages = displayChunks.length;

    if (displayChunks.length === 0) return Result.ok(false);

    let didUpdate = false;

    for (let i = 0; i < displayChunks.length; i++) {
      const chunk = displayChunks[i] ?? "";
      const isLast = i === displayChunks.length - 1;
      const showStreamIndicator = streaming && isLast;

      const description = showStreamIndicator ? addStreamingIndicator(chunk) : chunk;
      const color = showStreamIndicator ? EMBED_COLOR_INCOMPLETE : EMBED_COLOR_COMPLETE;
      const statsLineForChunk = !showStreamIndicator && isLast ? statsLine : null;
      const progressTitleForChunk = showStreamIndicator ? progressTitle : null;
      const reasoningValueForChunk = showStreamIndicator ? reasoningValue : null;
      const nowMs = Date.now();
      const shouldForceProgressHeartbeat =
        heartbeatDue && showStreamIndicator && Boolean(progressTitleForChunk);
      const actionsValueForChunk =
        showStreamIndicator && actionsLines.length > 0 ? buildActionsValue(actionsLines) : "";

      const emb = buildEmbed({
        description,
        color,
        progressTitle: progressTitleForChunk,
        reasoningValue: reasoningValueForChunk,
        actionsValue: actionsValueForChunk,
        statsLine: statsLineForChunk,
        isStreaming: showStreamIndicator,
      });

      const firstExtras =
        i === 0 && params.getFirstMessageEditExtras
          ? params.getFirstMessageEditExtras(streaming)
          : undefined;

      const recordSent = () => {
        sentDescriptions[i] = description;
        sentColors[i] = color;
        sentProgressTitle[i] = progressTitleForChunk ?? "";
        sentReasoning[i] = reasoningValueForChunk ?? "";
        sentActions[i] = actionsValueForChunk;
        sentStats[i] = statsLineForChunk ?? "";
        if (showStreamIndicator && progressTitleForChunk) {
          lastProgressHeartbeatAt = nowMs;
        }
        didUpdate = true;
      };
      const createChunkMessage = async (): Promise<ResultType<void, DiscordEmbedSyncFailed>> => {
        const repeated = params.repeatsCreate?.(i) ?? false;
        const created =
          i === 0
            ? await params.createFirst(emb)
            : await params.createReply(chunkMessages[i - 1]!, emb, i);
        return created
          .map((msg) => {
            chunkMessages[i] = msg;
            didUpdate = true;
            if (!repeated) recordSent();
          })
          .mapError(
            (cause) =>
              new DiscordEmbedSyncFailed({
                message: "startEmbedPusher failed to send a message",
                cause,
              }),
          );
      };

      if (
        i >= chunkMessages.length ||
        (!showStreamIndicator && params.replaceBeforeEnd?.(chunkMessages[i]!, i))
      ) {
        const created = await createChunkMessage();
        if (created.isErr()) return Result.err(created.error);
        continue;
      }

      const sentTitle = sentProgressTitle[i] ?? "";
      const nextTitle = progressTitleForChunk ?? "";
      // The title carries an elapsed-seconds counter, so a title-only change waits for the
      // heartbeat instead of editing every second.
      const titleNeedsPush = sentTitle !== nextTitle && (sentTitle === "" || nextTitle === "");
      if (
        sentDescriptions[i] === description &&
        sentColors[i] === color &&
        !titleNeedsPush &&
        sentReasoning[i] === (reasoningValueForChunk ?? "") &&
        sentActions[i] === actionsValueForChunk &&
        sentStats[i] === (statsLineForChunk ?? "") &&
        !shouldForceProgressHeartbeat
      ) {
        continue;
      }

      const target = chunkMessages[i]!;
      const edited = await params.editMessage(target, { embeds: [emb], ...firstExtras });
      switch (edited.kind) {
        case "edited":
          recordSent();
          continue;
        case "not-found": {
          // Someone deleted this chunk mid-stream; keep the output going in a fresh message.
          const recreated = await createChunkMessage();
          if (recreated.isErr()) return Result.err(recreated.error);
          continue;
        }
        case "failed":
          return Result.err(
            new DiscordEmbedSyncFailed({
              message: `startEmbedPusher failed to edit message ${target.id}`,
              cause: edited.cause,
            }),
          );
      }
    }

    return Result.ok(didUpdate);
  };

  const pushUntilSettled = async (): Promise<ResultType<void, DiscordEmbedSyncFailed>> => {
    while (true) {
      const contentWasStreaming = streaming;
      const content = params.getContent(contentWasStreaming);
      const synced = await syncToDiscord(content);
      const step = synced.match<EmbedPushStep>({
        err: (error) => ({
          kind: contentWasStreaming && params.onFailedTick ? "failed-tick" : "failed",
          error,
        }),
        ok: (didUpdate) => {
          if (!streaming) {
            return contentWasStreaming || didUpdate ? { kind: "continue" } : { kind: "settled" };
          }
          return { kind: "delay" };
        },
      });

      switch (step.kind) {
        case "failed":
          if (await params.waitToRepeatLastTick?.(step.error.cause)) break;
          return Result.err(step.error);
        case "failed-tick":
          params.onFailedTick?.(step.error);
          await Promise.race([
            params.streamDone,
            setTimeout(FAILED_TICK_DELAY_MS, undefined, { ref: false }),
          ]);
          break;
        case "settled":
          return Result.ok(undefined);
        case "delay":
          await setTimeout(EDIT_DELAY_MS);
          break;
        case "continue":
          break;
      }
    }
  };

  return {
    run: async () => {
      const pushed = await pushUntilSettled();
      return pushed.andThen(() => {
        const lastMsg = chunkMessages.at(-1);
        if (!lastMsg) {
          return Result.err(
            new DiscordEmbedPusherInvariant({ message: "startEmbedPusher produced no messages" }),
          );
        }
        return Result.ok({ lastMsg });
      });
    },
    settle: async () => {
      if (chunkMessages.length === 0) return true;
      const synced = await syncToDiscord(params.getContent(false));
      return synced.match({ ok: () => true, err: () => false });
    },
    freeze: async () => {
      const index = sentColors.indexOf(EMBED_COLOR_INCOMPLETE);
      const message = chunkMessages[index];
      if (!message) return true;
      const description = sentDescriptions[index]!.slice(0, -STREAMING_INDICATOR.length);
      const edited = await params.editMessage(message, {
        embeds: [buildEmbed({ description, color: EMBED_COLOR_COMPLETE, isStreaming: false })],
      });
      return edited.kind !== "failed";
    },
    shownMessages: () => shownMessages,
  };
}
