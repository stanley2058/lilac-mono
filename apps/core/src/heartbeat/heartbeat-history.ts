import {
  HEARTBEAT_SESSION_ID,
  isHeartbeatAckText,
} from "@stanley2058/lilac-surface-contracts/heartbeat-session";
import type {
  TranscriptSnapshot,
  TranscriptStore,
} from "@stanley2058/lilac-transcript/transcript-store";

/** Older versions stored only the last answer of each wake, which no wake can go on from. */
export function isHeartbeatHistory({ messages }: Pick<TranscriptSnapshot, "messages">): boolean {
  return messages.some((message) => message.role === "user");
}

/** A wake that failed also leaves a history, but it can have ended before it did anything. */
export function hasFinishedHeartbeatWake(store: TranscriptStore | null): boolean {
  const latest = store?.getLatestTranscriptBySession?.({ sessionId: HEARTBEAT_SESSION_ID });
  const transcript = latest?.unwrapOr(null);
  if (!transcript || !isHeartbeatHistory(transcript)) return false;
  return transcript.messages.some((message) => {
    if (message.role !== "assistant") return false;
    if (typeof message.content === "string") return isHeartbeatAckText(message.content);
    return message.content.some((part) => part.type === "text" && isHeartbeatAckText(part.text));
  });
}
