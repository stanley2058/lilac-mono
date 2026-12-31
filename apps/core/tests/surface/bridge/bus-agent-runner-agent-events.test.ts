import { describe, expect, it } from "bun:test";
import { type ModelMessage } from "ai";
import {
  consumeAssistantTextDelta,
  consumeReasoningChunkEvent,
  createReasoningChunkState,
  createAssistantTextPartBoundaryState,
  interruptedReplyText,
  markAssistantTextPartEnded,
  markAssistantTextPartStarted,
  removeSilentAssistantTurnMessages,
  resetReasoningChunks,
} from "../../../src/surface/bridge/bus-agent-runner/agent-event-projector";
import { clampReasoningDetail } from "../../../src/surface/bridge/relay-output-reducer";
import { withBlankLineBetweenTextParts } from "@stanley2058/lilac-transcript/assistant-text-history";
import { useTestBlobStore } from "./bus-agent-runner-test-support";

useTestBlobStore();

describe("reasoning chunk streaming", () => {
  it("publishes accumulated snapshots before thinking_end without duplicating on end", () => {
    const state = createReasoningChunkState();

    expect(
      consumeReasoningChunkEvent(state, {
        type: "delta",
        chunkId: "reasoning-1",
        delta: "",
      }),
    ).toEqual({ publishStart: true, snapshot: null });
    expect(
      consumeReasoningChunkEvent(state, {
        type: "delta",
        chunkId: "reasoning-1",
        delta: "**Inspecting**",
      }),
    ).toEqual({
      publishStart: false,
      snapshot: { delta: "**Inspecting**", seq: 1 },
    });
    expect(
      consumeReasoningChunkEvent(state, {
        type: "delta",
        chunkId: "reasoning-1",
        delta: "\n\nChecking the stream.",
      }),
    ).toEqual({
      publishStart: false,
      snapshot: { delta: "**Inspecting**\n\nChecking the stream.", seq: 2 },
    });
    expect(
      consumeReasoningChunkEvent(state, {
        type: "end",
        chunkId: "reasoning-1",
      }),
    ).toEqual({
      publishStart: false,
      snapshot: null,
    });
    expect(state.chunks.has("reasoning-1")).toBe(false);
  });
});

describe("reasoning snapshot cap", () => {
  it("publishes nothing more once a chunk is past the relay limit, and keeps the full chunk", () => {
    const state = createReasoningChunkState();
    consumeReasoningChunkEvent(state, { type: "start", chunkId: "r" });
    const snapshots = Array.from(
      { length: 50 },
      () =>
        consumeReasoningChunkEvent(state, {
          type: "delta",
          chunkId: "r",
          delta: "x".repeat(200),
        }).snapshot,
    ).filter((snapshot) => snapshot !== null);
    expect(state.chunks.get("r")).toHaveLength(10_000);
    expect(snapshots).toHaveLength(21);
    expect(snapshots.at(-1)).toEqual({ delta: `${"x".repeat(3_999)}…`, seq: 21 });
  });

  it("publishes a long chunk again after another chunk or a retry replaced it", () => {
    const state = createReasoningChunkState();
    const long = "x".repeat(4_100);
    const publish = (chunkId: string, delta: string) =>
      consumeReasoningChunkEvent(state, { type: "delta", chunkId, delta }).snapshot?.delta;
    const shown = `${"x".repeat(3_999)}…`;
    expect(publish("a", long)).toBe(shown);
    expect(publish("a", "more")).toBeUndefined();
    expect(publish("b", "short")).toBe("short");
    expect(publish("a", "more")).toBe(shown);
    resetReasoningChunks(state);
    expect(publish("a", long)).toBe(shown);
  });

  it("keeps the relay truncation marker when the cut lands on whitespace", () => {
    const state = createReasoningChunkState();
    const input = `${"a".repeat(4_000)} more reasoning`;
    const snapshot = consumeReasoningChunkEvent(state, {
      type: "delta",
      chunkId: "r",
      delta: input,
    }).snapshot;
    expect(state.chunks.get("r")).toBe(input);
    expect(clampReasoningDetail(snapshot?.delta ?? "")).toBe(clampReasoningDetail(input));
    expect(clampReasoningDetail(snapshot?.delta ?? "").endsWith("…")).toBe(true);
  });
});

