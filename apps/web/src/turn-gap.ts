import type { DisplayMessage, TurnSlot } from "@stanley2058/lilac-client-protocol";

export const isPrompt = (message: DisplayMessage) =>
  message.role === "user" && message.metadata?.inputMode !== "steer";
/** A message another surface delivered into the turn, which also renders above its response. */
export const isIncoming = (message: DisplayMessage) =>
  message.role === "assistant" &&
  !!message.metadata?.inputId &&
  message.metadata.inputMode !== "steer";
export const hasScheduleCard = (message: DisplayMessage) =>
  message.parts.some((part) => part.type === "data-schedule");
/** What started a scheduled turn. It renders where a prompt would. */
export const isScheduledRun = (message: DisplayMessage) =>
  hasScheduleCard(message) && message.metadata?.inputMode !== "steer";
export const isTurnLeadIn = (message: DisplayMessage) =>
  isPrompt(message) || isIncoming(message) || isScheduledRun(message);

export function splitTurnLeadIn(messages: readonly DisplayMessage[]) {
  const prompt = messages.find(isPrompt);
  const incoming = messages.find(isIncoming);
  const scheduled = messages.find(isScheduledRun);
  return {
    prompt,
    incoming,
    scheduled,
    response: messages.filter(
      (message) => message !== prompt && message !== incoming && message !== scheduled,
    ),
  };
}

/**
 * Core sends a long turn's first message with its newest ones, and cuts only a newest message too
 * large to send whole, so a break in message positions marks missing messages after the first and
 * no break means the newest one lacks its end.
 */
export function unloadedPlace(messages: readonly DisplayMessage[]): "top" | "after-first" | "end" {
  if (messages[0]?.metadata?.position !== 0) return "top";
  return firstGap(messages) < 0 ? "end" : "after-first";
}

function firstGap(messages: readonly DisplayMessage[]): number {
  return messages.findIndex((message, index) => message.metadata?.position !== index);
}

/**
 * Messages a page loaded into the gap wait until it closes, so the load button stays at the gap.
 */
export function aroundTurnGap(
  messages: readonly DisplayMessage[],
  isLeadIn: (message: DisplayMessage) => boolean,
): readonly DisplayMessage[] {
  if (unloadedPlace(messages) !== "after-first") return messages;
  const after = messages.slice(firstGap(messages));
  return isLeadIn(messages[0]!) ? [messages[0]!, ...after] : after;
}

/**
 * Loads until no messages are missing after the turn's first one, so the load button, which sits at
 * that gap, never stays above messages that already loaded.
 */
export async function loadTurnGap(
  load: () => Promise<void>,
  read: () => TurnSlot | undefined,
): Promise<void> {
  const current = read();
  let cursor = current?.kind === "ready" ? current.partsCursor : undefined;
  while (cursor) {
    await load();
    const slot = read();
    if (slot?.kind !== "ready" || unloadedPlace(slot.messages) !== "after-first") return;
    if (!slot.partsCursor || slot.partsCursor === cursor) return;
    cursor = slot.partsCursor;
  }
}
