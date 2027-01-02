import { describe, expect, it } from "bun:test";
import { toolResults, type Prompt } from "./models/model-prompt";
import { modelChecks } from "./scenarios/core/model-checks";
import type { CoreState } from "./scenarios/core/state";

const summary = (...results: readonly string[]): string =>
  [
    "<context-compaction>",
    ...results.map((result) => `- tool: ${result} is done`),
    "</context-compaction>",
  ].join("\n");

function check(texts: readonly string[], full: readonly string[] = []): void {
  const prompt: Prompt = texts.map((text) => ({ role: "user", content: [{ type: "text", text }] }));
  for (const id of full)
    prompt.push({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolName: "effect",
          toolCallId: id,
          output: { type: "text", value: `${id} is done` },
        },
      ],
    });
  const call = { inputs: [], texts, results: toolResults(prompt) };
  modelChecks({
    model: { calls: [call] },
    simulation: {
      violation({ invariant, operation }: { invariant: string; operation: string }) {
        throw new Error(`${invariant} ${operation}`);
      },
    },
  } as unknown as CoreState).check();
}

describe("a tool result that a prompt has twice", () => {
  const first = "channel-1/message-1/tool-1/1";
  const second = "channel-1/message-2/tool-1/2";
  const repetition = "prompt-has-no-repetition tool result";

  it("counts results shared by two summaries", () => {
    expect(() => check([summary(first), summary(first, second)])).toThrow(repetition);
  });

  it("counts a result in a second summary and in the full turn", () => {
    expect(() => check([summary(), summary(first, second)], [first])).toThrow(repetition);
  });

  it("counts a result in the only summary and in the full turn", () => {
    expect(() => check([summary(first)], [first])).toThrow(repetition);
  });

  it("counts both occurrences in one summary", () => {
    expect(() => check([summary(), summary(first, first)])).toThrow(repetition);
  });

  it("allows different results from overlapping runs", () => {
    expect(() => check([summary(first), summary(second)])).not.toThrow();
  });
});
