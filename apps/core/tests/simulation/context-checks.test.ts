import { describe, expect, it } from "bun:test";
import type { PromptedCall } from "./models/tools/prompt";
import { hasEndOf } from "./scenarios/core/context-checks";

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
