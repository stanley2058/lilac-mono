import { Result } from "better-result";
import {
  SurfaceUnavailable,
  type SurfaceOperationResult,
} from "@stanley2058/lilac-surface-contracts/adapter";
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
import type { PromptEvidence } from "./turn-order";

const logger = createLogger({ module: "request-composition:checkpoint" });

/** By surface message ID, for the messages of the bot. */
export type SurfaceSnapshots = ReadonlyMap<string, TranscriptSnapshot | null>;

/** The request that has the message, or null when none has it. Undefined when that is not known. */
export type FindRequestId = (messageId: string) => string | null | undefined;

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
}): SurfaceOperationResult<Map<string, TranscriptSnapshot | null>> {
  const snapshots = new Map<string, TranscriptSnapshot | null>();
  if (!input.transcriptStore) return Result.ok(snapshots);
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
      if (resolved.error._tag === "TranscriptStoreSqliteDriverFailure") {
        return Result.err(
          new SurfaceUnavailable({
            platform: "discord",
            operation: "read-message",
            message: "The Discord message transcript could not be read",
          }),
        );
      }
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
  return Result.ok(snapshots);
}

/** Whether the row has the conversation before its request too, as a summary. */
export function holdsEarlierConversation(snapshot: TranscriptSnapshot): boolean {
  return snapshot.contextMeta?.type === "compaction" || holdsSummary(snapshot);
}

export function holdsSummary({ messages: [first] }: TranscriptSnapshot): boolean {
  return first !== undefined && isCompactionSummaryMessage(first);
}

/**
 * What a compacted run adds to a prompt that has the conversation before it from another row. When an earlier turn
 * stands between the summary and the turn, the summary has nothing of the turn. Otherwise it can have the first steps.
 * Messages of users say nothing, because a compaction keeps the newest ones even when it summarizes the work on them.
 */
export function ownTurnOfACompactedRun(snapshot: TranscriptSnapshot): StoredMessageV1[] {
  const { requestId, sessionId, messages } = snapshot;
  const origin = requestOriginId(requestId, sessionId);
  const start = isWakeRequest(requestId)
    ? findPromptOfAWake(messages)
    : messages.findIndex((message) => discordInputMessageIds([message]).has(origin ?? ""));
  const hasEarlierTurn = messages.slice(1, Math.max(1, start)).some(({ role }) => role !== "user");
  return hasEarlierTurn ? messages.slice(start) : messages;
}

function sortedInputIds(messages: readonly StoredMessageV1[]): string[] {
  return [...discordInputMessageIds(messages)].toSorted(compareSnowflakes);
}

/** A compaction keeps the newest input word for word, so its ID tells how far a checkpoint goes. */
function newestInputId({ messages }: TranscriptSnapshot): string | undefined {
  return sortedInputIds(messages).at(-1);
}

/** What users wrote after this message is in the row only if it joined the run. The ID of a batch names no message. */
function newestInputAtStart(snapshot: TranscriptSnapshot): string | undefined {
  const { requestId, sessionId, messages } = snapshot;
  const start = Math.max(0, findPromptOfAWake(messages));
  const begin = isWakeRequest(requestId)
    ? sortedInputIds(messages.slice(0, start)).at(-1)
    : requestOriginId(requestId, sessionId);
  return begin ?? sortedInputIds(messages)[0];
}

/**
 * What a compacted run has, as far as a stored fact proves it. The place of a message in the chat proves nothing,
 * because a message can wait, miss the run or join another one. Without proof it is repeated, because a message that
 * is in no prompt is lost.
 */
function provenCoverage(input: {
  checkpoint: TranscriptSnapshot;
  findRequestId?: FindRequestId;
  promptEvidence?: PromptEvidence;
}): {
  hasTurn(turn: TranscriptSnapshot, messageId: string): boolean;
  hasMessage(messageId: string): boolean;
} {
  const { checkpoint, findRequestId, promptEvidence = {} } = input;
  const covered = new Set([
    ...discordInputMessageIds(checkpoint.messages),
    ...(checkpoint.promptMessageIds ?? []),
  ]);
  const origin = requestOriginId(checkpoint.requestId, checkpoint.sessionId);
  const missedRequestId =
    origin === undefined || isWakeRequest(checkpoint.requestId)
      ? undefined
      : promptEvidence.findMissedRequestId?.(origin);
  const hasTurn = (turn: TranscriptSnapshot, messageId: string): boolean => {
    const { promptComposedTs } = checkpoint;
    if (turn.requestId === checkpoint.requestId) return true;
    if (promptComposedTs === undefined || turn.updatedTs > promptComposedTs) return false;
    if (turn.requestId === missedRequestId) return true;
    const posts = promptEvidence.listPosts?.(turn.requestId, promptComposedTs);
    return (posts ?? [messageId]).some((id) => covered.has(id));
  };
  return {
    hasTurn,
    hasMessage: (messageId) =>
      covered.has(messageId) || findRequestId?.(messageId) === checkpoint.requestId,
  };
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

/** What came after this message can be missing in the compacted conversation behind these messages or the ended turn. */
export function lastCoveredMessageId(input: {
  messageIds: readonly string[];
  snapshots: SurfaceSnapshots;
  endedTurn: TranscriptSnapshot | null;
}): string | undefined {
  const { endedTurn } = input;
  const { checkpoint } = findFurthestCheckpoint(input.messageIds, input.snapshots);
  if (endedTurn && holdsEarlierConversation(endedTurn) && goesFurther(endedTurn, checkpoint))
    return newestInputAtStart(endedTurn);
  return checkpoint ? newestInputAtStart(checkpoint) : undefined;
}

export function selectNewestReachableCheckpoint<T>(input: {
  chainOldestToNewest: readonly T[];
  snapshots: SurfaceSnapshots;
  currentRequestId?: string;
  currentMessageIds?: ReadonlySet<string>;
  /** The row of a request that ended just before the current input, and that the chain does not show. */
  endedTurn?: TranscriptSnapshot | null;
  findRequestId?: FindRequestId;
  promptEvidence?: PromptEvidence;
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

  const coverage = provenCoverage({ ...input, checkpoint });
  const descendants = original.filter((item, index) => {
    if (isCurrent(item)) return true;
    const turn = snapshotAt(index);
    const messageId = input.getMessageId(item);
    return !(turn ? coverage.hasTurn(turn, messageId) : coverage.hasMessage(messageId));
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
