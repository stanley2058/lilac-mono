import { describe, expect, it } from "bun:test";
import type { ModelMessage } from "ai";

import {
  applyToolOutputCompactionView,
  maybeMarkOldToolOutputsCompacted,
  scrubLargeBinaryForModelView,
} from "../../../src/surface/bridge/bus-agent-runner/tool-output-policy";

function toolResult(toolCallId: string, toolName: string, value: string): ModelMessage {
  return {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId,
        toolName,
        output: { type: "text", value },
      },
    ],
  };
}

describe("tool output model-view policy", () => {
  it("estimates each tool result's size once across pruning passes", () => {
    let serializations = 0;
    const output = {
      type: "text" as const,
      value: "x".repeat(400),
      toJSON() {
        serializations += 1;
        return { type: this.type, value: this.value };
      },
    };
    const messages: ModelMessage[] = [
      { role: "user", content: "old" },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "a", toolName: "bash", output }],
      },
      { role: "user", content: "middle" },
      { role: "user", content: "new" },
    ];
    for (let pass = 0; pass < 3; pass += 1) {
      maybeMarkOldToolOutputsCompacted({
        messages,
        compactedToolCallIds: new Set(),
        protectTokens: 1_000,
        minimumTokens: 1,
      });
    }
    expect(serializations).toBe(1);
  });

  it("uses configured historical pruning thresholds and protects durable tool output", () => {
    const compacted = new Set<string>();
    const messages: ModelMessage[] = [
      { role: "user", content: "old" },
      toolResult("old", "bash", "x".repeat(100)),
      toolResult("skill", "skill", "x".repeat(100)),
      toolResult("subagent", "subagent_result", "x".repeat(100)),
      { role: "user", content: "middle" },
      toolResult("middle", "bash", "current"),
      { role: "user", content: "new" },
      toolResult("new", "bash", "current"),
    ];

    expect(
      maybeMarkOldToolOutputsCompacted({
        messages,
        compactedToolCallIds: compacted,
        protectTokens: 1,
        minimumTokens: 1,
      }),
    ).toBeGreaterThan(0);
    expect(compacted).toEqual(new Set(["old"]));
    const view = applyToolOutputCompactionView({ messages, compactedToolCallIds: compacted });
    expect(JSON.stringify(view)).toContain("[Old tool result content cleared]");
    expect(JSON.stringify(view)).toContain("current");
    expect(
      maybeMarkOldToolOutputsCompacted({
        messages,
        compactedToolCallIds: compacted,
        protectTokens: 1,
        minimumTokens: 1,
      }),
    ).toBe(0);

    const disabledView = applyToolOutputCompactionView({
      messages,
      compactedToolCallIds: new Set(),
    });
    expect(disabledView).toEqual(messages);
  });

  it("keeps one accurate video response when older media is omitted", () => {
    const page = (toolCallId: string): ModelMessage => ({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId,
          toolName: "read_video",
          output: {
            type: "content",
            value: [
              {
                type: "text",
                text: JSON.stringify({
                  duration: 2,
                  width: 320,
                  height: 240,
                  sourceFps: 30,
                  hasAudio: true,
                  start: 0,
                  end: 2,
                  frameCount: 2,
                  frameTimestamps: [0, 1],
                  audioRange: [0, 2],
                }),
              },
              ...["image/jpeg", "image/jpeg", "audio/wav"].map((mediaType) => ({
                type: "file" as const,
                mediaType,
                data: { type: "data" as const, data: "AQ==" },
              })),
            ],
          },
        },
      ],
    });
    const messages = [page("earlier"), page("latest")];
    const [earlier, latest] = scrubLargeBinaryForModelView(messages, {
      maxBytesTotal: 5,
      maxBytesPerPart: 1,
    });
    expect(latest).toEqual(messages[1]);
    expect(earlier?.content).toMatchObject([
      {
        output: {
          value: [
            { type: "text", text: expect.stringContaining('"frameTimestamps":[1]') },
            { type: "file", mediaType: "image/jpeg" },
            { type: "file", mediaType: "audio/wav" },
          ],
        },
      },
    ]);
    const [omitted] = scrubLargeBinaryForModelView(messages, {
      maxBytesTotal: 3,
      maxBytesPerPart: 1,
    });
    expect(JSON.stringify(omitted)).not.toContain("audioRange");
    expect(JSON.stringify(omitted)).toContain("omissions");
    expect(omitted?.content).toMatchObject([
      { output: { value: [{ type: "text", text: expect.stringContaining('"frameCount":0') }] } },
    ]);
    expect(messages[0]).toEqual(page("earlier"));
  });

  it("keeps in-limit images and gives resize guidance for oversized images", () => {
    const image = (id: string, bytes: number): ModelMessage => ({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: id,
          toolName: "read",
          output: {
            type: "content",
            value: [
              {
                type: "file",
                mediaType: "image/png",
                filename: `${id}.png`,
                data: { type: "data", data: Buffer.alloc(bytes).toString("base64") },
              },
            ],
          },
        },
      ],
    });
    const messages = [image("small", 4), image("large", 9)];
    const view = scrubLargeBinaryForModelView(messages, {
      maxBytesPerPart: 8,
      maxBytesTotal: 12,
    });
    expect(JSON.stringify(view[0])).toContain('"type":"file"');
    expect(JSON.stringify(view[1])).toContain("Resize the image before reading it again");
    expect(JSON.stringify(view[1])).toContain("large.png");

    const exact = scrubLargeBinaryForModelView([image("exact", 8)], {
      maxBytesPerPart: 8,
      maxBytesTotal: 8,
    });
    expect(JSON.stringify(exact)).toContain('"type":"file"');

    const cumulative = scrubLargeBinaryForModelView([image("one", 5), image("two", 5)], {
      maxBytesPerPart: 8,
      maxBytesTotal: 8,
    });
    expect(JSON.stringify(cumulative[0])).toContain("Resize the image before reading it again");
    expect(JSON.stringify(cumulative[1])).toContain('"type":"file"');
  });

  it("uses reduce-before-reading guidance for non-image files", () => {
    const message: ModelMessage = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "pdf",
          toolName: "read",
          output: {
            type: "content",
            value: [
              {
                type: "file",
                mediaType: "application/pdf",
                filename: "large.pdf",
                data: { type: "data", data: Buffer.alloc(9).toString("base64") },
              },
            ],
          },
        },
      ],
    };
    const view = scrubLargeBinaryForModelView([message], {
      maxBytesPerPart: 8,
      maxBytesTotal: 8,
    });
    expect(JSON.stringify(view)).toContain("must be reduced before reading it again");
    expect(JSON.stringify(view)).toContain("application/pdf");
  });

  it("bounds legacy and data URL media representations", () => {
    const encoded = Buffer.alloc(9).toString("base64");
    const message: ModelMessage = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "legacy-media",
          toolName: "plugin",
          output: {
            type: "content",
            value: [
              { type: "file-data", data: encoded, mediaType: "application/pdf" },
              { type: "image-data", data: encoded, mediaType: "image/png" },
              { type: "image-url", url: `DATA:image/png;base64,${encoded}` },
            ],
          },
        },
      ],
    };
    const view = scrubLargeBinaryForModelView([message], {
      maxBytesPerPart: 8,
      maxBytesTotal: 24,
    });
    expect(JSON.stringify(view)).not.toContain(encoded);
    expect(JSON.stringify(view)).toContain("Resize the image");
    expect(JSON.stringify(view)).toContain("must be reduced");
  });
});
