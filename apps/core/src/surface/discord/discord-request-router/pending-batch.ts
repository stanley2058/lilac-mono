import type { MsgRefFor } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import type { SurfaceMessage } from "@stanley2058/lilac-surface-contracts/types";

import type { SessionMode } from "./common";
import { stripLeadingModelOverrideDirective } from "./common";
import { stripLeadingContinueDirective } from "@stanley2058/lilac-discord-store/directives";

export type PendingMentionReplyBatchItem = {
  msgRef: MsgRefFor<"discord">;
  ingressMessage?: SurfaceMessage;
  requestModelOverride?: string;
  continueCount?: number;
  botMentionNames: readonly string[];
};

export type PendingMentionReplyBatch = {
  sourceRequestId: string;
  sessionConfigId: string;
  parentChannelId?: string;
  sessionMode: SessionMode;
  modelOverride?: string;
  items: PendingMentionReplyBatchItem[];
};

export function enqueuePendingMentionReplyBatch(params: {
  pendingMentionReplyBatchBySession: Map<string, PendingMentionReplyBatch>;
  input: {
    sessionId: string;
    sourceRequestId: string;
    sessionConfigId: string;
    parentChannelId?: string;
    sessionMode: SessionMode;
    modelOverride?: string;
    item: PendingMentionReplyBatchItem;
  };
}) {
  const existing = params.pendingMentionReplyBatchBySession.get(params.input.sessionId);

  if (!existing || existing.sourceRequestId !== params.input.sourceRequestId) {
    params.pendingMentionReplyBatchBySession.set(params.input.sessionId, {
      sourceRequestId: params.input.sourceRequestId,
      sessionConfigId: params.input.sessionConfigId,
      parentChannelId: params.input.parentChannelId,
      sessionMode: params.input.sessionMode,
      modelOverride: params.input.modelOverride,
      items: [
        {
          msgRef: params.input.item.msgRef,
          ingressMessage: params.input.item.ingressMessage,
          requestModelOverride: params.input.item.requestModelOverride,
          continueCount: params.input.item.continueCount,
          botMentionNames: [...params.input.item.botMentionNames],
        },
      ],
    });
    return;
  }

  const alreadyTracked = existing.items.some(
    (item) => item.msgRef.messageId === params.input.item.msgRef.messageId,
  );
  if (!alreadyTracked) {
    existing.items.push({
      msgRef: params.input.item.msgRef,
      ingressMessage: params.input.item.ingressMessage,
      requestModelOverride: params.input.item.requestModelOverride,
      continueCount: params.input.item.continueCount,
      botMentionNames: [...params.input.item.botMentionNames],
    });
  }

  if (params.input.modelOverride) {
    existing.modelOverride = params.input.modelOverride;
  }
  existing.sessionConfigId = params.input.sessionConfigId;
  existing.parentChannelId = params.input.parentChannelId;
  existing.sessionMode = params.input.sessionMode;
}

export function takePendingMentionReplyBatch(params: {
  pendingMentionReplyBatchBySession: Map<string, PendingMentionReplyBatch>;
  input: {
    sessionId: string;
    sourceRequestId: string;
  };
}): PendingMentionReplyBatch | null {
  const batch = params.pendingMentionReplyBatchBySession.get(params.input.sessionId);
  if (!batch) return null;
  if (batch.sourceRequestId !== params.input.sourceRequestId) return null;

  params.pendingMentionReplyBatchBySession.delete(params.input.sessionId);
  return batch;
}

export function transformPendingUserText(
  item: PendingMentionReplyBatchItem,
): ((text: string) => string) | undefined {
  if (!item.requestModelOverride && item.continueCount === undefined) return undefined;
  return (text: string) => {
    const withoutModel = item.requestModelOverride
      ? stripLeadingModelOverrideDirective({
          text,
          botNames: item.botMentionNames,
        })
      : text;

    return item.continueCount !== undefined
      ? stripLeadingContinueDirective({
          text: withoutModel,
          botNames: item.botMentionNames,
        })
      : withoutModel;
  };
}
