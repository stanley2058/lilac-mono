import { describe, expect, it } from "bun:test";
import { lilacEventTypes } from "@stanley2058/lilac-event-bus";

import {
  createRelayStreamState,
  reduceRelayStreamEvent,
  type RelayStreamEvent,
} from "../../../src/surface/bridge/relay-output-reducer";

function event(type: RelayStreamEvent["type"], data: unknown, ts = 1): RelayStreamEvent {
  return {
    type,
    data,
    ts,
    topic: "out.req.r",
    key: "r",
    id: `${ts}`,
    headers: {},
  } as RelayStreamEvent;
}

describe("reduceRelayStreamEvent", () => {
  it("returns the next state and part without changing the input state", () => {
    const initial = createRelayStreamState();
    const reasoning = reduceRelayStreamEvent(
      initial,
      event(lilacEventTypes.EvtAgentOutputDeltaReasoning, { delta: "thinking", seq: 1 }, 5),
    );
    expect(reasoning.part).toEqual({
      type: "reasoning.status",
      update: { startedAtMs: 5, detailText: "thinking" },
    });
    const text = reduceRelayStreamEvent(
      reasoning.state,
      event(lilacEventTypes.EvtAgentOutputDeltaText, { delta: "Hello there" }, 9),
    );
    expect(text.part).toEqual({ type: "text.delta", delta: "Hello there", phase: undefined });
    expect(text.state).toMatchObject({
      visibleTextAcc: "Hello there",
      totalTextChars: 11,
      bufferNoReplyPrefix: false,
    });
    const tool = reduceRelayStreamEvent(
      text.state,
      event(lilacEventTypes.EvtAgentOutputToolCall, {
        toolCallId: "call",
        display: "bash",
        status: "start",
      }),
    );
    expect([...tool.state.toolStatusById.keys()]).toEqual(["call"]);
    expect(text.state.toolStatusById.size).toBe(0);
    expect(initial).toEqual(createRelayStreamState());
  });

  const reduceAll = (events: readonly RelayStreamEvent[], initial = createRelayStreamState()) =>
    events.reduce((state, next) => reduceRelayStreamEvent(state, next).state, initial);
  const text = (delta: string, seq?: number) =>
    event(lilacEventTypes.EvtAgentOutputDeltaText, {
      delta,
      ...(seq === undefined ? {} : { seq }),
    });
  const reset = (retained: string) =>
    event(lilacEventTypes.EvtAgentOutputTextReset, { text: retained });

  it("shows a text event once when the stream has it twice", () => {
    const shown = reduceAll([text("first ", 1), text("first ", 1), text("second", 2)]);
    expect(shown.visibleTextAcc).toBe("first second");
    expect(reduceRelayStreamEvent(shown, text("second", 2))).toEqual({ state: shown, part: null });
  });

  it("keeps equal text events that have no number", () => {
    expect(reduceAll([text("ab"), text("ab")]).visibleTextAcc).toBe("abab");
  });

  it("follows a restarted run, which counts its text events from the start", () => {
    const events = [text("half an", 1), reset(""), text("half an answer", 1)];
    expect(reduceAll(events).visibleTextAcc).toBe("half an answer");
  });

  it("shows all text that follows a reset to before the current message", () => {
    const current = {
      ...reduceAll([text("one two", 1)]),
      streamTextPrefixChars: 7,
      visibleTextAcc: "",
    };
    const shown = reduceAll([reset("one"), text(" three", 2)], current);
    expect(shown.visibleTextAcc).toBe(" three");
    expect("one three".slice(shown.streamTextPrefixChars)).toBe(shown.visibleTextAcc);
  });
});
