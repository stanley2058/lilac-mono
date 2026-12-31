import { Result, type Result as ResultType } from "better-result";
import { isCompactionSummaryMessage, isGeneratedMessage } from "@stanley2058/lilac-agent";
import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import { parseRequestId } from "@stanley2058/lilac-surface-contracts/request-ids";
import type {
  TranscriptSnapshot,
  TranscriptStore,
  TranscriptStoreReadError,
} from "@stanley2058/lilac-transcript/transcript-store";
import { discordInputMessageIds } from "./discord-input";
import { completedSkipReply } from "./skip-reply";

export function isWakeRequest(requestId: string): boolean {
  const parsed = parseRequestId(requestId);
  if (parsed?.kind === "discord_message") return parsed.wakeId !== undefined;
  return parsed?.kind === "discord_wake";
}

function isPromptOfAWake(message: StoredMessageV1): boolean {
  return (
    message.role === "user" &&
    !isGeneratedMessage(message) &&
    !isCompactionSummaryMessage(message) &&
    discordInputMessageIds([message]).size === 0
  );
}

export function findPromptOfAWake(messages: readonly StoredMessageV1[]): number {
  return messages.findLastIndex(isPromptOfAWake);
}

/** A silent wake that compacted has the history before it in its row too, and so has one of an earlier version. */
export function ownTurnOfASilentWake({
  requestId,
  messages,
}: TranscriptSnapshot): StoredMessageV1[] | null {
  if (!isWakeRequest(requestId) || !completedSkipReply(messages)) return null;
  const start = findPromptOfAWake(messages);
  return start < 0 ? null : messages.slice(start);
}

/** A row of an earlier version has the history before its wake too, so it begins with something else. */
function holdsOnlyASilentWake({ requestId, messages }: TranscriptSnapshot): boolean {
  if (!isWakeRequest(requestId)) return false;
  if (!completedSkipReply(messages)) return false;
  const [first, ...others] = messages.filter(
    (message) =>
      message.role === "user" &&
      !isGeneratedMessage(message) &&
      discordInputMessageIds([message]).size === 0,
  );
  if (!first || others.length > 0) return false;
  return first === messages[0] && !isCompactionSummaryMessage(first);
}

type WakeHistory = {
  readonly history: TranscriptSnapshot | null;
  readonly silentTurns: readonly StoredMessageV1[];
};

/** A wake that said nothing is in no chat message, so only the rows of the session have it. */
export function readWakeHistory(
  store: TranscriptStore | undefined,
  sessionId: string,
): ResultType<WakeHistory, TranscriptStoreReadError> {
  const silentWakes: TranscriptSnapshot[] = [];
  while (true) {
    const beforeRequestId = silentWakes[0]?.requestId;
    const read = store?.getLatestTranscriptBySession?.({ sessionId, beforeRequestId });
    if (read?.isErr()) return Result.err(read.error);
    const history = read?.unwrapOr(null) ?? null;
    if (!history || !holdsOnlyASilentWake(history))
      return Result.ok({ history, silentTurns: silentWakes.flatMap(({ messages }) => messages) });
    silentWakes.unshift(history);
  }
}
