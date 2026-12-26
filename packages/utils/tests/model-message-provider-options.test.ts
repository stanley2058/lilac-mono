import { describe, expect, it } from "bun:test";

import {
  decodeOpenAICompactionPart,
  isOpenAICompactionPart,
  openAIMessagePhase,
} from "../model-message-provider-options";

describe("openAIMessagePhase", () => {
  it("reads only supported OpenAI response phases", () => {
    expect(openAIMessagePhase({ openai: { itemId: "msg_1", phase: "commentary" } })).toBe(
      "commentary",
    );
    expect(openAIMessagePhase({ openai: { phase: "final_answer" } })).toBe("final_answer");
    expect(openAIMessagePhase({ openai: { phase: "unknown" } })).toBeUndefined();
    expect(openAIMessagePhase({ anthropic: { phase: "commentary" } })).toBeUndefined();
    expect(openAIMessagePhase(undefined)).toBeUndefined();
  });
});

it("preserves extra fields only for an OpenAI compaction part", () => {
  const part = {
    type: "custom",
    kind: "openai.compaction",
    providerOptions: { openai: { itemId: "item" } },
    extra: "preserved",
  } as const;
  expect(decodeOpenAICompactionPart(part)).toEqual(part);
  expect(isOpenAICompactionPart(part)).toBe(true);
  expect(isOpenAICompactionPart({ ...part, type: "text" })).toBe(false);
  expect(isOpenAICompactionPart({ ...part, kind: "another" })).toBe(false);
  expect(isOpenAICompactionPart(null)).toBe(false);
});
