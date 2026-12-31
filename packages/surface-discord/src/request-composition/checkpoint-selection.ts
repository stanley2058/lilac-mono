import { createLogger } from "@stanley2058/lilac-utils";
import { isCompactionSummaryMessage } from "@stanley2058/lilac-agent";
import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";

import type {
  TranscriptSnapshot,
  TranscriptStore,
} from "@stanley2058/lilac-transcript/transcript-store";
import {
  formatBridgeLogContext,
  formatBridgeTaggedErrorForLog,
} from "@stanley2058/lilac-surface-contracts/bridge-log";
import { discordInputMessageIds } from "../discord-input";
import { compareSnowflakes, requestOriginId } from "../discord-message-position";
import { findPromptOfAWake, isWakeRequest } from "../wake-history";

const logger = createLogger({ module: "request-composition:checkpoint" });

/** By surface message ID, for the messages of the bot. */
export type SurfaceSnapshots = ReadonlyMap<string, TranscriptSnapshot | null>;

export type CheckpointSelection<T> = {
  checkpoint: TranscriptSnapshot | null;
  checkpointMessages: StoredMessageV1[];
  /** The last message of the chain that belongs to the checkpoint. */
  checkpointAnchor: T | null;
  descendants: T[];
};

export function resolveSurfaceSnapshots(input: {
  messageIds: readonly string[];
  platform: "discord";
  channelId: string;
  transcriptStore?: TranscriptStore;
  /** What an earlier look found. It is not read again. */
  known?: SurfaceSnapshots;
}): Map<string, TranscriptSnapshot | null> {
  const snapshots = new Map<string, TranscriptSnapshot | null>();
  if (!input.transcriptStore) return snapshots;
  for (const messageId of input.messageIds) {
    const known = input.known?.get(messageId);
    if (known !== undefined) {
      snapshots.set(messageId, known);
      continue;
    }
    const resolved = input.transcriptStore.getTranscriptBySurfaceMessage({
      platform: input.platform,
      channelId: input.channelId,
      messageId,
    });
    if (resolved.isErr()) {
      logger.warn(
        "compaction checkpoint transcript read failed",
        formatBridgeTaggedErrorForLog(resolved.error),
      );
    }
    const snapshot = resolved.unwrapOr(null);
    const isOwn =
      snapshot?.requestClient === input.platform && snapshot.sessionId === input.channelId;
    snapshots.set(messageId, isOwn ? snapshot : null);
  }
  return snapshots;
}

/** Whether the row has the conversation before its request too, as a summary. */
export function holdsEarlierConversation(snapshot: TranscriptSnapshot): boolean {
  const [first] = snapshot.messages;
  return (
    snapshot.contextMeta?.type === "compaction" ||
    (first !== undefined && isCompactionSummaryMessage(first))
  );
}

/**
 * What a compacted run adds to a prompt that has the conversation before it from another row. When recent messages
 * stand between the summary and the turn, the summary has nothing of the turn. Otherwise it can have the first steps.
 */
export function ownTurnOfACompactedRun(snapshot: TranscriptSnapshot): StoredMessageV1[] {
  const { requestId, sessionId, messages } = snapshot;
  const origin = requestOriginId(requestId, sessionId);
  const start = isWakeRequest(requestId)
    ? findPromptOfAWake(messages)
    : messages.findIndex((message) => discordInputMessageIds([message]).has(origin ?? ""));
  return start > 1 ? messages.slice(start) : messages;
}

/** A compaction keeps the newest input word for word, so its ID tells how far a checkpoint goes. */
function newestInputId(snapshot: TranscriptSnapshot): string | undefined {
  return [...discordInputMessageIds(snapshot.messages)].toSorted(compareSnowflakes).at(-1);
}

/** An answer can come long after the input of its turn, so its own ID does not tell what it answers. */
function newestTurnInputId(turn: TranscriptSnapshot): string | undefined {
  const origin = requestOriginId(turn.requestId, turn.sessionId);
  return [...discordInputMessageIds(turn.messages), ...(origin ? [origin] : [])]
    .toSorted(compareSnowflakes)
    .at(-1);
}

