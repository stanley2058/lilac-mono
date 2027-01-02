import type { PromptedCall } from "./prompt";

/** What a tool says to the model, for a model that reads its fields. */
export type Said =
  | { readonly kind: "value"; readonly value: unknown }
  | { readonly kind: "error"; readonly text: string }
  /** The command ended before it said anything that can be read. */
  | { readonly kind: "nothing" };

const NOTHING: Said = { kind: "nothing" };

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The program `tools` prints a value on one line, and an error on the other stream. */
function saidOfCommand(output: string): Said {
  const { value } = (parsed(output) ?? {}) as {
    value?: { stdout?: string; stderr?: string; executionError?: unknown; job?: unknown };
  };
  if (!value || value.executionError || value.job) return NOTHING;
  if (value.stderr) return { kind: "error", text: value.stderr };
  const answer = parsed(value.stdout ?? "");
  return answer === undefined ? NOTHING : { kind: "value", value: answer };
}

export function saidBy({ toolName, output, isError, isInterrupted }: PromptedCall): Said {
  if (output === undefined || isInterrupted) return NOTHING;
  if (toolName === "bash") return saidOfCommand(output);
  if (isError) return { kind: "error", text: output };
  const answer = parsed(output) as { readonly value?: unknown } | undefined;
  return answer === undefined
    ? { kind: "value", value: output }
    : { kind: "value", value: answer.value };
}

/** The value of a call that has one, as the fields that its reader expects. */
export function valueOf<Value>(call: PromptedCall | undefined): Partial<Value> | undefined {
  const said = call && saidBy(call);
  return said?.kind === "value" ? (said.value as Partial<Value>) : undefined;
}
