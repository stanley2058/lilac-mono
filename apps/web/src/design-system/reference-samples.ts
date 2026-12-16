import type {
  ConversationReference,
  DisplayMessage,
  ReferenceTurn,
} from "@stanley2058/lilac-client-protocol";
import type { ReferencePage } from "../reference-pages";
import { now } from "./shared";

const sessionId = "example-linked-thread";
const startedAt = now - 600_000;

const messages: DisplayMessage[] = [
  {
    id: "linked-question",
    role: "user",
    metadata: { position: 0, createdAt: startedAt, authorDisplayName: "Alex Chen" },
    parts: [{ type: "text", text: "Why did the nightly reindex slow down last week?" }],
  },
  {
    id: "linked-work",
    role: "assistant",
    metadata: { position: 0, createdAt: startedAt + 4_000, phase: "commentary" },
    parts: [
      {
        type: "data-activity",
        id: "linked-search",
        data: { kind: "tool", label: "Searched the deploy log", state: "complete" },
      },
      {
        type: "data-activity",
        id: "linked-read",
        data: { kind: "tool", label: "Read the shard report", state: "complete" },
      },
    ],
  },
  {
    id: "linked-answer",
    role: "assistant",
    metadata: { position: 0, createdAt: startedAt + 48_000, phase: "final" },
    parts: [
      {
        type: "text",
        text: "Shards 7 and 12 hold **twice the documents** of the others, so the merge waits on them.\n\nRebalancing both before the next run should bring it back under an hour.",
      },
    ],
  },
];
const turns: ReferenceTurn[] = [
  {
    turnId: "linked-turn",
    position: 0,
    state: "complete",
    startedAt,
    settledAt: startedAt + 52_000,
  },
];

const title = "Search latency investigation";
export const linkedConversation: ReferencePage = { title, messages, turns, messageFound: true };

/** Two links into one conversation, as the gallery's cached server replies. */
export const referenceSamples: { target: ConversationReference; snippet: string }[] = [
  {
    target: { surface: "native", sessionId, messageId: "linked-question" },
    snippet: "Why did the nightly reindex slow down last week?",
  },
  {
    target: { surface: "native", sessionId, messageId: "linked-answer" },
    snippet: "Shards 7 and 12 hold twice the documents of the others, so the merge waits on t…",
  },
];
