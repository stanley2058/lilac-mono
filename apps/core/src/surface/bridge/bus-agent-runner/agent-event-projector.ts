import { type ModelMessage } from "ai";
import { openAIMessagePhase } from "@stanley2058/lilac-utils";
import { withBlankLineBetweenTextParts } from "@stanley2058/lilac-transcript/assistant-text-history";
import { clampReasoningDetail } from "../relay-output-reducer";
import { resolveReplyDeliveryFromFinalText } from "@stanley2058/lilac-surface-contracts/reply-directive";
import { REASONING_DETAIL_MAX_CHARS } from "./output-publisher";

export type AssistantTextPartBoundaryState = {
  lastTextPartId: string | null;
  pendingRecoveryTextBoundary: boolean;
  pendingTextPartStartIds: Set<string>;
};

export function createAssistantTextPartBoundaryState(
  partialText: string | undefined,
): AssistantTextPartBoundaryState {
  return {
    lastTextPartId: null,
    pendingRecoveryTextBoundary: Boolean(partialText?.trim()),
    pendingTextPartStartIds: new Set<string>(),
  };
}

/** The end of the published reply that no message has, because its turn was interrupted. */
export function interruptedReplyText(
  publishedText: string,
  response: readonly ModelMessage[],
): string {
  const stored = response.flatMap(({ role, content }) => {
    if (role !== "assistant") return [];
    if (typeof content === "string") return [content];
    return content.flatMap((part) => (part.type === "text" ? [part.text] : []));
  });
  let end = 0;
  for (const text of stored) {
    const start = publishedText.indexOf(text, end);
    if (start >= 0) end = start + text.length;
  }
  return publishedText.slice(end).trimStart();
}

export function markAssistantTextPartStarted(
  state: AssistantTextPartBoundaryState,
  partId: string,
): void {
  state.pendingTextPartStartIds.add(partId);
}

export function markAssistantTextPartEnded(
  state: AssistantTextPartBoundaryState,
  partId: string,
): void {
  state.pendingTextPartStartIds.delete(partId);
}

export function consumeAssistantTextDelta(params: {
  state: AssistantTextPartBoundaryState;
  finalText: string;
  recoveryPartialText?: string;
  partId: string;
  delta: string;
}): string {
  const startedNewTextBlock = params.state.pendingTextPartStartIds.has(params.partId);
  const hasPartBoundary =
    startedNewTextBlock ||
    (params.state.lastTextPartId !== null && params.partId !== params.state.lastTextPartId);
  const accumulatedTextForBoundary =
    params.finalText.length > 0 ? params.finalText : (params.recoveryPartialText ?? "");
  const nextDelta = withBlankLineBetweenTextParts({
    accumulatedText: accumulatedTextForBoundary,
    delta: params.delta,
    partChanged: hasPartBoundary || params.state.pendingRecoveryTextBoundary,
  });
  if (nextDelta.length > 0) {
    const boundaryResolvedByThisDelta = /\S/u.test(params.delta);
    if (boundaryResolvedByThisDelta) {
      params.state.pendingRecoveryTextBoundary = false;
      params.state.pendingTextPartStartIds.delete(params.partId);
    }
  }
  params.state.lastTextPartId = params.partId;
  return nextDelta;
}

export function removeSilentAssistantTurnMessages(input: {
  messages: readonly ModelMessage[];
  startIndex: number;
  messageCount: number;
}): ModelMessage[] {
  const endIndex = input.startIndex + input.messageCount;
  const messages: ModelMessage[] = [];

  for (let index = 0; index < input.messages.length; index += 1) {
    const message = input.messages[index]!;
    if (index < input.startIndex || index >= endIndex || message.role !== "assistant") {
      messages.push(message);
      continue;
    }

    const text = (() => {
      if (typeof message.content === "string") return message.content;
      const textParts = message.content.filter((part) => part.type === "text");
      const finalAnswerParts = textParts.filter(
        (part) => openAIMessagePhase(part.providerOptions) === "final_answer",
      );
      return (finalAnswerParts.length > 0 ? finalAnswerParts : textParts)
        .map((part) => part.text)
        .join("\n\n");
    })();
    if (resolveReplyDeliveryFromFinalText(text) !== "skip") {
      messages.push(message);
      continue;
    }
    if (typeof message.content === "string") continue;

    const content = message.content.filter((part) => part.type !== "text");
    if (content.every((part) => part.type === "reasoning")) continue;
    messages.push({ ...message, content });
  }

  return messages;
}

export type ReasoningChunkState = {
  chunks: Map<string, string>;
  /** Published text of the chunks past the limit, which later deltas cannot change. */
  clamped: Map<string, string>;
  lastSnapshot: string | null;
  seq: number;
};

export function createReasoningChunkState(): ReasoningChunkState {
  return { chunks: new Map(), clamped: new Map(), lastSnapshot: null, seq: 0 };
}

export function resetReasoningChunks(state: ReasoningChunkState): void {
  state.chunks.clear();
  state.clamped.clear();
  state.lastSnapshot = null;
  state.seq += 1;
}

function publishedReasoning(state: ReasoningChunkState, chunkId: string, chunk: string): string {
  const known = state.clamped.get(chunkId);
  if (known !== undefined) return known;
  if (chunk.length <= REASONING_DETAIL_MAX_CHARS) return chunk;
  // The relay trims before it measures, so a raw cut can lose its truncation marker; publish
  // the relay's own clamped form once the chunk is past the limit.
  const clamped = clampReasoningDetail(chunk);
  if (chunk.trim().length > REASONING_DETAIL_MAX_CHARS) state.clamped.set(chunkId, clamped);
  return clamped;
}

export function consumeReasoningChunkEvent(
  state: ReasoningChunkState,
  event:
    | { type: "start"; chunkId: string }
    | { type: "delta"; chunkId: string; delta: string }
    | { type: "end"; chunkId: string },
): {
  publishStart: boolean;
  snapshot: { delta: string; seq: number } | null;
} {
  if (event.type === "end") {
    state.chunks.delete(event.chunkId);
    state.clamped.delete(event.chunkId);
    return { publishStart: false, snapshot: null };
  }

  if (event.type === "start") {
    if (!state.chunks.has(event.chunkId)) {
      state.chunks.set(event.chunkId, "");
    }
    state.lastSnapshot = null;
    return { publishStart: true, snapshot: null };
  }

  const publishStart = !state.chunks.has(event.chunkId);
  const chunk = `${state.chunks.get(event.chunkId) ?? ""}${event.delta}`;
  state.chunks.set(event.chunkId, chunk);
  if (event.delta.length === 0) {
    return { publishStart, snapshot: null };
  }

  const snapshot = publishedReasoning(state, event.chunkId, chunk);
  if (snapshot === state.lastSnapshot) return { publishStart, snapshot: null };
  state.lastSnapshot = snapshot;
  state.seq += 1;
  return { publishStart, snapshot: { delta: snapshot, seq: state.seq } };
}
