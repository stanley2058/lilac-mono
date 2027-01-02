import type { MockLanguageModelV4 } from "ai/test";
import { markOf } from "./media";

export type Prompt = Parameters<MockLanguageModelV4["doStream"]>[0]["prompt"];

/** `INTERRUPTED_TOOL_CALL_ERROR` in packages/agent/recovery-checkpoint.ts */
const INTERRUPTED = /^This tool call was interrupted before it returned a result/u;

/** A call of a tool as one prompt has it. */
export type PromptedCall = {
  readonly id: string;
  readonly toolName: string;
  readonly input: unknown;
  /** As the model reads it. Undefined where the prompt has no result. */
  readonly output: string | undefined;
  readonly isError: boolean;
  readonly isInterrupted: boolean;
  /** The user's message that it follows, by its place in the prompt. */
  readonly after: number;
};

type ToolResult = Extract<
  Extract<Prompt[number], { role: "tool" }>["content"][number],
  { type: "tool-result" }
>;

type Part = Extract<ToolResult["output"], { type: "content" }>["value"][number];

function textOfPart(part: Part): string {
  if (part.type === "text") return part.text;
  if (part.type !== "file" || part.data.type !== "data") return part.type;
  const { data } = part.data;
  return markOf(part.mediaType, typeof data === "string" ? Buffer.from(data, "base64") : data);
}

function textOf(output: ToolResult["output"]): string {
  if (output.type === "text" || output.type === "error-text") return output.value;
  if (output.type === "content") return output.value.map(textOfPart).join("\n");
  return JSON.stringify(output);
}

/** The agent answers a call of a tool that it does not have before it runs the others. */
const UNAVAILABLE = /^AI_NoSuchToolError/u;

/**
 * Each call has one result, and the results of the tools that ran are in the order of the calls. A Core that
 * starts puts the calls that it was cut off from behind the others.
 */
function isPaired(called: readonly string[], results: readonly ToolResult[]): boolean {
  const answered = results.map(({ toolCallId }) => toolCallId);
  if (called.toSorted().join() !== answered.toSorted().join()) return false;
  if (results.some(({ output }) => INTERRUPTED.test(textOf(output)))) return true;
  const ran = results
    .filter(({ output }) => !UNAVAILABLE.test(textOf(output)))
    .map(({ toolCallId }) => toolCallId);
  return called.filter((id) => ran.includes(id)).join() === ran.join();
}

/** All calls of a prompt in its order, or what is wrong with how their results follow them. */
export function callsIn(prompt: Prompt): {
  readonly calls: readonly PromptedCall[];
  readonly defect: string | undefined;
} {
  const calls: PromptedCall[] = [];
  let defect: string | undefined;
  prompt.forEach((message, index) => {
    if (message.role === "tool" && prompt[index - 1]?.role === "user")
      defect ??= "A result follows the message of a user";
    if (message.role !== "assistant") return;
    const called = message.content.filter((part) => part.type === "tool-call");
    if (called.length === 0) return;
    const results: ToolResult[] = [];
    for (let next = index + 1; prompt[next]?.role === "tool"; next += 1) {
      const answer = prompt[next] as Extract<Prompt[number], { role: "tool" }>;
      results.push(...answer.content.filter((part) => part.type === "tool-result"));
    }
    const asked = called.map(({ toolCallId }) => toolCallId);
    const found = results.map(({ toolCallId }) => toolCallId).join(", ");
    if (!isPaired(asked, results))
      defect ??= `The calls ${asked.join(", ")} have the results ${found || "none"}`;
    for (const { toolCallId, toolName, input } of called) {
      const result = results.find((candidate) => candidate.toolCallId === toolCallId);
      const output = result ? textOf(result.output) : undefined;
      calls.push({
        id: toolCallId,
        toolName,
        input,
        output,
        isError: result?.output.type.startsWith("error") ?? false,
        isInterrupted: output !== undefined && INTERRUPTED.test(output),
        after: prompt.slice(0, index).findLastIndex(({ role }) => role === "user"),
      });
    }
  });
  return { calls, defect };
}
