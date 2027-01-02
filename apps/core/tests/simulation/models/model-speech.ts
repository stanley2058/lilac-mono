import type { ModelConduct } from "./model-conduct";
import { tokenCount } from "./model-summaries";
import type { StreamPart } from "./model-stream";
import type { Generation } from "../engine/simulation";

export type Call = {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: object;
};

/** What the model does with a prompt: it answers, or it calls a tool, or several at once. */
export type Act = { readonly answer: string } | Call | { readonly calls: readonly Call[] };

/** With this text a model tells Core that the message needs no answer. */
export const NO_REPLY = "NO_REPLY";
/** Core asks for the rest of an answer that ended at its limit. `LENGTH_RECOVERY_CONTINUE_TEXT` of packages/agent */
const CONTINUE = "Continue from the compacted context.";

export type Speech = {
  readonly parts: readonly StreamPart[];
  /** The text of the answer, unless the model wants a tool. */
  readonly answer: string | undefined;
  /** What it says before it calls a tool. */
  readonly aside: string | undefined;
  /** It has decided that nobody needs an answer. */
  readonly isSilent: boolean;
  /** Its output has reached the limit of the model. */
  readonly isTooLong: boolean;
};

function callsOf(act: Exclude<Act, { readonly answer: string }>): readonly Call[] {
  return "calls" in act ? act.calls : [act];
}

function text(id: string, whole: string): StreamPart[] {
  const middle = Math.ceil(whole.length / 2);
  return [
    { type: "text-start", id },
    { type: "text-delta", id, delta: whole.slice(0, middle) },
    { type: "text-delta", id, delta: whole.slice(middle) },
    { type: "text-end", id },
  ];
}

function thought(about: string): StreamPart[] {
  return [
    { type: "reasoning-start", id: "thought" },
    { type: "reasoning-delta", id: "thought", delta: `**Thinks**\n\nWhat does ${about} need?` },
    { type: "reasoning-end", id: "thought" },
  ];
}

export function isToldToContinue(texts: readonly string[]): boolean {
  return texts.at(-1)?.startsWith(CONTINUE) ?? false;
}

export function finish(
  reason: "stop" | "tool-calls" | "length",
  inputTokens: number,
  outputTokens = 1,
): StreamPart {
  return {
    type: "finish",
    finishReason: { unified: reason, raw: reason.replace("-", "_") },
    usage: {
      inputTokens: { total: inputTokens, noCache: inputTokens, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: outputTokens, text: outputTokens, reasoning: 0 },
    },
  };
}

/** The parts of a plain text, as a provider sends them. */
export function plainText(whole: string, inputTokens: number): readonly StreamPart[] {
  return [...text("answer", whole), finish("stop", inputTokens, tokenCount(whole.length))];
}

function sayAnswer(way: string, answer: string, name: string, tokens: number): Speech {
  const said = { answer, aside: undefined, isSilent: false, isTooLong: way === "too long" };
  switch (way) {
    case "thinks":
      return { ...said, parts: [...thought(name), ...plainText(answer, tokens)] };
    case "nothing":
      return { ...said, answer: "", parts: [finish("stop", tokens)] };
    case "only thinks":
      return { ...said, answer: "", parts: [...thought(name), finish("stop", tokens)] };
    case "silent":
      return { ...said, answer: NO_REPLY, isSilent: true, parts: plainText(NO_REPLY, tokens) };
    case "too long":
      return {
        ...said,
        parts: [...text("answer", answer), finish("length", tokens, tokenCount(answer.length))],
      };
    default:
      return { ...said, parts: plainText(answer, tokens) };
  }
}

/** How the model puts what it does, which a case with a talkative one varies. */
export function speak(input: {
  readonly conduct: ModelConduct;
  readonly generation: Generation;
  readonly name: string;
  readonly act: Act;
  readonly inputTokens: number;
  /** Core has asked for the rest. */
  readonly isLast: boolean;
}): Speech {
  const { conduct, generation, name, act, inputTokens, isLast } = input;
  if ("answer" in act) {
    if (isLast) return sayAnswer("plain", act.answer, name, inputTokens);
    const way = conduct.speechOf(generation, name, [
      "plain",
      "thinks",
      "nothing",
      "only thinks",
      "silent",
      "too long",
    ]);
    return sayAnswer(way, act.answer, name, inputTokens);
  }
  const way = conduct.speechOf(generation, name, ["plain", "thinks", "says so", "too long"]);
  const aside = way === "says so" ? `Now ${name} looks into it.` : undefined;
  const calls = callsOf(act).map(({ toolCallId, toolName, input }) => ({
    type: "tool-call" as const,
    toolCallId,
    toolName,
    input: JSON.stringify(input),
  }));
  return {
    answer: undefined,
    aside,
    isSilent: false,
    isTooLong: way === "too long",
    parts: [
      ...(way === "thinks" ? thought(name) : []),
      ...(aside ? text("aside", aside) : []),
      ...calls,
      finish(way === "too long" ? "length" : "tool-calls", inputTokens),
    ],
  };
}