/** Runs can overlap, so the newest answer can be to an older message than the one before it. */
function findFurthestCheckpoint(
  messageIds: readonly string[],
  snapshots: SurfaceSnapshots,
): { checkpoint: TranscriptSnapshot | null; index: number } {
  let furthest: { checkpoint: TranscriptSnapshot | null; index: number } = {
    checkpoint: null,
    index: -1,
  };
  for (const [index, messageId] of [...messageIds.entries()].toReversed()) {
    const checkpoint = snapshots.get(messageId);
    if (!checkpoint || !holdsEarlierConversation(checkpoint)) continue;
    const isUnknown = furthest.checkpoint && newestInputId(furthest.checkpoint) === undefined;
    if (!isUnknown && goesFurther(checkpoint, furthest.checkpoint))
      furthest = { checkpoint, index };
  }
  return furthest;
}

/** The newest message that the compacted conversation behind these messages or the ended turn has. */
export function newestCoveredMessageId(input: {
  messageIds: readonly string[];
  snapshots: SurfaceSnapshots;
  endedTurn: TranscriptSnapshot | null;
}): string | undefined {
  const { endedTurn } = input;
  const { checkpoint } = findFurthestCheckpoint(input.messageIds, input.snapshots);
  if (endedTurn && holdsEarlierConversation(endedTurn) && goesFurther(endedTurn, checkpoint))
    return newestInputId(endedTurn);
  return checkpoint ? newestInputId(checkpoint) : undefined;
}

export function selectNewestReachableCheckpoint<T>(input: {
  chainOldestToNewest: readonly T[];
  snapshots: SurfaceSnapshots;
  currentRequestId?: string;
  currentMessageIds?: ReadonlySet<string>;
  /** The row of a request that ended just before the current input, and that the chain does not show. */
  endedTurn?: TranscriptSnapshot | null;
  getMessageId: (item: T) => string;
}): CheckpointSelection<T> {
  const original = [...input.chainOldestToNewest];
  const { currentMessageIds, endedTurn } = input;
  const snapshotAt = (index: number): TranscriptSnapshot | null =>
    input.snapshots.get(input.getMessageId(original[index]!)) ?? null;
  const isCurrent = (item: T): boolean => currentMessageIds?.has(input.getMessageId(item)) ?? false;

  const furthest = findFurthestCheckpoint(original.map(input.getMessageId), input.snapshots);
  let checkpoint = furthest.checkpoint;
  let frontierIndex = furthest.index;
  if (endedTurn && holdsEarlierConversation(endedTurn) && goesFurther(endedTurn, checkpoint)) {
    const firstCurrent = original.findIndex(isCurrent);
    checkpoint = endedTurn;
    frontierIndex = (firstCurrent < 0 ? original.length : firstCurrent) - 1;
  }

  if (!checkpoint) {
    return { checkpoint, checkpointMessages: [], checkpointAnchor: null, descendants: original };
  }

  const newestCovered = newestInputId(checkpoint);
  const descendants = original.filter((item, index) => {
    if (isCurrent(item)) return true;
    const turn = snapshotAt(index);
    if (turn?.requestId === checkpoint.requestId) return false;
    if (index > frontierIndex) return true;
    const newestInput = turn ? newestTurnInputId(turn) : input.getMessageId(item);
    if (newestCovered === undefined || newestInput === undefined) return false;
    return compareSnowflakes(newestInput, newestCovered) > 0;
  });
  logger.info(
    "compaction checkpoint applied",
    formatBridgeLogContext({
      currentRequestId: input.currentRequestId,
      checkpointRequestId: checkpoint.requestId,
      checkpointMessageCount: checkpoint.messages.length,
      discardedSurfaceCount: original.length - descendants.length,
      descendantSurfaceCount: descendants.length,
      formatVersion: checkpoint.contextMeta?.formatVersion,
    }),
  );

  return {
    checkpoint,
    checkpointMessages: [...checkpoint.messages],
    checkpointAnchor: original[frontierIndex] ?? null,
    descendants,
  };
}

function goesFurther(candidate: TranscriptSnapshot, other: TranscriptSnapshot | null): boolean {
  if (!other) return true;
  const [newest, newestOther] = [newestInputId(candidate), newestInputId(other)];
  if (newest === undefined) return false;
  return newestOther === undefined || compareSnowflakes(newest, newestOther) > 0;
}
