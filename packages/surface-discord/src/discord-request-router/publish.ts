import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import {
  lilacEventTypes,
  type LilacBus,
  type BusMessageV2,
  type CmdRequestMessageData,
  type CorePrimaryLineageV2,
  type RequestQueueMode,
} from "@stanley2058/lilac-event-bus";
import { createFreshOnlyLineage } from "@stanley2058/lilac-event-bus/run-primary-lineage";
import type { BlobHandleV1, BlobStore } from "@stanley2058/lilac-blob-storage";
import type { CoreConfig } from "@stanley2058/lilac-utils";
import type { Logger } from "@stanley2058/simple-module-logger";
import { Result, TaggedError, type Result as ResultType } from "better-result";

import type { SurfaceAdapter } from "@stanley2058/lilac-surface-contracts/adapter";
import type { MsgRef, SurfaceMessage } from "@stanley2058/lilac-surface-contracts/types";
import type { TranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import type { ResourceRegistry } from "@stanley2058/lilac-transcript/resource";
import type { DiscordMessageCacheAccess } from "@stanley2058/lilac-discord-store/discord-search-store";
import {
  collectCoreRequestInputHandles,
  corePreparedEnvelopeFromCommand,
  RequestDeliveryConflict,
  type CoreAcceptedRequestWork,
  type CorePreparedRequestEnvelope,
  type CoreRequestOutputMetadata,
  type RequestDeliveryCoordinator,
  type RequestDeliveryInputMessage,
  type RequestDeliveryPublisher,
  type RequestDeliveryTakeover,
  type SqliteRequestDeliveryStore,
} from "@stanley2058/lilac-request-delivery";
import {
  formatDiscordMessageRequestId,
  parseRequestId,
} from "@stanley2058/lilac-surface-contracts/request-ids";
import { discordInputMessageIds } from "../discord-input";
import {
  composeRecentChannelMessages,
  composeRequestMessages,
  composeSingleMessageWithLineage,
  type RequestCompositionError,
  type RequestCompositionResult,
} from "../request-composition";
import type { FindRequestId } from "../request-composition/checkpoint-selection";
import {
  buildDiscordUserAliasById,
  previewText,
  resolveBotMentionNames,
  type SessionMode,
} from "./common";
import {
  deleteRequestBlobHandles,
  type DiscordRequestBlobCleanupFailed,
} from "@stanley2058/lilac-request-delivery/request-blob-handles";

const RECENT_CHANNEL_MESSAGES = 8;

type CoreRequestDeliveryStore = SqliteRequestDeliveryStore<
  CorePreparedRequestEnvelope,
  CoreAcceptedRequestWork,
  CoreRequestOutputMetadata
>;
type CoreRequestDeliveryCoordinator = RequestDeliveryCoordinator<
  CorePreparedRequestEnvelope,
  CoreAcceptedRequestWork,
  CoreRequestOutputMetadata
>;

export type PublishBusRequestInput = {
  requestDeliveryId: string;
  takesOver?: RequestDeliveryTakeover;
  requestId: string;
  sessionId: string;
  sessionConfigId: string;
  parentChannelId?: string;
  queue: RequestQueueMode;
  triggerType: "mention" | "reply" | "active";
  sessionMode: SessionMode;
  modelOverride?: string;
  messages: BusMessageV2[];
  inputHandles: readonly BlobHandleV1[];
  /** The messages that the request answers. The others in it are context. */
  inputMessageIds?: readonly string[];
  corePrimaryLineage: CorePrimaryLineageV2;
  originMessage: SurfaceMessage | null;
  raw: unknown;
};

export class DiscordRequestDeliveryFailed extends TaggedError("DiscordRequestDeliveryFailed")<{
  readonly cause?: unknown;
  readonly message: string;
}> {}

export class DiscordRequestPublishAndCleanupFailed extends TaggedError(
  "DiscordRequestPublishAndCleanupFailed",
)<{
  readonly primary: RequestCompositionError | DiscordRequestDeliveryFailed;
  readonly cleanup: DiscordRequestBlobCleanupFailed;
  readonly message: string;
}> {}

export type DiscordRequestDeliveryPort = {
  /** The request that answers the message, or that the user withdrew the message before it had one. */
  findMessage(
    message: DiscordMessageKey,
  ): ResultType<RequestDeliveryInputMessage | null, DiscordRequestDeliveryFailed>;
  /** The message gets no request from now on. */
  withdrawMessage(message: DiscordMessageKey): ResultType<void, DiscordRequestDeliveryFailed>;
  hasUnfinishedRequest(requestId: string): ResultType<boolean, DiscordRequestDeliveryFailed>;
  prepareAndPublish(input: {
    readonly requestDeliveryId: string;
    readonly requestId: string;
    readonly envelope: CorePreparedRequestEnvelope;
    readonly inputHandles: readonly BlobHandleV1[];
    readonly takesOver?: RequestDeliveryTakeover;
    readonly inputMessageKeys?: readonly string[];
  }): Promise<ResultType<"already-handled" | undefined, DiscordRequestDeliveryFailed>>;
};

export type DiscordMessageKey = { readonly channelId: string; readonly messageId: string };

export function createDiscordRequestDelivery(input: {
  readonly store: Pick<
    CoreRequestDeliveryStore,
    "findInputMessage" | "withdrawInputMessage" | "hasUnfinishedRequest"
  >;
  readonly coordinator: Pick<CoreRequestDeliveryCoordinator, "prepareAndPublish">;
  readonly publisher: RequestDeliveryPublisher<CorePreparedRequestEnvelope>;
}): DiscordRequestDeliveryPort {
  const failed = (cause: Error) =>
    new DiscordRequestDeliveryFailed({ cause, message: cause.message });
  return {
    findMessage: (message) =>
      input.store.findInputMessage(formatDiscordMessageRequestId(message)).mapError(failed),
    withdrawMessage: (message) =>
      input.store
        .withdrawInputMessage({
          messageKey: formatDiscordMessageRequestId(message),
          withdrawnAt: Date.now(),
        })
        .mapError(failed),
    hasUnfinishedRequest: (requestId) =>
      input.store.hasUnfinishedRequest(requestId).mapError(failed),
    async prepareAndPublish(request) {
      const published = await input.coordinator.prepareAndPublish(request, input.publisher);
      return published
        .map(({ status, record }) => {
          // The record can be that of an earlier request, also when Redis did not say whether it has it.
          const isEarlier = record.requestId !== request.requestId;
          return status === "already-published" || isEarlier ? "already-handled" : undefined;
        })
        .mapError(failed);
    },
  };
}

export type DiscordRequestPublication = {
  /** An earlier request has this delivery ID, so nothing was published. */
  readonly alreadyHandled: boolean;
  readonly messageIds: readonly string[];
};

export type DiscordRequestPublishError =
  | RequestCompositionError
  | DiscordRequestDeliveryFailed
  | DiscordRequestPublishAndCleanupFailed;

type DiscordRequestCompositionDependencies = {
  readonly blobStore: BlobStore;
  readonly resourceRegistry: ResourceRegistry;
  readonly messageCache?: DiscordMessageCacheAccess;
  readonly requestDelivery: Pick<DiscordRequestDeliveryPort, "prepareAndPublish" | "findMessage">;
};

type RequestOfMessage = Extract<RequestDeliveryInputMessage, { kind: "request" }>;

export function requestFinder(
  requestDelivery: Pick<DiscordRequestDeliveryPort, "findMessage">,
  channelId: string,
): { findRequestId: FindRequestId; findMissedRequestId: FindRequestId } {
  const find = (
    messageId: string,
    read: (request: RequestOfMessage) => string | undefined,
  ): string | null | undefined =>
    requestDelivery.findMessage({ channelId, messageId }).match({
      ok: (found) => (found?.kind === "request" ? (read(found) ?? null) : null),
      err: () => undefined,
    });
  return {
    // The summary of a run lacks a message that waited for the run and never reached it.
    findRequestId: (messageId) =>
      find(messageId, ({ requestId, isUnread }) => (isUnread ? undefined : requestId)),
    findMissedRequestId: (messageId) =>
      find(messageId, ({ missedRequestId }) => {
        const parsed = missedRequestId === undefined ? null : parseRequestId(missedRequestId);
        return parsed?.kind === "queued" ? parsed.requestId : missedRequestId;
      }),
  };
}

type DiscordRequestPublishParams<Input> = {
  adapter: SurfaceAdapter;
  cfg: CoreConfig;
  transcriptStore?: TranscriptStore;
  logger: Logger;
  input: DiscordRequestTarget & Input;
} & DiscordRequestCompositionDependencies;

type DiscordRequestTarget = Pick<
  PublishBusRequestInput,
  | "requestDeliveryId"
  | "takesOver"
  | "requestId"
  | "sessionId"
  | "sessionConfigId"
  | "parentChannelId"
  | "sessionMode"
  | "modelOverride"
>;

function isExactMessageRef(message: SurfaceMessage, ref: MsgRef): boolean {
  return (
    message.ref.platform === ref.platform &&
    message.ref.channelId === ref.channelId &&
    message.ref.messageId === ref.messageId
  );
}

export async function resolveCorrelatedOriginMessage(input: {
  adapter: SurfaceAdapter;
  ref: MsgRef;
  ingressMessages?: readonly SurfaceMessage[];
}): Promise<ResultType<SurfaceMessage | null, RequestCompositionError>> {
  const ingress = input.ingressMessages?.find((message) => isExactMessageRef(message, input.ref));
  return ingress ? Result.ok(ingress) : input.adapter.readMsg(input.ref);
}

function getLastUserPreview(messages: readonly BusMessageV2[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "user") continue;
    if (typeof message.content === "string") return previewText(message.content);
  }
  return undefined;
}

