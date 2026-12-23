import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { NativeThreadStore } from "@stanley2058/lilac-client";
import type { LiveUpdate, ReadyTurnSlot } from "@stanley2058/lilac-client-protocol";
import { subscribeSlotPaints } from "../src/components/timeline-slots";

const slot: ReadyTurnSlot = {
  kind: "ready",
  slotId: "slot",
  turnId: "turn",
  position: 0,
  messages: [{ id: "answer", role: "assistant", parts: [{ type: "text", text: "" }] }],
};

function openStore(state: ReadyTurnSlot["state"] = "pending") {
  const store = new NativeThreadStore();
  let revision = 1;
  const checkpoint = () => ({
    protocolVersion: 1 as const,
    historyGeneration: 0,
    projectionRevision: revision,
    cursor: `cursor_${revision}`,
  });
  store.replay({ kind: "window", checkpoint: checkpoint(), slots: [{ ...slot, state }] });
  const change = (value: LiveUpdate["changes"][number]) => {
    revision++;
    expect(store.update({ checkpoint: checkpoint(), changes: [value] })).toBe("applied");
  };
  return {
    store,
    stream: (text: string) =>
      change({
        kind: "append-text",
        turnId: "turn",
        position: 0,
        messageId: "answer",
        partIndex: 0,
        text,
      }),
    settle: () => change({ kind: "turn-state", turnId: "turn", position: 0, state: "complete" }),
  };
}

describe("rendering of streamed changes", () => {
  let frames: FrameRequestCallback[];
  const original = {
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };
  const paint = () => {
    for (const frame of frames.splice(0)) frame(0);
  };
  beforeEach(() => {
    jest.useFakeTimers();
    frames = [];
    globalThis.requestAnimationFrame = (frame) => frames.push(frame);
    globalThis.cancelAnimationFrame = () => {
      frames = [];
    };
  });
  afterEach(() => {
    jest.runAllTimers();
    jest.useRealTimers();
    Object.assign(globalThis, original);
  });

  it.each(["pending", "running"] as const)("joins changes until the next paint: %s", (state) => {
    const { store, stream } = openStore(state);
    const listener = jest.fn();
    const other = jest.fn();
    subscribeSlotPaints(store, "slot", listener);
    subscribeSlotPaints(store, "slot", other);
    for (let index = 0; index < 40; index++) stream("word ");
    expect(listener).toHaveBeenCalledTimes(0);
    expect(frames).toHaveLength(1);
    paint();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(other).toHaveBeenCalledTimes(1);
    stream("word ");
    paint();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("renders in a hidden tab, which gets no frames", () => {
    const { store, stream } = openStore();
    const listener = jest.fn();
    subscribeSlotPaints(store, "slot", listener);
    stream("one ");
    stream("two ");
    jest.advanceTimersByTime(1_000);
    expect(listener).toHaveBeenCalledTimes(1);
    paint();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("renders the end of a turn at once", () => {
    const { store, stream, settle } = openStore();
    const listener = jest.fn();
    subscribeSlotPaints(store, "slot", listener);
    stream("one ");
    settle();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("does not call a listener that has left", () => {
    const { store, stream } = openStore();
    const listener = jest.fn();
    const leave = subscribeSlotPaints(store, "slot", listener);
    stream("one ");
    leave();
    paint();
    expect(listener).toHaveBeenCalledTimes(0);
  });
});
