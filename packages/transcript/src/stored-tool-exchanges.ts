import { INTERRUPTED_TOOL_CALL_ERROR } from "@stanley2058/lilac-agent";
import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";

type AssistantMessage = Extract<StoredMessageV1, { role: "assistant" }>;
type AssistantPart = Exclude<AssistantMessage["content"], string>[number];
type ToolMessage = Extract<StoredMessageV1, { role: "tool" }>;

export type ToolExchangeRepair = {
  readonly messages: StoredMessageV1[];
  readonly repeatedCallIds: readonly string[];
  readonly orphanResultIds: readonly string[];
  readonly unansweredCallIds: readonly string[];
  /** Where the message that was at this position is now. */
  readonly positionOf: (index: number) => number;
};

/**
 * An agent refuses a history that repeats a tool call, or that has a call or a result without the
 * other. One that is stored like that would fail every later run. Returns null when it is sound.
 */
export function repairStoredToolExchanges(
  messages: readonly StoredMessageV1[],
): ToolExchangeRepair | null {
  const repaired: StoredMessageV1[] = [];
  const positions: number[] = [];
  const seen = new Set<string>();
  const open = new Map<string, string>();
  const repeatedCallIds: string[] = [];
  const orphanResultIds: string[] = [];
  const unansweredCallIds: string[] = [];

  const answerOpenCalls = (): void => {
    if (open.size === 0) return;
    unansweredCallIds.push(...open.keys());
    repaired.push({
      role: "tool",
      content: [...open].map(([toolCallId, toolName]) => ({
        type: "tool-result",
        toolCallId,
        toolName,
        output: { type: "error-text", value: INTERRUPTED_TOOL_CALL_ERROR },
      })),
    });
    open.clear();
  };
  const isSound = (part: AssistantPart | ToolMessage["content"][number]): boolean => {
    if (part.type === "tool-result") {
      if (open.delete(part.toolCallId)) return true;
      orphanResultIds.push(part.toolCallId);
      return false;
    }
    if (part.type !== "tool-call") return true;
    if (seen.has(part.toolCallId)) {
      repeatedCallIds.push(part.toolCallId);
      return false;
    }
    seen.add(part.toolCallId);
    open.set(part.toolCallId, part.toolName);
    return true;
  };

  for (const message of messages) {
    if (message.role === "user" || message.role === "system") answerOpenCalls();
    positions.push(repaired.length);
    if (message.role === "assistant" && typeof message.content !== "string") {
      const content = message.content.filter(isSound);
      if (content.length === message.content.length) repaired.push(message);
      else if (content.some((part) => part.type !== "reasoning"))
        repaired.push({ ...message, content });
      continue;
    }
    if (message.role === "tool") {
      const content = message.content.filter(isSound);
      if (content.length === message.content.length) repaired.push(message);
      else if (content.length > 0) repaired.push({ ...message, content });
      continue;
    }
    repaired.push(message);
  }
  answerOpenCalls();

  const repairs = repeatedCallIds.length + orphanResultIds.length + unansweredCallIds.length;
  if (repairs === 0) return null;
  return {
    messages: repaired,
    repeatedCallIds,
    orphanResultIds,
    unansweredCallIds,
    positionOf: (index) => positions[index] ?? repaired.length,
  };
}