export function uniqueNonEmptyStrings(
  values: readonly (string | undefined)[],
  options: { exclude?: string } = {},
): string[] {
  const exclude = options.exclude?.trim();
  return [
    ...new Set(
      values
        .map((value) => value?.trim())
        .filter((value): value is string => !!value && value !== exclude),
    ),
  ];
}

async function failDiscordRequestAfterHandleCleanup<
  E extends RequestCompositionError | DiscordRequestDeliveryFailed,
>(input: {
  readonly blobStore: Pick<BlobStore, "delete">;
  readonly handles: readonly BlobHandleV1[];
  readonly primary: E;
}): Promise<ResultType<never, E | DiscordRequestPublishAndCleanupFailed>> {
  const cleanup = await deleteRequestBlobHandles(input.blobStore, input.handles);
  return cleanup.match<ResultType<never, E | DiscordRequestPublishAndCleanupFailed>>({
    ok: () => Result.err(input.primary),
    err: (cleanupError) =>
      Result.err(
        new DiscordRequestPublishAndCleanupFailed({
          primary: input.primary,
          cleanup: cleanupError,
          message: "Discord request publication prerequisite and input handle cleanup failed",
        }),
      ),
  });
}

export async function publishBusRequest(params: {
  logger: Logger;
  blobStore: Pick<BlobStore, "delete">;
  requestDelivery: Pick<DiscordRequestDeliveryPort, "prepareAndPublish">;
  input: PublishBusRequestInput;
}): Promise<
  ResultType<
    "already-handled" | undefined,
    DiscordRequestDeliveryFailed | DiscordRequestPublishAndCleanupFailed
  >
