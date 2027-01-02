import type { ToolAgent } from "../../models/tools/agent";
import { saidBy, type Said } from "../../models/tools/answers";
import type { PromptedCall } from "../../models/tools/prompt";
import type { AskedCall } from "../../models/tools/steps";

/** A result that the model has just read for the first time. */
export type ToolAnswer = {
  readonly asked: AskedCall;
  readonly call: PromptedCall;
  readonly said: Said;
};

/** A call of the tool server: what the command gives to `tools`. */
export type ServerUse = { readonly callable: string; readonly input: Record<string, unknown> };

const USE = /^tools (\S+) --input='([^']*)'$/u;

export function serverUseOf({ toolName, input }: AskedCall): ServerUse | undefined {
  if (toolName !== "bash") return undefined;
  const [, callable, text] = USE.exec(String(Reflect.get(input, "command"))) ?? [];
  return callable ? { callable, input: JSON.parse(text!) } : undefined;
}

/**
 * A tool that an agent has looked for is gone in a request that does not continue the one before, although its
 * prompt has the result of the search. The agent then reads which tools it has, and can look again.
 */
export function isNotLoaded({ call }: ToolAnswer): boolean {
  return call.output!.startsWith("AI_NoSuchToolError");
}

/** Gives each result to the visitor once, after the event in which the model reads it. */
export function newAnswers({ prompts, steps }: ToolAgent): () => readonly ToolAnswer[] {
  const seen = new Set<string>();
  let checked = 0;
  return () => {
    const answers = prompts.slice(checked).flatMap(({ calls }) =>
      calls.flatMap((call) => {
        const asked = steps.asked.get(call.id);
        if (!asked || call.output === undefined || call.isInterrupted || seen.has(call.id))
          return [];
        seen.add(call.id);
        return [{ asked, call, said: saidBy(call) }];
      }),
    );
    checked = prompts.length;
    return answers;
  };
}
