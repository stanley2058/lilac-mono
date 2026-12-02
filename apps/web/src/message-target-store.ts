import { createStore } from "zustand/vanilla";

export type MessageLocation = { position: number; messageId: string };
export type MessageTarget = MessageLocation & {
  threadId: string;
  /** The element to bring to the top: the message itself or the workflow card inside it. */
  element: "message" | "workflow-card";
};

export const messageTargetStore = createStore<{
  /** A one-shot request for a thread's timeline to open at a message instead of its end. */
  target?: MessageTarget;
  /** The message a jump is bringing into view, so its turn can open the work section holding it. */
  revealing?: string;
}>(() => ({}));

export function openThreadAtWorkflowCard(threadId: string, source: MessageLocation) {
  messageTargetStore.setState({ target: { threadId, ...source, element: "workflow-card" } });
}

export function openThreadAtMessage(threadId: string, location: MessageLocation) {
  messageTargetStore.setState({ target: { threadId, ...location, element: "message" } });
}

export function clearMessageTarget() {
  messageTargetStore.setState({ target: undefined });
}

export function setRevealingMessage(messageId?: string) {
  messageTargetStore.setState({ revealing: messageId });
}