> {
  params.logger.debug("cmd.request.message publish", {
    requestId: params.input.requestId,
    sessionId: params.input.sessionId,
    queue: params.input.queue,
    triggerType: params.input.triggerType,
    modelOverride: params.input.modelOverride,
    messageCount: params.input.messages.length,
    lastUserPreview: getLastUserPreview(params.input.messages),
  });

  const data = {
    requestDeliveryId: params.input.requestDeliveryId,
    queue: params.input.queue,
    messages: params.input.messages,
    corePrimaryLineage: params.input.corePrimaryLineage,
    ...(params.input.modelOverride ? { modelOverride: params.input.modelOverride } : {}),
    raw: {
      ...(params.input.raw && typeof params.input.raw === "object" ? params.input.raw : {}),
      authenticatedOrigin: params.input.originMessage
        ? {
            platform: "discord",
            userId: params.input.originMessage.userId,
            messageRef: params.input.originMessage.ref,
          }
        : undefined,
      sessionMode: params.input.sessionMode,
      sessionConfigId: params.input.sessionConfigId,
      ...(params.input.parentChannelId ? { parentChannelId: params.input.parentChannelId } : {}),
      ...(params.input.modelOverride ? { modelOverride: params.input.modelOverride } : {}),
    },
  } satisfies CmdRequestMessageData;
  const envelope = corePreparedEnvelopeFromCommand({
    data,
    headers: {
      request_id: params.input.requestId,
      session_id: params.input.sessionId,
      request_client: "discord",
    },
  });
  if (envelope.isErr()) {
    return failDiscordRequestAfterHandleCleanup({
      blobStore: params.blobStore,
      handles: params.input.inputHandles,
      primary: new DiscordRequestDeliveryFailed({
        cause: envelope.error,
        message: "Discord request failed its prepared delivery envelope codec",
      }),
    });
  }
  const published = await params.requestDelivery.prepareAndPublish({
    requestDeliveryId: params.input.requestDeliveryId,
    requestId: params.input.requestId,
    envelope: envelope.value,
    inputHandles: collectCoreRequestInputHandles(envelope.value),
    ...(params.input.takesOver ? { takesOver: params.input.takesOver } : {}),
    inputMessageKeys: params.input.inputMessageIds?.map((messageId) =>
      formatDiscordMessageRequestId({ channelId: params.input.sessionId, messageId }),
    ),
  });
  // The history of a message that is handled again can differ from the first time.
  return published.tryRecover((error) =>
    RequestDeliveryConflict.is(error.cause)
      ? Result.ok("already-handled" as const)
      : Result.err(error),
  );
}

