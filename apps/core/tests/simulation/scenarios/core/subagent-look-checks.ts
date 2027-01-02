import { MODELS } from "../../models/core-settings";
import type { PromptedCall } from "../../models/tools/prompt";
import { saidBy } from "../../models/tools/answers";
import type { Look, Order, SubagentModel, SubagentPrompt } from "../../models/subagents";
import type { Check, CoreState } from "./state";
import type { SubagentRow, SubagentRows } from "./subagent-rows";

const [, OTHER_MODEL] = MODELS;

type Listed = { readonly items: ReadonlyArray<{ readonly ref: string; readonly state: string }> };
type Shown = { readonly ref: string; readonly state: string; readonly items: readonly unknown[] };

/** Follow the runs that each order named. Their turns can reach the conversation out of order. */
export function modelChangeFor(
  requestId: string,
  runs: readonly Pick<SubagentRow, "id" | "name" | "request">[],
  orders: ReadonlyMap<string, Pick<Order, "hasNewModel" | "runId">>,
): string | undefined {
  let run = runs.find((candidate) => candidate.request === requestId);
  while (run) {
    const order = orders.get(run.name);
    if (order?.hasNewModel) return run.name;
    if (!order?.runId) return undefined;
    run = runs.find((candidate) => candidate.id === order.runId);
  }
  return undefined;
}

/** An agent that looks at the work it has given away sees what it has already been told of. */
export function subagentLookChecks(
  { simulation, requests }: CoreState,
  agent: SubagentModel,
  rows: SubagentRows,
): Check {
  let checked = 0;
  const judged = new Set<string>();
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

  const requireModel = ({ call, orders }: SubagentPrompt): void => {
    if (call.inputs.length > 0 || orders.length === 0) return;
    const request = requests.get(call.deliveryId);
    if (!request) return;
    const change = modelChangeFor(request.requestId, rows.all(), agent.orders);
    if ((call.model === OTHER_MODEL) === (change !== undefined)) return;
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
