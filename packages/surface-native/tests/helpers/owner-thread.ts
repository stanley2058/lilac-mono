import { Database } from "bun:sqlite";
import { expect } from "bun:test";

import type { NativeInput, ReadyTurnSlot } from "@stanley2058/lilac-client-protocol";
import { NativeStore } from "@stanley2058/lilac-native-store/store";

export function ownerThread() {
  const db = new Database(":memory:");
  const store = new NativeStore(db);
  store.initialize().unwrap();
  store
    .upsertUser({
      id: "owner",
      providerId: "owner",
      displayName: "Owner",
      role: "owner",
      toolMode: "full",
    })
    .unwrap();
  const thread = store.createThread("owner", { commandId: "create" }).unwrap();
  function submit(
    commandId: string,
    mode: NativeInput["mode"] = "prompt",
    attachmentIds: string[] = [],
    text = commandId,
  ) {
    return store
      .acceptInput("owner", {
        threadId: thread.id,
        historyGeneration: 0,
        commandId,
        text,
        mode,
        attachmentIds,
        skillIds: [],
      })
      .unwrap();
  }
  function start(inputId: string) {
    const input = store.prepareInput(inputId).unwrap();
    expect(input).not.toBeNull();
    if (!input) throw new Error("Input is not ready");
    store.settleInput(inputId, "admitted").unwrap();
    store.setActiveRun(thread.id, 0, input.requestId).unwrap();
    return input;
  }
  function turns(): ReadyTurnSlot[] {
    const reply = store.sync("owner", thread.id).unwrap();
    if (reply.kind !== "window") throw new Error("Expected initial window");
    return reply.slots.filter((slot): slot is ReadyTurnSlot => slot.kind === "ready");
  }
  return { db, store, thread, submit, start, turns };
}