async function publishComposition(
  params: DiscordRequestPublishParams<unknown>,
  composition: RequestCompositionResult,
  origin: ResultType<SurfaceMessage | null, RequestCompositionError>,
  request: Pick<PublishBusRequestInput, "queue" | "triggerType"> & {
    raw: object;
    inputMessageIds: readonly string[];
  },
): Promise<ResultType<DiscordRequestPublication, DiscordRequestPublishError>> {
  if (origin.isErr()) {
    return failDiscordRequestAfterHandleCleanup({
      blobStore: params.blobStore,
      handles: composition.inputHandles,
      primary: origin.error,
    });
  }
  const messageIds = discordInputMessageIds(composition.messages);
  const published = await publishBusRequest({
    logger: params.logger,
    blobStore: params.blobStore,
    requestDelivery: params.requestDelivery,
    input: {
      requestDeliveryId: params.input.requestDeliveryId,
      takesOver: params.input.takesOver,
      requestId: params.input.requestId,
      sessionId: params.input.sessionId,
      sessionConfigId: params.input.sessionConfigId,
      parentChannelId: params.input.parentChannelId,
      queue: request.queue,
      triggerType: request.triggerType,
      sessionMode: params.input.sessionMode,
      modelOverride: params.input.modelOverride,
      messages: composition.messages,
      inputHandles: composition.inputHandles,
      inputMessageIds: [...new Set(request.inputMessageIds)].filter((id) => messageIds.has(id)),
      corePrimaryLineage: composition.corePrimaryLineage,
      originMessage: origin.value,
      raw: request.raw,
    },
  });
  return published.map((outcome) => ({
    alreadyHandled: outcome === "already-handled",
    messageIds: [...messageIds],
  }));
}

function compositionRaw(
  composition: RequestCompositionResult,
  botUserId: string,
  triggerType: PublishBusRequestInput["triggerType"],
) {
  return {
    triggerType,
    chainMessageIds: composition.chainMessageIds,
    promptMessageIds: composition.promptMessageIds,
    mergedGroups: composition.mergedGroups,
    participantUserIds: uniqueNonEmptyStrings(
      composition.mergedGroups.map((group) => group.authorId),
      { exclude: botUserId },
    ),
  };
}