describe("withBlankLineBetweenTextParts", () => {
  it("keeps provider whitespace when delta already starts with whitespace", () => {
    const out = withBlankLineBetweenTextParts({
      accumulatedText: "Part one.",
      delta: "\nPart two.",
      partChanged: true,
    });

    expect(out).toBe("\nPart two.");
  });

  it("does not change deltas when part did not change", () => {
    const out = withBlankLineBetweenTextParts({
      accumulatedText: "Part one.",
      delta: "Part two.",
      partChanged: false,
    });

    expect(out).toBe("Part two.");
  });

  it("does not add separator when there is no prior visible text", () => {
    const out = withBlankLineBetweenTextParts({
      accumulatedText: "",
      delta: "Fresh reply.",
      partChanged: true,
    });

    expect(out).toBe("Fresh reply.");
  });

  it("adds what is missing to a blank line for every mix of whitespace at the end", () => {
    const pieces = ["\n", " ", "\t", "\r", "\u00a0", "\u2028", "\ufeff", "a"];
    let texts = [""];
    for (let length = 1; length <= 5; length += 1) {
      texts = texts.flatMap((text) => pieces.map((piece) => text + piece));
      const wrong = texts.filter((text) => {
        const separator = /\n\s*\n\s*$/u.test(text) ? "" : /\n\s*$/u.test(text) ? "\n" : "\n\n";
        const out = withBlankLineBetweenTextParts({
          accumulatedText: text,
          delta: "b",
          partChanged: true,
        });
        return out !== `${separator}b`;
      });
      expect(wrong).toEqual([]);
    }
  });

  it("joins a part to a text with a long run of empty lines", () => {
    const run = "\n".repeat(4_000);
    const join = (accumulatedText: string) =>
      withBlankLineBetweenTextParts({ accumulatedText, delta: "b", partChanged: true });

    expect(join("a\n")).toBe("\nb");
    expect(join(`a${run}`)).toBe("b");
    expect(join(`a${run}a`)).toBe("\n\nb");
  });
});

describe("silent assistant turn removal", () => {
  it("drops pure assistant output only inside the completed turn range", () => {
    const messages = [
      { role: "user", content: "request" },
      { role: "assistant", content: "NO_REPLY" },
      { role: "assistant", content: "later answer" },
    ] satisfies ModelMessage[];

    expect(
      removeSilentAssistantTurnMessages({
        messages,
        startIndex: 1,
        messageCount: 1,
      }),
    ).toEqual([messages[0]!, messages[2]!]);
  });

  it("removes sentinel text but preserves structural assistant parts", () => {
    const messages = [
      { role: "user", content: "request" },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "private" },
          { type: "text", text: "NO_REPLY" },
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "builtin",
            input: {},
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "builtin",
            output: { type: "text", value: "ok" },
          },
        ],
      },
    ] satisfies ModelMessage[];

    expect(
      removeSilentAssistantTurnMessages({
        messages,
        startIndex: 1,
        messageCount: 1,
      }),
    ).toEqual([
      messages[0]!,
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "private" },
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "builtin",
            input: {},
          },
        ],
      },
      messages[2]!,
    ]);
  });

  it("drops reasoning when no structural assistant parts remain", () => {
    const messages = [
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "private" },
          { type: "text", text: "NO_REPLY" },
        ],
      },
    ] satisfies ModelMessage[];

    expect(
      removeSilentAssistantTurnMessages({
        messages,
        startIndex: 0,
        messageCount: 1,
      }),
    ).toEqual([]);
  });

  it("uses final-answer phase text when commentary precedes the sentinel", () => {
    const messages = [
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "private" },
          {
            type: "text",
            text: "Commentary update.",
            providerOptions: { openai: { phase: "commentary" } },
          },
          {
            type: "text",
            text: "NO_REPLY",
            providerOptions: { openai: { phase: "final_answer" } },
          },
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "builtin",
            input: {},
          },
        ],
      },
    ] satisfies ModelMessage[];

    expect(
      removeSilentAssistantTurnMessages({
        messages,
        startIndex: 0,
        messageCount: 1,
      }),
    ).toEqual([
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "private" },
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "builtin",
            input: {},
          },
        ],
      },
    ]);
  });
});

