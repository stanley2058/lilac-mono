import { Database } from "bun:sqlite";

import { Result } from "better-result";

import { NativeStore } from "../../src/store";

export function outlineStore() {
  let now = 1_000_000_000_000;
  const store = new NativeStore(new Database(":memory:"), () => now);
  store.initialize().unwrap();
  store
    .upsertUser({
      id: "owner",
      providerId: "local",
      displayName: "Owner",
      role: "owner",
      toolMode: "full",
    })
    .unwrap();
  const turn = (threadId: string, index: number, text: string, at: number) => {
    now = at;
    const receipt = store
      .acceptInput("owner", {
        threadId,
        commandId: `turn_${threadId}_${index}`,
        historyGeneration: 0,
        text,
        mode: "prompt",
        attachmentIds: [],
        skillIds: [],
      })
      .unwrap();
    const input = store.getInput(receipt.inputId).unwrap();
    store.settleInput(input.id, "admitted").unwrap();
    store
      .appendMessage(threadId, 0, input.turnId!, {
        id: `answer_${index}`,
        role: "assistant",
        metadata: { createdAt: at + 2_000, phase: "final" },
        parts: [{ type: "text", text: `Answer ${index}` }],
      })
      .unwrap();
    store
      .projectTurn(threadId, 0, `complete_${index}`, input.turnId!, (slot) =>
        Result.ok({
          slot: { ...slot, state: "complete", startedAt: at, settledAt: at + 3_000 },
          changes: [],
        }),
      )
      .unwrap();
    store.markInputCompleted(input.id).unwrap();
    return input.turnId!;
  };
  return { store, turn, setNow: (at: number) => (now = at) };
}
