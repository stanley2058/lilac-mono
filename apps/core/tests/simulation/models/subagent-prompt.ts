import type { Prompt, PromptedCall } from "./tools/prompt";

/** As `buildGeneratedMessage` in packages/agent/generated-message.ts wraps what the runtime tells an agent. */
const COMPLETION = '"kind":"subagent_completion"';
const NAMES = /\b(?:child|note)-\d+\b/gu;

/** What a prompt says of a subagent run that has ended. */
export type Report = {
  readonly runId: string;
  /** Which order the subagent says that it did, or the run itself if it did not end well. */
  readonly name: string;
  readonly status: string;
  readonly finalText: string;
  readonly by: "tool" | "message";
  /** The model has not answered since it is there. */
  readonly isFresh: boolean;
};

type Payload = {
  readonly status: string;
  readonly mode: string;
  readonly workflowRunId: string;
  readonly finalText: string;
};

/** What the runtime and people have written, each part by itself. */
export function textsOf(prompt: Prompt): readonly string[] {
  return prompt.flatMap((message) => {
    if (message.role !== "user") return [];
    if (isReport(message)) return [];
    return message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
  });
}

type UserMessage = Extract<Prompt[number], { role: "user" }>;

function isReport({ content }: UserMessage): boolean {
  return content.some((part) => part.type === "text" && part.text.includes(COMPLETION));
}

function payloadIn(text: string): Payload | undefined {
  if (!text.startsWith("{")) return undefined;
  const value = JSON.parse(text) as Partial<Payload>;
  return value.workflowRunId !== undefined && value.finalText !== undefined
    ? (value as Payload)
    : undefined;
}

export function reportsIn(prompt: Prompt, calls: readonly PromptedCall[]): readonly Report[] {
  const answeredAt = prompt.findLastIndex(({ role }) => role === "assistant");
  const reportOf = (payload: Payload, by: Report["by"], isFresh: boolean): Report => ({
    runId: payload.workflowRunId,
    name: payload.finalText.split(" after ")[0]!.match(NAMES)?.at(-1) ?? `a ${payload.status} run`,
    status: payload.status,
    finalText: payload.finalText,
    by,
    isFresh,
  });
  const told = prompt.flatMap((message, index) => {
    if (message.role !== "user" || !isReport(message)) return [];
    return message.content.flatMap((part) => {
      const payload = part.type === "text" ? payloadIn(part.text) : undefined;
      return payload ? [reportOf(payload, "message", index > answeredAt)] : [];
    });
  });
  const last = prompt[answeredAt];
  const latest = new Set(
    last?.role === "assistant"
      ? last.content.flatMap((part) => (part.type === "tool-call" ? [part.toolCallId] : []))
      : [],
  );
  const returned = calls.flatMap(({ id, output, isError, isInterrupted }) => {
    if (output === undefined || isError || isInterrupted) return [];
    const payload = payloadOf(output);
    return payload ? [reportOf(payload, "tool", latest.has(id))] : [];
  });
  return [...returned, ...told];
}

/** The output of a tool is JSON in the shape that providers get: `{"type":"json","value":...}`. */
function payloadOf(output: string): Payload | undefined {
  if (!output.includes('"mode":"sync"')) return undefined;
  const value = JSON.parse(output) as { readonly value?: Payload } & Payload;
  return value.value ?? value;
}