export async function publishComposedRequest(
  params: DiscordRequestPublishParams<{
    queue: RequestQueueMode;
    triggerType: "mention" | "reply" | "active";
    msgRef: MsgRef;
    ingressMessages?: readonly SurfaceMessage[];
    currentMessageIds?: readonly string[];
    transformTriggerUserText?: (text: string) => string;
    transformUserTextForMessageId?: string;
    endedRequestId?: string;
    /** Messages that need no request of their own if the prompt has them. */
    waitingMessageIds?: readonly string[];
  }>,
): Promise<ResultType<DiscordRequestPublication, DiscordRequestPublishError>> {
  const self = await params.adapter.getSelf();
  const discordUserAliasById = buildDiscordUserAliasById(params.cfg);
  const currentMessageIds = params.input.currentMessageIds ?? [params.input.msgRef.messageId];

  const composed = await composeRequestMessages(params.adapter, {
    platform: "discord",
    botUserId: self.userId,
    botName: params.cfg.surface.discord.botName,
    botMentionNames: resolveBotMentionNames({ cfg: params.cfg, botUserId: self.userId }),
    transcriptStore: params.transcriptStore,
    blobStore: params.blobStore,
    resourceRegistry: params.resourceRegistry,
    messageCache: params.messageCache,
    ingressMessages: params.input.ingressMessages,
    currentRequestId: params.input.requestId,
    endedRequestId: params.input.endedRequestId,
    ...requestFinder(params.requestDelivery, params.input.sessionId),
    currentMessageIds,
    discordUserAliasById,
    transformUserText: params.input.transformTriggerUserText,
    transformUserTextForMessageId: params.input.transformUserTextForMessageId,
    trigger: {
      type: params.input.triggerType === "mention" ? "mention" : "reply",
      msgRef: params.input.msgRef,
    },
  });
  if (composed.isErr()) return Result.err(composed.error);
  const originMessageResult = await resolveCorrelatedOriginMessage({
    adapter: params.adapter,
    ref: params.input.msgRef,
    ingressMessages: params.input.ingressMessages,
  });
  return publishComposition(params, composed.value, originMessageResult, {
    queue: params.input.queue,
    triggerType: params.input.triggerType,
    raw: compositionRaw(composed.value, self.userId, params.input.triggerType),
    inputMessageIds: [...currentMessageIds, ...(params.input.waitingMessageIds ?? [])],
  });
}

export async function publishActiveChannelPrompt(
  params: DiscordRequestPublishParams<{
    triggerMsgRef: MsgRef | undefined;
    ingressMessages?: readonly SurfaceMessage[];
    triggerType: "mention" | "reply" | undefined;
    currentMessageIds?: readonly string[];
    botMentionNames?: readonly string[];
    transformTriggerUserText?: (text: string) => string;
    transformUserTextForMessageId?: string;
    endedRequestId?: string;
    /** Messages that need no request of their own if the prompt has them. */
    waitingMessageIds?: readonly string[];
  }>,
): Promise<ResultType<DiscordRequestPublication, DiscordRequestPublishError>> {
  const { triggerMsgRef, triggerType } = params.input;
  if (triggerMsgRef && triggerType === "reply") {
    return publishComposedRequest({
      ...params,
      input: { ...params.input, queue: "prompt", triggerType, msgRef: triggerMsgRef },
    });
  }

  const self = await params.adapter.getSelf();
  const discordUserAliasById = buildDiscordUserAliasById(params.cfg);
  const currentMessageIds =
    params.input.currentMessageIds ?? (triggerMsgRef ? [triggerMsgRef.messageId] : []);

  const composed = await composeRecentChannelMessages(params.adapter, {
    platform: "discord",
    sessionId: params.input.sessionId,
    botUserId: self.userId,
    botName: params.cfg.surface.discord.botName,
    botMentionNames: params.input.botMentionNames,
    limit: Math.max(RECENT_CHANNEL_MESSAGES, currentMessageIds.length),
    transcriptStore: params.transcriptStore,
    blobStore: params.blobStore,
    resourceRegistry: params.resourceRegistry,
    messageCache: params.messageCache,
    ingressMessages: params.input.ingressMessages,
    currentRequestId: params.input.requestId,
    endedRequestId: params.input.endedRequestId,
    ...requestFinder(params.requestDelivery, params.input.sessionId),
    currentMessageIds,
    discordUserAliasById,
    transformUserText: params.input.transformTriggerUserText,
    transformUserTextForMessageId: params.input.transformUserTextForMessageId,
    triggerMsgRef,
    triggerType,
  });
  if (composed.isErr()) return Result.err(composed.error);
  const originMessageResult: ResultType<SurfaceMessage | null, RequestCompositionError> =
    triggerMsgRef
      ? await resolveCorrelatedOriginMessage({
          adapter: params.adapter,
          ref: triggerMsgRef,
          ingressMessages: params.input.ingressMessages,
        })
      : Result.ok<SurfaceMessage | null>(null);
  return publishComposition(params, composed.value, originMessageResult, {
    queue: "prompt",
    triggerType: triggerType ?? "active",
    raw: compositionRaw(composed.value, self.userId, triggerType ?? "active"),
    inputMessageIds: [...currentMessageIds, ...(params.input.waitingMessageIds ?? [])],
  });
}

