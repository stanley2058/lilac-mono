import type { DisplayMessage } from "@stanley2058/lilac-client-protocol";
import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import type { CoreConfig } from "@stanley2058/lilac-utils";
import type { ModelMessage } from "ai";
import { Result } from "better-result";
import { compareSnowflakes } from "./discord-message-position";

import {
  SurfaceInvalidInput,
  SurfaceOperationUnsupported,
  SurfacePermissionDenied,
  SurfaceUnavailable,
  hasSurfaceChannelScopeResolver,
  type SurfaceAdapter,
  type SurfaceOperation,
} from "@stanley2058/lilac-surface-contracts/adapter";
import { projectDiscordMessage } from "@stanley2058/lilac-discord-store/discord-message-projection";
import { formatDiscordMessageRequestId } from "@stanley2058/lilac-surface-contracts/request-ids";
import { nativeThreadId } from "@stanley2058/lilac-surface-contracts/native/native-protocol";
import {
  boundTimelineText,
  pageTimeline,
  projectThreadTimeline,
  sliceTimelineItem,
  type SurfaceThreadControlPort,
  type ThreadReadInput,
  type ThreadInterruptResult,
  type ThreadReadResult,
  type ThreadSendResult,
  type ThreadTimelineItem,
} from "@stanley2058/lilac-surface-contracts/thread-control";
import type { SurfaceToolTargetRouting } from "@stanley2058/lilac-surface-contracts/protocol";
import type {
  DiscordSessionRef,
  SessionRef,
  SurfaceMessage,
} from "@stanley2058/lilac-surface-contracts/types";
import {
  bestEffortAliasForDiscordChannelId,
  discordToolTargetRouting,
  parseDiscordMessageTarget,
  shouldAllowDiscordChannel,
} from "@stanley2058/lilac-surface-contracts/discord/discord-tool-targets";
import {
  formatDiscordRelayText,
  newDiscordRelayNonce,
  type DiscordRelayPort,
  type DiscordRouterView,
} from "@stanley2058/lilac-discord-store/discord-relay";
import { buildDiscordUserAliasById, resolveBotMentionNames } from "./discord-request-router/common";
import { resolveDiscordThreadStarter } from "./discord-reference-enrichment";
import { composeDiscordThreadSegments } from "./request-composition";
import type { TranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";

const discordTargets: SurfaceToolTargetRouting<"discord"> = discordToolTargetRouting;

function unsupported(operation: SurfaceOperation, message: string) {
  return Result.err(new SurfaceOperationUnsupported({ platform: "discord", operation, message }));
}

function invalidRead(message: string) {
  return Result.err(
    new SurfaceInvalidInput({
      platform: "discord",
      operation: "list-messages",
      field: "id",
      message,
    }),
  );
}

function invalidSend(field: string, message: string) {
  return Result.err(
    new SurfaceInvalidInput({ platform: "discord", operation: "send-message", field, message }),
  );
}

/** Snowflake ids order messages exactly, even when two share a millisecond timestamp. */
function bySnowflake(a: SurfaceMessage, b: SurfaceMessage): number {
  return compareSnowflakes(a.ref.messageId, b.ref.messageId);
}

function timelineItem(
  message: SurfaceMessage,
  selfUserId: string,
  maxCharsPerItem: number,
  textOffset = 0,
  text = message.text,
): ThreadTimelineItem | null {
  if (message.deleted || !text.trim()) return null;
  const fromSelf = message.userId === selfUserId;
  return {
    id: message.ref.messageId,
    role: fromSelf ? "assistant" : "user",
    kind: "text",
    ...boundTimelineText(text, maxCharsPerItem, textOffset),
    ...(!fromSelf && message.userName ? { author: message.userName } : {}),
  };
}

/** A thread can be opened on a file alone, which has no text to show. */
function starterText(message: SurfaceMessage): string {
  if (message.text.trim()) return message.text;
  const names = projectDiscordMessage(message).attachments.map((file) => file.filename ?? "file");
  return names.length > 0 ? `[attachments: ${names.join(", ")}]` : message.text;
}

export type ProjectDiscordDisplayMessages = (
  messages: readonly (StoredMessageV1 | ModelMessage)[],
) => DisplayMessage[];

/**
 * Reads use the same channel allowlist as the surface message tools, because Lilac has no per-user
 * Discord read access to check. A send from a native run posts a relay message that mentions the
 * bot, so the channel's router steers its running request or starts one, as it would for that
 * user's own mention.
 */
export function createDiscordThreadControl(input: {
  readonly adapter: SurfaceAdapter;
  readonly getConfig: () => Promise<CoreConfig>;
  readonly projectDisplayMessages: ProjectDiscordDisplayMessages;
  readonly relay?: DiscordRelayPort;
  readonly router?: DiscordRouterView;
  readonly transcriptStore?: () => TranscriptStore | undefined;
}): SurfaceThreadControlPort {
  const { adapter, getConfig, relay } = input;

  async function resolveChannel(threadId: string) {
    const resolved = await discordTargets.resolveSession({
      selector: threadId,
      adapter,
      getConfig,
    });
    return resolved.mapError(
      (error) =>
        new SurfaceInvalidInput({
          platform: "discord",
          operation: "list-messages",
          field: "id",
          message: error.message,
        }),
    );
  }

  async function threadName(threadId: string): Promise<string | undefined> {
    if (!hasSurfaceChannelScopeResolver(adapter)) return undefined;
    return (await adapter.fetchChannelScope(threadId))?.name;
  }

  async function headerFor(
    { channelId, parentChannelId }: DiscordSessionRef,
    config: CoreConfig,
  ): Promise<Pick<ThreadReadResult, "threadId" | "title" | "parentThreadId">> {
    const name = parentChannelId ? await threadName(channelId) : undefined;
    const alias = bestEffortAliasForDiscordChannelId({ channelId, cfg: config });
    return {
      threadId: channelId,
      title: name ?? (alias ? `#${alias}` : channelId),
      ...(parentChannelId ? { parentThreadId: parentChannelId } : {}),
    };
  }

  /** The message a thread was opened on keeps the id of its place in the thread, so refs work. */
  async function readableItem(
    message: SurfaceMessage,
    config: CoreConfig,
    selfUserId: string,
    maxChars: number,
    textOffset?: number,
  ): Promise<ThreadTimelineItem | null> {
    const resolved = await resolveDiscordThreadStarter({
      adapter,
      allowChannel: (channel) => shouldAllowDiscordChannel({ cfg: config, ...channel }),
      message,
    });
    const shown = resolved.unwrapOr(message);
    const text = shown === message ? message.text : starterText(shown);
    const item = timelineItem(shown, selfUserId, maxChars, textOffset, text);
    return item && { ...item, id: message.ref.messageId };
  }

  async function readItem(
    sessionRef: DiscordSessionRef,
    item: NonNullable<ThreadReadInput["item"]>,
    maxChars: number,
    config: CoreConfig,
  ) {
    return Result.gen(async function* () {
      const message = yield* Result.await(
        adapter.readMsg({
          platform: "discord",
          channelId: sessionRef.channelId,
          messageId: item.id,
        }),
      );
      const self = yield* Result.await(selfUserId());
      const read =
        message && (await readableItem(message, config, self, maxChars, item.textOffset));
      return Result.ok({
        ...(await headerFor(sessionRef, config)),
        activeRunId: null,
        items: read ? [read] : [],
        hasMore: false,
      });
    });
  }

  /** A deleted message still marks the place. */
  async function listAround(sessionRef: SessionRef, messageId: string, limit: number) {
    return Result.gen(async function* () {
      if (!/^\d+$/u.test(messageId)) return invalidRead(`No Discord message ${messageId}`);
      const olderLimit = Math.floor((limit - 1) / 2);
      // One more than the page holds shows whether older messages remain.
      const olderAndOne = yield* Result.await(
        adapter.listMsg(sessionRef, { limit: olderLimit + 1, beforeMessageId: messageId }),
      );
      const older = [...olderAndOne]
        .sort(bySnowflake)
        .slice(Math.max(0, olderAndOne.length - olderLimit));
      const newer = yield* Result.await(
        adapter.listMsg(sessionRef, {
          limit: limit - older.length,
          afterMessageId: String(BigInt(messageId) - 1n),
        }),
      );
      return Result.ok({
        messages: [...older, ...newer],
        hasMore: olderAndOne.length > olderLimit,
      });
    });
  }

  async function listPage(sessionRef: SessionRef, read: ThreadReadInput) {
    if (read.around) return await listAround(sessionRef, read.around, read.limit);
    const listed = await adapter.listMsg(sessionRef, {
      limit: read.limit,
      ...(read.before ? { beforeMessageId: read.before } : {}),
      ...(read.after ? { afterMessageId: read.after } : {}),
    });
    // The message an `after` cursor names is itself older than the page.
    return listed.map((messages) => ({
      messages,
      hasMore: Boolean(read.after) || messages.length >= read.limit,
    }));
  }

  async function selfUserId() {
    const self = await Result.tryPromise({
      try: () => adapter.getSelf(),
      catch: (cause) =>
        new SurfaceUnavailable({
          platform: "discord",
          operation: "list-messages",
          message: `Discord identity is unavailable: ${String(cause)}`,
        }),
    });
    return self.map((value) => value.userId);
  }

  /**
   * The Lilac thread that a reply to this message continues, as that reply's agent would see it:
   * user messages with their metadata line, then each request's transcript with its tool calls.
   * Items are named `<discord message id>.<part>` after the Discord message they came from.
   */
  async function readThread(
    sessionRef: DiscordSessionRef,
    messageId: string,
    read: ThreadReadInput,
    config: CoreConfig,
  ) {
    const { channelId } = sessionRef;
    return Result.gen(async function* () {
      const self = yield* Result.await(selfUserId());
      const segments = yield* Result.await(
        composeDiscordThreadSegments(adapter, {
          target: { platform: "discord", channelId, messageId },
          botUserId: self,
          botName: config.surface.discord.botName,
          botMentionNames: resolveBotMentionNames({ cfg: config, botUserId: self }),
          transcriptStore: input.transcriptStore?.(),
          discordUserAliasById: buildDiscordUserAliasById(config),
        }),
      );
      if (segments.length === 0)
        return invalidRead(`No Discord message ${messageId} in ${channelId}`);
      const display = segments.flatMap((segment) =>
        input.projectDisplayMessages(segment.messages).map((message) => ({
          ...message,
          id: `${segment.anchorMessageId}.${message.id}`,
        })),
      );
      const active = input.router?.activeRequest(channelId);
      const header = {
        ...(await headerFor(sessionRef, config)),
        threadId: `discord:${channelId}:${messageId}`,
        activeRunId:
          active && active.outputMessageIds.includes(messageId) ? active.requestId : null,
      };
      if (read.item) {
        const full = projectThreadTimeline(display, "activity", Number.MAX_SAFE_INTEGER);
        const items = sliceTimelineItem(full, read.item, read.maxCharsPerItem);
        return Result.ok({ ...header, items, hasMore: false });
      }
      const page = pageTimeline(
        projectThreadTimeline(display, read.view, read.maxCharsPerItem),
        read,
      );
      if (!page) return invalidRead("The cursor or message is not from this thread");
      return Result.ok({ ...header, ...page });
    });
  }

  return {
    async read(_caller, threadId, read) {
      return Result.gen(async function* () {
        const messageTarget = parseDiscordMessageTarget(threadId);
        const target = yield* Result.await(resolveChannel(messageTarget?.channelId ?? threadId));
        const { sessionRef } = target;
        const { channelId } = sessionRef;
        const config = target.config ?? (await getConfig());
        if (messageTarget)
          return await readThread(sessionRef, messageTarget.messageId, read, config);
        if (read.item) return await readItem(sessionRef, read.item, read.maxCharsPerItem, config);
        const { messages, hasMore } = yield* Result.await(listPage(sessionRef, read));
        const self = yield* Result.await(selfUserId());
        // Discord returns pages newest first; agents read oldest first, as on native.
        const ordered = [...messages].sort(bySnowflake);
        const items = await Promise.all(
          ordered.map((message) => readableItem(message, config, self, read.maxCharsPerItem)),
        );
        const first = ordered[0]?.ref.messageId;
        const last = ordered.at(-1)?.ref.messageId ?? read.after;
        return Result.ok({
          ...(await headerFor(sessionRef, config)),
          activeRunId: input.router?.activeRequest(channelId)?.requestId ?? null,
          // Discord keeps only posted messages, so both views return the same text items.
          items: items.flatMap((item) => item ?? []),
          hasMore: Boolean(first && hasMore),
          ...(first && hasMore ? { before: first } : {}),
          ...(last ? { after: last } : {}),
        });
      });
    },
    async send(caller, threadId, send) {
      return Result.gen(async function* () {
        if (!relay) return unsupported("send-message", "Discord relay is not available");
        if (send.mode === "queue")
          return invalidSend(
            "mode",
            "Discord threads take steer or auto; a message cannot wait behind a Discord run",
          );
        const source = caller.source;
        if (!source)
          return Result.err(
            new SurfacePermissionDenied({
              platform: "discord",
              operation: "send-message",
              message: "Only a native run with a linked Discord account can message Discord",
            }),
          );
        const messageTarget = parseDiscordMessageTarget(threadId);
        const target = yield* Result.await(resolveChannel(messageTarget?.channelId ?? threadId));
        const { channelId } = target.sessionRef;
        const self = yield* Result.await(selfUserId());
        // A session runs one request at a time, so a steer goes to that run whichever message the
        // caller named. The router steers any steer relay into it; the relay replies to the run's
        // latest output when there is one, so Discord shows where it landed.
        const steering = send.mode === "steer" ? input.router?.activeRequest(channelId) : undefined;
        const steerOutput = steering?.outputMessageIds.at(-1);
        const replyTo =
          messageTarget && !steering
            ? yield* Result.await(
                adapter.readMsg({
                  platform: "discord",
                  channelId,
                  messageId: messageTarget.messageId,
                }),
              )
            : null;
        if (messageTarget && !steering && !replyTo)
          return invalidSend("id", `No Discord message ${messageTarget.messageId} in ${channelId}`);
        const text = formatDiscordRelayText({
          botUserId: self,
          senderMention: `<@${caller.userId}>`,
          text: send.text,
        });
        const replyToMessageId = steerOutput ?? replyTo?.ref.messageId;
        const admission = input.router?.relayAdmission({
          sessionId: channelId,
          ...(replyToMessageId ? { replyToMessageId } : {}),
          replyToBot: steerOutput !== undefined || replyTo?.userId === self,
          steer: send.mode === "steer",
        }) ?? { kind: "starts", queued: false };
        const sent = yield* Result.await(
          relay.sendRelayMessage({
            channelId,
            text,
            ...(replyToMessageId ? { replyToMessageId } : {}),
            origin: {
              nonce: newDiscordRelayNonce(),
              platform: source.platform,
              threadId: nativeThreadId(caller.sourceThreadId),
              userId: source.userId,
              discordUserId: caller.userId,
              mode: send.mode,
            },
          }),
        );
        const result: ThreadSendResult =
          admission.kind === "joins"
            ? { disposition: "steered", messageId: sent.messageId, runId: admission.requestId }
            : {
                disposition: admission.queued ? "queued" : "started",
                messageId: sent.messageId,
                runId: formatDiscordMessageRequestId({ channelId, messageId: sent.messageId }),
              };
        return Result.ok(result);
      });
    },
    async interrupt(caller, threadId, stop) {
      return Result.gen(async function* () {
        if (!relay) return unsupported("send-message", "Discord relay is not available");
        if (!caller.source)
          return Result.err(
            new SurfacePermissionDenied({
              platform: "discord",
              operation: "send-message",
              message: "Only a native run with a linked Discord account can stop a Discord run",
            }),
          );
        const messageTarget = parseDiscordMessageTarget(threadId);
        const target = yield* Result.await(resolveChannel(messageTarget?.channelId ?? threadId));
        const { channelId } = target.sessionRef;
        const active = input.router?.activeRequest(channelId);
        if (stop.runId && stop.runId !== active?.requestId) {
          const ended: ThreadInterruptResult = { status: "ended", runId: stop.runId };
          return Result.ok(ended);
        }
        if (!active) {
          const idle: ThreadInterruptResult = { status: "idle" };
          return Result.ok(idle);
        }
        await relay.cancelRequest({
          channelId,
          requestId: active.requestId,
          discordUserId: caller.userId,
        });
        const cancelled: ThreadInterruptResult = { status: "cancelled", runId: active.requestId };
        return Result.ok(cancelled);
      });
    },
    relaySources(threadId) {
      return relay?.relaySourcesForChannel(threadId) ?? [];
    },
  };
}
