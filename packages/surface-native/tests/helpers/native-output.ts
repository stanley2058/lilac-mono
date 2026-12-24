import type { ReadyTurnSlot } from "@stanley2058/lilac-client-protocol";
import type { NativeOutputEvent, NativeOutputPayload } from "@stanley2058/lilac-event-bus";

export function slot(): ReadyTurnSlot {
  return {
    kind: "ready",
    slotId: "slot",
    position: 0,
    turnId: "turn",
    state: "running",
    messages: [{ id: "user", role: "user", parts: [{ type: "text", text: "Hello" }] }],
  };
}
export function event(
  payload: NativeOutputPayload,
  attemptId = "attempt",
  sequence = 1,
): NativeOutputEvent {
  return {
    threadId: "thread",
    turnId: "turn",
    generation: 0,
    requestId: "native:thread:request",
    attemptId,
    sequence,
    ordinal: sequence,
    eventId: `event_${sequence}`,
    occurredAt: 100,
    payload,
  };
}
export function text(
  position: number,
  value: string,
  stepId = "step",
  phase: "commentary" | "final_answer" = "commentary",
): Extract<NativeOutputPayload, { type: "text" }> {
  return {
    type: "text",
    partId: `part-${position}`,
    stepId,
    position,
    phase,
    text: value,
    incomplete: false,
  };
}
export function outputText(value: ReadyTurnSlot): string {
  return value.messages
    .flatMap((message) => message.parts)
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("");
}
