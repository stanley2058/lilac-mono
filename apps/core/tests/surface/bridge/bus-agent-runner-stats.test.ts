import { describe, expect, it } from "bun:test";
import { jsonSchema, type ModelMessage } from "ai";

import {
  buildInputCompositionLine,
  buildNoAssistantTextError,
  estimateContextSnapshotTokens,
} from "../../../src/surface/bridge/bus-agent-runner/stats";

describe("buildNoAssistantTextError", () => {
  it("reports an uncontinuable tool-call turn instead of model unavailability", () => {
    const message = buildNoAssistantTextError({
      provider: "codex",
      modelId: "gpt-5.6-sol",
      finishReason: "tool-calls",
    });

    expect(message).toContain("neither an executable tool call nor a completed tool result");
    expect(message).not.toContain("model_not_found");
  });
});

describe("estimateContextSnapshotTokens", () => {
  it("separates prompt additions, transcript roles, and active tool schemas", () => {
    const skillsSection = "skill instructions";
    const additionalSessionPrompts = ["session memo"];
    const estimate = estimateContextSnapshotTokens({
      system: `base prompt\n\n${skillsSection}\n\nAdditional Session Memo:\n${additionalSessionPrompts[0]}`,
      skillsSection,
      additionalSessionPrompts,
      messages: [
        { role: "user", content: "question" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "working" },
            {
              type: "tool-result",
              toolCallId: "call",
              toolName: "read",
              output: { type: "text", value: "done" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call",
              toolName: "read",
              output: { type: "text", value: "done" },
            },
          ],
        },
      ],
      tools: {
        read: {
          description: "Read a file",
          inputSchema: jsonSchema({
            type: "object",
            properties: { path: { type: "string" } },
          }),
        },
      },
    });

    expect(estimate.systemPrompt).toBeGreaterThan(0);
    expect(estimate.skills).toBeGreaterThan(0);
    expect(estimate.additionalPrompts).toBeGreaterThan(0);
    expect(estimate.activeToolSchemas).toBeGreaterThan(0);
    expect(estimate.userMessages).toBeGreaterThan(0);
    expect(estimate.assistantMessages).toBeGreaterThan(0);
    expect(estimate.toolResults).toBeGreaterThan(0);
    expect(estimate.total).toBe(
      estimate.systemPrompt +
        estimate.skills +
        estimate.additionalPrompts +
        estimate.activeToolSchemas +
        estimate.userMessages +
        estimate.assistantMessages +
        estimate.toolResults,
    );
  });
});

describe("buildInputCompositionLine", () => {
  const toolStep = (id: string, input: unknown): ModelMessage[] => [
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: id, toolName: "bash", input }],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: id,
          toolName: "bash",
          output: { type: "text", value: "r".repeat(100) },
        },
      ],
    },
  ];

  it("counts a message for each model call that holds it, but reads it once", () => {
    let reads = 0;
    const input = {
      toJSON: () => {
        reads += 1;
        return "i".repeat(100);
      },
    };
    const line = buildInputCompositionLine({
      system: "s".repeat(1_000),
      initialMessages: [{ role: "user", content: "u".repeat(1_000) }],
      responseMessages: [
        ...toolStep("first", input),
        ...toolStep("second", input),
        ...toolStep("third", input),
        { role: "assistant", content: "not in any prompt".repeat(1_000) },
      ],
      tools: {},
    });

    // Four calls hold the system text and the request. Three, two, and one hold the steps.
    const call = JSON.stringify(toolStep("third", "i".repeat(100))[0]?.content).length - 2;
    const result = JSON.stringify(toolStep("third", "")[1]?.content).length;
    const total = 8_000 + 6 * (call + result) + 2;
    const percent = (chars: number) => Math.round((chars * 100) / total);
    expect(line).toContain(`S: ${percent(4_000)}%; A: ${percent(6 * call)}%`);
    expect(line).toContain(`TR: ${percent(6 * result)}%`);
    expect(reads).toBe(3);
  });

  it("counts media as a placeholder", () => {
    const line = buildInputCompositionLine({
      system: "s".repeat(1_000),
      initialMessages: [
        {
          role: "user",
          content: [
            { type: "text", text: "hi" },
            { type: "file", mediaType: "image/png", data: new Uint8Array(4_096) },
          ],
        },
      ],
      responseMessages: toolStep("first", {}),
      tools: {},
    });
    const user = Number(/U: (\d+)%/u.exec(line ?? "")?.[1]);
    expect(user).toBeGreaterThan(0);
    expect(user).toBeLessThan(15);
  });
});
