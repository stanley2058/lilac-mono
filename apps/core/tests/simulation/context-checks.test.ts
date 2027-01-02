import { describe, expect, it } from "bun:test";
import type { PromptedCall } from "./models/tools/prompt";
import { hasAsidesOf, hasEndOf, historyStart } from "./scenarios/core/context-checks";

const skip: PromptedCall = {
  id: "channel-1/message-1/tool-2/6",
  toolName: "skip_reply",
  input: { reason: "There is nothing to say" },
  output: "Reply skipped.",
  isError: false,
  isInterrupted: false,
  after: 1,
};
const endOf = (name: string, prompted: PromptedCall[], answered: string[] = []) =>
  hasEndOf(name, { answered: new Set(answered), prompted });

describe("hasEndOf", () => {
  it("takes an answer that names the message, or the call that ended its turn without one", () => {
    expect(endOf("channel-1/message-1", [], ["channel-1/message-1"])).toBe(true);
    expect(endOf("channel-1/message-1", [skip])).toBe(true);
  });

  it("asks for more than other work, a call that did not end the turn, or the turn of another message", () => {
    expect(endOf("channel-1/message-1", [])).toBe(false);
    expect(endOf("channel-1/message-1", [{ ...skip, toolName: "bash" }])).toBe(false);
    expect(endOf("channel-1/message-1", [{ ...skip, isInterrupted: true }])).toBe(false);
    expect(endOf("channel-1/message-1", [{ ...skip, isError: true }])).toBe(false);
    expect(endOf("channel-1/message-10", [skip])).toBe(false);
  });
});

describe("hasAsidesOf", () => {
  const work = { answer: undefined, aside: "Now model-1 looks into it." };
  const silence = { answer: "", aside: undefined };

  it("takes what a run said before it ended without an answer", () => {
    expect(hasAsidesOf([work, silence], ["Now model-1 looks into it."])).toBe(true);
  });

  it("asks for all of it, and for the answer of a run that gave one", () => {
    expect(hasAsidesOf([work, silence], ["another answer"])).toBe(false);
    expect(hasAsidesOf([silence], [])).toBe(false);
    const answered = { answer: "read channel-1/message-1", aside: undefined };
    expect(hasAsidesOf([work, answered], [work.aside])).toBe(false);
  });
});

describe("historyStart", () => {
  const known = ["joined", "outside", "begin", "missing", "end"].map((name) => ({ name }));
  const inputs = ["joined", "begin", "end"];
  const began = { queue: "prompt", inputs: ["begin"], outcome: { kind: "completed" } };

  it.each([
    { kind: "abandoned", code: "target-ended" },
    { kind: "completed", code: "absorbed-into-active-control" },
  ])("starts at the first real prompt after a $code delivery", (outcome) => {
    const joined = [
      { queue: "prompt", inputs: ["joined"], outcome },
      { queue: "steer", inputs: ["joined"], outcome: { kind: "completed" } },
    ];
    expect(historyStart(known, inputs, joined)).toBe(-1);
    expect(historyStart(known, inputs, [...joined, began])).toBe(2);
    expect(historyStart(known, inputs, [...joined, { ...began, inputs: ["joined"] }])).toBe(0);
  });
});