describe("assistant text part boundary accumulation", () => {
  it("separates streamed output and final text when a resumed text block reuses the same part id", () => {
    const state = createAssistantTextPartBoundaryState(undefined);
    const streamed: string[] = [];
    let finalText = "";

    markAssistantTextPartStarted(state, "text-0");
    const firstDelta = consumeAssistantTextDelta({
      state,
      finalText,
      partId: "text-0",
      delta: "...update the notes.",
    });
    streamed.push(firstDelta);
    finalText += firstDelta;
    markAssistantTextPartEnded(state, "text-0");

    markAssistantTextPartStarted(state, "text-0");
    const secondDelta = consumeAssistantTextDelta({
      state,
      finalText,
      partId: "text-0",
      delta: "Works without the old patch...",
    });
    streamed.push(secondDelta);
    finalText += secondDelta;
    markAssistantTextPartEnded(state, "text-0");

    markAssistantTextPartStarted(state, "text-0");
    const thirdDelta = consumeAssistantTextDelta({
      state,
      finalText,
      partId: "text-0",
      delta: "Now let me update the discovery.search entry...",
    });
    streamed.push(thirdDelta);
    finalText += thirdDelta;

    expect(streamed).toEqual([
      "...update the notes.",
      "\n\nWorks without the old patch...",
      "\n\nNow let me update the discovery.search entry...",
    ]);
    expect(finalText).toBe(
      "...update the notes.\n\nWorks without the old patch...\n\nNow let me update the discovery.search entry...",
    );
  });

  it("separates resumed streamed output from recovered visible text before persistence", () => {
    const state = createAssistantTextPartBoundaryState("Done. Updated TOOLS.md...");
    const streamed: string[] = [];
    let finalText = "";

    markAssistantTextPartStarted(state, "text-0");
    const delta = consumeAssistantTextDelta({
      state,
      finalText,
      recoveryPartialText: "Done. Updated TOOLS.md...",
      partId: "text-0",
      delta: "Now let me also write a daily note...",
    });
    streamed.push(delta);
    finalText += delta;

    expect(streamed).toEqual(["\n\nNow let me also write a daily note..."]);
    expect(finalText).toBe("\n\nNow let me also write a daily note...");
  });

  it("keeps a new text-block boundary pending across whitespace-only deltas", () => {
    const state = createAssistantTextPartBoundaryState(undefined);
    const streamed: string[] = [];
    let finalText = "";

    markAssistantTextPartStarted(state, "text-0");
    const firstDelta = consumeAssistantTextDelta({
      state,
      finalText,
      partId: "text-0",
      delta: "...update the notes.",
    });
    streamed.push(firstDelta);
    finalText += firstDelta;
    markAssistantTextPartEnded(state, "text-0");

    markAssistantTextPartStarted(state, "text-0");
    const whitespaceDelta = consumeAssistantTextDelta({
      state,
      finalText,
      partId: "text-0",
      delta: "\n",
    });
    streamed.push(whitespaceDelta);
    finalText += whitespaceDelta;

    const textDelta = consumeAssistantTextDelta({
      state,
      finalText,
      partId: "text-0",
      delta: "Works without the old patch...",
    });
    streamed.push(textDelta);
    finalText += textDelta;

    expect(streamed).toEqual(["...update the notes.", "\n", "\nWorks without the old patch..."]);
    expect(finalText).toBe("...update the notes.\n\nWorks without the old patch...");
  });
});

describe("interruptedReplyText", () => {
  const called = (text: string): ModelMessage => ({
    role: "assistant",
    content: [
      { type: "text", text },
      { type: "tool-call", toolCallId: text, toolName: "check", input: {} },
    ],
  });

  it.each([
    { name: "all of a first turn", stored: [], published: "I am loo", expected: "I am loo" },
    {
      name: "only what follows the finished turns",
      stored: [called("Checking."), called("Checking.")],
      published: "Checking.\n\nChecking.\n\nChecking.",
      expected: "Checking.",
    },
    {
      name: "a text with its last space",
      stored: [called("Checking. ")],
      published: "Checking. I am ",
      expected: "I am ",
    },
    {
      name: "nothing when each turn is stored",
      stored: [called("Checking.\n")],
      published: "Checking.\n",
      expected: "",
    },
    {
      name: "only the end when a compaction has replaced the first turns",
      stored: [{ role: "user" as const, content: "Summary" }, called("Second.")],
      published: "First.\n\nSecond.\n\nThi",
      expected: "Thi",
    },
  ])("gives $name", ({ stored, published, expected }) => {
    expect(interruptedReplyText(published, stored)).toBe(expected);
  });
});
