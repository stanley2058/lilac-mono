import { describe, expect, it } from "bun:test";
import { INTERRUPTED_TOOL_CALL_ERROR } from "@stanley2058/lilac-agent";
import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import { repairStoredToolExchanges } from "../src/stored-tool-exchanges";

const user = (content: string): StoredMessageV1 => ({ role: "user", content });
const call = (toolCallId: string, text?: string): StoredMessageV1 => ({
  role: "assistant",
  content: [
    ...(text === undefined ? [] : [{ type: "text" as const, text }]),
    { type: "tool-call", toolCallId, toolName: "read", input: {} },
  ],
});
const result = (toolCallId: string, value = "done"): StoredMessageV1 => ({
  role: "tool",
  content: [{ type: "tool-result", toolCallId, toolName: "read", output: { type: "text", value } }],
});

describe("repair of stored tool exchanges", () => {
  it("leaves a sound history alone", () => {
    expect(
      repairStoredToolExchanges([user("one"), call("a"), result("a"), user("two")]),
    ).toBeNull();
  });

  it("keeps the first of a repeated exchange", () => {
    const repair = repairStoredToolExchanges([
      user("one"),
      call("a"),
      result("a", "first"),
      call("a", "said again"),
      result("a", "second"),
      user("two"),
    ]);
    expect(repair?.messages).toEqual([
      user("one"),
      call("a"),
      result("a", "first"),
      { role: "assistant", content: [{ type: "text", text: "said again" }] },
      user("two"),
    ]);
    expect(repair?.repeatedCallIds).toEqual(["a"]);
    expect(repair?.positionOf(5)).toBe(4);
    expect(repair?.positionOf(6)).toBe(5);
  });

  it("drops a result without its call", () => {
    const repair = repairStoredToolExchanges([result("a"), user("one")]);
    expect(repair?.messages).toEqual([user("one")]);
    expect(repair?.orphanResultIds).toEqual(["a"]);
    expect(repair?.positionOf(1)).toBe(0);
  });

  it("answers a call that a user message interrupts, before that message", () => {
    const repair = repairStoredToolExchanges([user("one"), call("a"), user("two"), result("a")]);
    expect(repair?.messages).toEqual([
      user("one"),
      call("a"),
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "a",
            toolName: "read",
            output: { type: "error-text", value: INTERRUPTED_TOOL_CALL_ERROR },
          },
        ],
      },
      user("two"),
    ]);
    expect(repair?.unansweredCallIds).toEqual(["a"]);
    expect(repair?.positionOf(2)).toBe(3);
  });

  it("drops a turn of which only thoughts would stay", () => {
    const again: StoredMessageV1 = {
      role: "assistant",
      content: [
        { type: "reasoning", text: "thinking" },
        { type: "tool-call", toolCallId: "a", toolName: "read", input: {} },
      ],
    };
    const repair = repairStoredToolExchanges([call("a"), result("a"), again, result("a")]);
    expect(repair?.messages).toEqual([call("a"), result("a")]);
  });
});