export async function publishSingleMessage(
  params: DiscordRequestPublishParams<{
    queue: RequestQueueMode;
    msgRef: MsgRef;
    ingressMessage?: SurfaceMessage;
    transformUserText?: (text: string) => string;
    contextNotice?: string;
    raw?: Record<string, unknown>;
  }>,
): Promise<ResultType<DiscordRequestPublication, DiscordRequestPublishError>> {
  const self = await params.adapter.getSelf();
  const discordUserAliasById = buildDiscordUserAliasById(params.cfg);
  const ingressMessage =
    params.input.ingressMessage &&
    isExactMessageRef(params.input.ingressMessage, params.input.msgRef)
      ? params.input.ingressMessage
      : undefined;

  const composed = await composeSingleMessageWithLineage(params.adapter, {
    platform: "discord",
    botUserId: self.userId,
    botName: params.cfg.surface.discord.botName,
    botMentionNames: resolveBotMentionNames({ cfg: params.cfg, botUserId: self.userId }),
    msgRef: params.input.msgRef,
    discordUserAliasById,
    transcriptStore: params.transcriptStore,
    blobStore: params.blobStore,
    resourceRegistry: params.resourceRegistry,
    messageCache: params.messageCache,
    ingressMessages: ingressMessage ? [ingressMessage] : undefined,
    transformUserText: params.input.transformUserText,
  });
  if (composed.isErr()) return Result.err(composed.error);
  if (!composed.value) return Result.ok({ alreadyHandled: false, messageIds: [] });
  // A saved projection holds only the user's text. This notice belongs to the fallback prompt.
  const composition: RequestCompositionResult = params.input.contextNotice
    ? {
        ...composed.value,
        messages: [
          { role: "user", content: params.input.contextNotice },
          ...composed.value.messages,
        ],
        corePrimaryLineage: createFreshOnlyLineage("missing-channel-context"),
      }
    : composed.value;
  const surfaceMessageResult = ingressMessage
    ? Result.ok(ingressMessage)
    : await params.adapter.readMsg(params.input.msgRef);
  return publishComposition(params, composition, surfaceMessageResult, {
    queue: params.input.queue,
    triggerType: "active",
    inputMessageIds: [params.input.msgRef.messageId],
    raw: {
      triggerType: "active",
      ...(params.input.queue === "prompt"
        ? { chainMessageIds: [params.input.msgRef.messageId] }
        : {}),
      promptMessageIds: composition.promptMessageIds,
      participantUserIds: uniqueNonEmptyStrings([surfaceMessageResult.unwrapOr(null)?.userId], {
        exclude: self.userId,
      }),
      ...params.input.raw,
    },
  });
}

export async function publishSurfaceOutputReanchor(input: {
  bus: LilacBus;
  requestId: string;
  sessionId: string;
  inheritReplyTo: boolean;
  replyTo?: MsgRef;
  mode?: "steer" | "interrupt";
}) {
  adaptToolResultToHost(
    await input.bus.publish(
      lilacEventTypes.CmdSurfaceOutputReanchor,
      {
        inheritReplyTo: input.inheritReplyTo,
        mode: input.mode,
        replyTo: input.replyTo
          ? {
              platform: input.replyTo.platform,
              channelId: input.replyTo.channelId,
              messageId: input.replyTo.messageId,
            }
          : undefined,
      },
      {
        headers: {
          request_id: input.requestId,
          session_id: input.sessionId,
          request_client: "discord",
        },
      },
    ),
  );
}
