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

/** What users wrote after this message is in the row only if it joined the run. */
function newestInputAtStart(snapshot: TranscriptSnapshot): string | undefined {
  const { requestId, sessionId, messages } = snapshot;
  if (!isWakeRequest(requestId)) return requestOriginId(requestId, sessionId);
  const start = Math.max(0, findPromptOfAWake(messages));
  return newestInputId({ ...snapshot, messages: messages.slice(0, start) });
}

/**
 * Finds the messages that are older than the newest one of a compacted run, but that the run never had. Only the
 * request of such a message tells, because the summary of a message that joined the run does not name it.
 */
function leftOutFinder(input: {
  checkpoint: TranscriptSnapshot;
  snapshots: SurfaceSnapshots;
  findRequestId: FindRequestId;
}): (messageId: string) => boolean {
  const { checkpoint, findRequestId } = input;
  const start = newestInputAtStart(checkpoint);
  if (start === undefined) return () => false;
  const held = discordInputMessageIds(checkpoint.messages);
  const requestIds = new Map(
    [...input.snapshots.values()].flatMap((turn) => {
      const origin = turn && requestOriginId(turn.requestId, turn.sessionId);
      return origin && !isWakeRequest(turn.requestId) ? [[origin, turn.requestId] as const] : [];
    }),
  );
  const beganLater = (requestId: string): boolean => {
    const origin = requestOriginId(requestId, checkpoint.sessionId);
    return origin !== undefined && compareSnowflakes(origin, start) > 0;
  };
  return (messageId) => {
    if (compareSnowflakes(messageId, start) <= 0 || held.has(messageId)) return false;
    const requestId = requestIds.get(messageId) ?? findRequestId(messageId);
    if (requestId) return requestId !== checkpoint.requestId && beganLater(requestId);
    // No request has the message. This says nothing once the requests of that time are forgotten.
    return (
      requestId === null &&
      !input.snapshots.has(messageId) &&
      typeof findRequestId(start) === "string"
    );
  };
}

type PromptEvidence = {
  /** The request that the message came too late for. Its prompt has the work of that request instead. */
  findMissedRequestId?: FindRequestId;
  /** The messages of the request that the chat had at that time. */
  listPosts?: (requestId: string, at: number) => readonly string[];
};

/**
 * Tells whether the prompt of a compacted run had a turn. The place of its answer in the chat does not tell that,
 * because an answer can stay above a prompt that was put together before it, or come below one that had its work.
 */
function promptContents(
  checkpoint: TranscriptSnapshot,
  { findMissedRequestId, listPosts }: PromptEvidence,
): {
  cameLater: (turn: TranscriptSnapshot) => boolean;
  hadWork: (turn: TranscriptSnapshot) => boolean;
} {
  const { promptComposedTs, requestId, sessionId } = checkpoint;
  if (promptComposedTs === undefined) return { cameLater: () => false, hadWork: () => false };
  const origin = isWakeRequest(requestId) ? undefined : requestOriginId(requestId, sessionId);
  const cameLater = (turn: TranscriptSnapshot): boolean => turn.updatedTs > promptComposedTs;
  return {
    cameLater,
    hadWork: (turn) => {
      if (origin === undefined || cameLater(turn)) return false;
      if (findMissedRequestId?.(origin) === turn.requestId) return true;
      const posts = listPosts?.(turn.requestId, promptComposedTs) ?? [];
      return posts.some((messageId) => compareSnowflakes(messageId, origin) < 0);
    },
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

/** The compacted conversation behind these messages or the ended turn has every message up to this one. */
export function lastCoveredMessageId(input: {
  messageIds: readonly string[];
  snapshots: SurfaceSnapshots;
  endedTurn: TranscriptSnapshot | null;
}): string | undefined {
  const { endedTurn } = input;
  const { checkpoint } = findFurthestCheckpoint(input.messageIds, input.snapshots);
  if (endedTurn && holdsEarlierConversation(endedTurn) && goesFurther(endedTurn, checkpoint))
    return newestInputAtStart(endedTurn) ?? newestInputId(endedTurn);
  return checkpoint ? (newestInputAtStart(checkpoint) ?? newestInputId(checkpoint)) : undefined;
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

  const newestCovered = newestInputId(checkpoint);
  const isLeftOut = leftOutFinder({
    checkpoint,
    snapshots: input.snapshots,
    findRequestId: input.findRequestId ?? (() => undefined),
  });
  const { cameLater, hadWork } = promptContents(checkpoint, input.promptEvidence ?? {});
  const descendants = original.filter((item, index) => {
    if (isCurrent(item)) return true;
    const turn = snapshotAt(index);
    if (turn?.requestId === checkpoint.requestId) return false;
    if (index > frontierIndex) return !turn || !hadWork(turn);
    if (turn && cameLater(turn)) return true;
    const newestInput = turn ? newestTurnInputId(turn) : input.getMessageId(item);
    if (newestCovered === undefined || newestInput === undefined) return false;
    return compareSnowflakes(newestInput, newestCovered) > 0 || isLeftOut(newestInput);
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
