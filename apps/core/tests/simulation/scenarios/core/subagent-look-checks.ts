import { MODELS } from "../../models/core-settings";
import type { PromptedCall } from "../../models/tools/prompt";
import { saidBy } from "../../models/tools/answers";
import type { Look, SubagentModel, SubagentPrompt } from "../../models/subagents";
import type { Check, CoreState } from "./state";

const [, OTHER_MODEL] = MODELS;

/**
 * FINDING: an order without a model takes the one of the run before it from the policy of that run, which is not
 * there as long as that run waits. The order then goes to the main model (`followUpSubagent` in
 * src/tools/orchestrate.ts). Cases note each one. Set this to false to have them fail.
 */
const ALLOWS_FORGOTTEN_MODELS = true;

type Listed = { readonly items: ReadonlyArray<{ readonly ref: string; readonly state: string }> };
type Shown = { readonly ref: string; readonly state: string; readonly items: readonly unknown[] };

/** An agent that looks at the work it has given away sees what it has already been told of. */
export function subagentLookChecks({ simulation }: CoreState, agent: SubagentModel): Check {
  let checked = 0;
  const judged = new Set<string>();
  /** The orders with another model that a later one has lost. */
  const forgotten = new Set<string>();

  const require = (look: Look, call: PromptedCall, isTrue: boolean, detail: string): void => {
    if (isTrue) return;
    simulation.violation({
      invariant: "agent-sees-its-subagents",
      operation: String(Reflect.get(look.input, "action")),
      detail: `${look.toolCallId}: ${detail}, and the result is ${call.output!.slice(0, 1_000)}`,
    });
  };

  /** What the agent knew when it asked: the prompt that made it ask. */
  const judge = (look: Look, call: PromptedCall, before: SubagentPrompt): void => {
    const said = saidBy(call);
    if (said.kind === "nothing") return;
    // Core could not read its databases, and says so.
    if (said.kind !== "value" && before.call.generation.failedStatements.length > 0) return;
    require(look, call, said.kind === "value", `${look.runId} is a run of this agent`);
    const report = before.reports.find(({ runId }) => runId === look.runId);
    const { value } = said as { readonly value: unknown };
    if (Reflect.get(look.input, "action") === "list") {
      const { items } = value as Listed;
      require(look, call, items.some(({ ref }) => ref === look.runId), `${look.runId} is missing`);
      return;
    }
    const shown = value as Shown;
    require(look, call, shown.ref === look.runId, `It asked for ${look.runId}`);
    if (report?.status !== "resolved") return;
    // Each step of the run that has said something is an item of its own.
    const items = JSON.stringify(shown.items);
    const isWhole =
      shown.state === "succeeded" &&
      report.finalText
        .split("\n\n")
        .every((text) => items.includes(JSON.stringify(text).slice(1, -1)));
    require(look, call, isWhole, `The run has said "${report.finalText}"`);
  };

  /** Whether an order came after the change, but before the run that the change is for. */
  const isForgotten = (change: string, orders: readonly string[]): boolean => {
    const began = agent.prompts.findIndex(
      (prompt) => prompt.call.inputs.length === 0 && prompt.orders.includes(change),
    );
    const later = orders.slice(orders.indexOf(change) + 1);
    return later.some((name) => agent.orders.get(name)!.prompts <= began);
  };

  /** A subagent keeps the model that an order has given it. Nothing gives it back the first one. */
  const requireModel = ({ call, orders }: SubagentPrompt): void => {
    if (call.inputs.length > 0 || orders.length === 0) return;
    const change = orders.findLast((name) => agent.orders.get(name)?.hasNewModel);
    if ((call.model === OTHER_MODEL) === (change !== undefined)) return;
    if (ALLOWS_FORGOTTEN_MODELS && change && isForgotten(change, orders)) {
      if (!forgotten.has(change)) simulation.note(`ALLOWED subagent-has-its-model: ${change}`);
      forgotten.add(change);
      return;
    }
    simulation.violation({
      invariant: "subagent-has-its-model",
      operation: change ? "other" : "main",
      detail: `${call.model} works on ${orders.join(" ")}, and ${change ?? "none"} asked for ${OTHER_MODEL}`,
    });
  };

  return {
    check() {
      agent.prompts.slice(checked).forEach(requireModel);
      for (const prompt of agent.prompts.slice(checked))
        for (const call of prompt.calls) {
          if (call.toolName !== "context" || call.output === undefined || judged.has(call.id))
            continue;
          const look = agent.looks.find(({ toolCallId }) => toolCallId === call.id);
          if (!look || call.isInterrupted) continue;
          judged.add(call.id);
          judge(look, call, agent.prompts[look.prompts - 1]!);
        }
      checked = agent.prompts.length;
    },
  };
}
