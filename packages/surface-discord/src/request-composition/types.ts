import type { BlobHandleV1, BlobStore } from "@stanley2058/lilac-blob-storage";
import type { BusMessageV2, CorePrimaryLineageV2 } from "@stanley2058/lilac-event-bus";

import type { MsgRef, SurfaceMessage } from "@stanley2058/lilac-surface-contracts/types";
import type { DiscordAttachmentMeta } from "@stanley2058/lilac-discord-store/discord-attachment";
import type { DiscordMessageCacheAccess } from "@stanley2058/lilac-discord-store/discord-search-store";
import type { DiscordRelayRaw } from "@stanley2058/lilac-discord-store/discord-relay";

import type { TranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import type { ResourceRegistry } from "@stanley2058/lilac-transcript/resource";

import type { FindRequestId } from "./checkpoint-selection";

export type RequestCompositionResult = {
  messages: BusMessageV2[];
  inputHandles: readonly BlobHandleV1[];
  chainMessageIds: string[];
  /** Undefined when the prompt begins with a summary that does not tell what it covers. */
  promptMessageIds: string[] | undefined;
  mergedGroups: Array<{ authorId: string; messageIds: string[] }>;
  corePrimaryLineage: CorePrimaryLineageV2;
};

type RequestCompositionDependencies = {
  blobStore?: BlobStore;
  /** Required when a newly observed Discord message contains visible attachments. */
  resourceRegistry?: ResourceRegistry;
  messageCache?: DiscordMessageCacheAccess;
  /** Trusted messages already carried by the admitted adapter event. */
  ingressMessages?: readonly SurfaceMessage[];
};

export type ComposeRecentChannelMessagesOpts = RequestCompositionDependencies & {
  platform: "discord";
  sessionId: string;
  botUserId: string;
  botName: string;
  botMentionNames?: readonly string[];
  limit: number;
  transcriptStore?: TranscriptStore;
  currentRequestId?: string;
  /** The current input missed this request, so the history includes its turn even without a post. */
  endedRequestId?: string;
  findRequestId?: FindRequestId;
  findMissedRequestId?: FindRequestId;
  currentMessageIds?: readonly string[];
  discordUserAliasById?: ReadonlyMap<string, string>;
  /** Force-included (mention/reply). */
  triggerMsgRef?: MsgRef;
  triggerType?: "mention" | "reply";
  transformUserTextForMessageId?: string;
  transformUserText?: (text: string) => string;
};

export type ComposeSingleMessageOpts = RequestCompositionDependencies & {
  platform: "discord";
  botUserId: string;
  botName: string;
  botMentionNames?: readonly string[];
  msgRef: MsgRef;
  discordUserAliasById?: ReadonlyMap<string, string>;
  transcriptStore?: TranscriptStore;
  currentMessageIds?: readonly string[];
  transformUserText?: (text: string) => string;
};

export type ComposeRequestOpts = RequestCompositionDependencies & {
  platform: "discord";
  botUserId: string;
  botName: string;
  botMentionNames?: readonly string[];
  transcriptStore?: TranscriptStore;
  currentRequestId?: string;
  /** The current input missed this request, so the history includes its turn even without a post. */
  endedRequestId?: string;
  findRequestId?: FindRequestId;
  findMissedRequestId?: FindRequestId;
  currentMessageIds?: readonly string[];
  discordUserAliasById?: ReadonlyMap<string, string>;
  trigger: {
    type: "mention" | "reply";
    msgRef: MsgRef;
  };
  maxDepth?: number;
  transformUserTextForMessageId?: string;
  transformUserText?: (text: string) => string;
};

export type ReplyChainMessage = {
  messageId: string;
  authorId: string;
  authorName: string;
  ts: number;
  text: string;
  attachments: DiscordAttachmentMeta[];
  isChat?: boolean;
  /** Set when Lilac posted this message for a run on another surface. */
  relay?: DiscordRelayRaw;
  replyReference: {
    messageId?: string;
    channelId?: string;
  };
};

export type MergedChunk = {
  messageIds: string[];
  authorId: string;
  authorName: string;
  tsStart: number;
  tsEnd: number;
  text: string;
  attachments: DiscordAttachmentMeta[];
};
