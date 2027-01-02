import { buildGeneratedMessage, generatedMessageMetadata } from "@stanley2058/lilac-agent";
import type { SqliteAnswerStore } from "@stanley2058/lilac-request-delivery/answer-store";
import { discordInputTime } from "@stanley2058/lilac-surface-discord/discord-input";
import type { ModelMessage, UserModelMessage } from "ai";
import type { Enqueued } from "./session-queue";
import { unwrapOrSignalHostFailure } from "./errors";

const DAY_MS = 24 * 60 * 60_000;
export const EXPIRED_INPUT_TEXT =
  "This request expired after a day without progress. Please send it again if you still need it.";
export const INTERRUPTED_TURN_TEXT =
  "This request was interrupted after a day without progress. Check any actions already taken before continuing.";

export function originalInputTime(entry: Enqueued): number | undefined {
  const ref = entry.currentTurnMessageRef;
  const composed = entry.promptComposedTs;
  if (ref?.platform !== "discord") return composed;
  const sent = discordInputTime(entry.storedMessages, ref.messageId);
  if (sent === undefined) return composed;
  return Math.min(sent, composed ?? sent);
}

export function interactiveExpired(lastProgressAt: number, now: number): boolean {
  return now - lastProgressAt >= DAY_MS;
}

export type DisruptionStore = Partial<
  Pick<SqliteAnswerStore, "recordDisruption" | "pendingDisruptions" | "acknowledgeDisruptions">
>;

function progress(entry: Enqueued, at: number | undefined): string {
  const confirmed =
    entry.recovery || (at !== undefined && at > (entry.promptComposedTs ?? at))
      ? "a saved step of the request"
      : "the original input";
  return `Last confirmed progress was ${confirmed}${at === undefined ? " at an unknown time" : " at " + new Date(at).toISOString()}. The duration of downtime is unknown.`;
}

export function interruption(entry: Enqueued, at: number | undefined): string {
  return `Request ${entry.requestId} expired and was interrupted. ${progress(entry, at)} The outcome of any unconfirmed actions is unknown. Verify them before continuing. Wait for a new instruction.`;
}

function restartDescription(entry: Enqueued): string {
  if (entry.recovery?.finishedReply)
    return `Core downtime affected request ${entry.requestId} after a confirmed answer.`;
  if (entry.recovery)
    return `Core downtime interrupted request ${entry.requestId} when the server restarted.`;
  return `Core downtime interrupted request ${entry.requestId} and no checkpoint is available.`;
}

export function recordFailedRecovery(entry: Enqueued, store: DisruptionStore | undefined) {
  if (!entry.resumed || !entry.requestDeliveryId) return;
  return store?.recordDisruption?.(
    entry.sessionId,
    `recovery-failed:${entry.requestDeliveryId}`,
    `${restartDescription(entry)} ${progress(entry, entry.lastProgressAt ?? entry.promptComposedTs)} Recovery failed before a model step completed. Verify any unconfirmed effects before repeating the work.`,
  );
}

/** Add unread facts after compaction, including on retry. Only a completed model step consumes them. */
export function runDisruptions(entry: Enqueued, store: DisruptionStore | undefined) {
  const { sessionId } = entry;
  const at = entry.lastProgressAt ?? entry.promptComposedTs;
  // Another interruption can occur before the checkpoint advances. Only retries of this run share an ID.
  const restartId = entry.resumed ? `restart:${crypto.randomUUID()}` : "";
  let pendingRestart = entry.resumed;
  let prepared: string[] = [];
  let sent: string[] | undefined;
  // Wall time advances in system sleep while the process monotonic clock stands still.
  entry.clockOffset ??= Date.now() - performance.now();
  function observeClock(lastProgressAt: number): void {
    const now = Date.now();
    const current = now - performance.now();
    const gap = current - (entry.clockOffset ?? current);
    if (gap < 1_000) {
      entry.clockOffset = current;
      return;
    }
    const saved = store?.recordDisruption?.(
      sessionId,
      `suspended:${entry.requestDeliveryId}:${now}`,
      `Request ${entry.requestId} was interrupted by a clock gap of about ${Math.round(gap / 1000)} seconds. Last confirmed progress was at ${new Date(lastProgressAt).toISOString()}. Verify any outstanding operations whose outcomes are unknown before repeating them.`,
    );
    if (saved) unwrapOrSignalHostFailure(saved);
    entry.clockOffset = current;
  }
  // A native steer inherits the exact parent input. Keep notices before the steer even after
  // acknowledgement, and restore the same identifiers if compaction drops them before delivery.
  function initialNotices(messages: readonly ModelMessage[]): UserModelMessage[] {
    const read = store?.pendingDisruptions?.(sessionId);
    const facts = read ? unwrapOrSignalHostFailure(read) : [];
    prepared = facts.map((fact) => fact.key);
    if (!pendingRestart && !facts.length) return [];
    const present = new Set(messages.map((message) => generatedMessageMetadata(message)?.id));
    const notices: UserModelMessage[] = [];
    if (pendingRestart && !present.has(restartId)) {
      const event = restartDescription(entry);
      notices.push(
        buildGeneratedMessage({
          kind: "restart_notice",
          id: restartId,
          content: `${event} ${progress(entry, at)} Resume from confirmed history. Tool effects and delivery of partial text may have occurred but are uncertain. Verify before repeating an action or sending text again.`,
        }),
      );
    }
    for (const fact of facts) {
      const id = `disruption:${fact.key}`;
      if (present.has(id)) continue;
      notices.push(
        buildGeneratedMessage({
          kind: "restart_notice",
          id,
          content: `Core downtime or interrupted work in this conversation. Use the last confirmed state and verify uncertain results before retrying.\n${fact.text}`,
        }),
      );
    }
    return notices;
  }
  function decorate(messages: readonly ModelMessage[]): ModelMessage[] {
    return [...messages, ...initialNotices(messages)];
  }
  function requestSent(): void {
    sent = prepared;
  }
  function consumed(): void {
    pendingRestart = false;
    const included = sent ?? prepared;
    // Native steering can finish an inherited turn without sending a new model request.
    // Adapters without send events use their last prepared input throughout.
    if (sent) sent = [];
    prepared = [];
    if (!included.length) return;
    const saved = store?.acknowledgeDisruptions?.(sessionId, included);
    if (saved) unwrapOrSignalHostFailure(saved);
  }
  return {
    initialNotices,
    decorate,
    requestSent,
    consumed,
    observeClock,
    hasUnreadRestart: () => pendingRestart,
  };
}
