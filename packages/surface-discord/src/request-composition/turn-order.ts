import type { TranscriptSnapshot } from "@stanley2058/lilac-transcript/transcript-store";

import { compareSnowflakes, requestOriginId } from "../discord-message-position";
import { isWakeRequest } from "../wake-history";
import type { FindRequestId, SurfaceSnapshots } from "./checkpoint-selection";

export type PromptEvidence = {
  /** The request that the message came too late for. Its prompt has the work of that request instead. */
  findMissedRequestId?: FindRequestId;
  /** The messages of the request that the chat had at that time. */
  listPosts?: (requestId: string, at: number) => readonly string[];
};

/**
 * The answer of a run can come below that of a later run which had its work in the prompt. Its turn then belongs
 * before the message of the later run.
 */
export function inPromptOrder<T extends { messageId: string }>(
  chain: readonly T[],
  snapshots: SurfaceSnapshots,
  evidence: PromptEvidence,
): T[] {
  const ordered: T[] = [];
  for (const message of chain) {
    const turn = snapshots.get(message.messageId);
    const reader = turn
      ? ordered.findIndex(({ messageId }) => hadWorkOf(snapshots.get(messageId), turn, evidence))
      : -1;
    if (reader < 0) {
      ordered.push(message);
      continue;
    }
    const { requestId, sessionId } = snapshots.get(ordered[reader]!.messageId)!;
    const origin = requestOriginId(requestId, sessionId);
    const start = ordered.findIndex(({ messageId }) => messageId === origin);
    ordered.splice(start < 0 ? reader : start, 0, message);
  }
  return ordered;
}

/** Whether the prompt of the reader seems to have had the work of the other turn. Only their order depends on it. */
function hadWorkOf(
  reader: TranscriptSnapshot | null | undefined,
  turn: TranscriptSnapshot,
  { findMissedRequestId, listPosts }: PromptEvidence,
): boolean {
  if (reader?.promptComposedTs === undefined || reader.requestId === turn.requestId) return false;
  if (turn.updatedTs > reader.promptComposedTs || isWakeRequest(reader.requestId)) return false;
  const origin = requestOriginId(reader.requestId, reader.sessionId);
  if (origin === undefined) return false;
  if (findMissedRequestId?.(origin) === turn.requestId) return true;
  const posts = listPosts?.(turn.requestId, reader.promptComposedTs) ?? [];
  return posts.some(
    (messageId) =>
      reader.promptMessageIds?.includes(messageId) ?? compareSnowflakes(messageId, origin) < 0,
  );
}
