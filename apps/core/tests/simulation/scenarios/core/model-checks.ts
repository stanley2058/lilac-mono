import type { ModelCall } from "../../models/language-model";
import { REQUEST } from "../../models/model-prompt";
import { isSummary } from "../../models/model-summaries";
import { isGluedToARun } from "./schedule-defects";
import type { Check, CoreState } from "./state";

const VERSIONED = new RegExp(String.raw`${REQUEST.source}(?: \(version \d+\))?`, "gu");

/** Whether the prompt has the message as it was when it joined a run, and as its user has changed it since. */
function isInVersions({ texts }: ModelCall, name: string): boolean {
  const copies = texts
    .flatMap((text) => text.match(VERSIONED) ?? [])
    .filter((copy) => copy === name || copy.startsWith(`${name} `) || copy.startsWith(`${name},`));
  return copies.length > 1 && new Set(copies).size === copies.length;
}

/**
 * A result that the prompt has more than once. The turn of a compacted run comes with the summary of that run, because
 * the row does not tell whether the summary has the first steps of the turn. Such a second summary may repeat others.
 */
export function repeatedResult({
  results,
  texts,
}: Pick<ModelCall, "results" | "texts">): string | undefined {
  const [, ...laterSummaries] = texts.filter(isSummary);
  return results.find((result) => {
    const copies = results.filter((other) => other === result).length;
    const excused = laterSummaries.filter(
      (text) => text.split(`${result} is done`).length === 2,
    ).length;
    return copies - excused > 1;
  });
}

/** What may be in a prompt, and when a model may be asked. */
export function modelChecks(state: CoreState): Check {
  const { simulation, model } = state;
  let checked = 0;

  const requireOneSession = (call: ModelCall): void => {
    if (new Set(call.inputs.map((name) => name.split("/")[0])).size <= 1) return;
    simulation.violation({
      invariant: "sessions-are-separate",
      operation: "model call",
      detail: `One prompt has ${call.inputs.join(" and ")}`,
    });
  };

  const requireNoRepetition = (call: ModelCall): void => {
    const repeatedInput = call.inputs.find((item, index) => call.inputs.indexOf(item) !== index);
    for (const [what, seen, repeated] of [
      ["input", call.inputs, repeatedInput],
      ["tool result", call.results, repeatedResult(call)],
    ] as const) {
      if (repeated === undefined) continue;
      if (isInVersions(call, repeated) || isGluedToARun(call, repeated)) continue;
      simulation.violation({
        invariant: "prompt-has-no-repetition",
        operation: what,
        detail: `One prompt has ${repeated} twice: ${seen.join(", ")}`,
      });
    }
  };

  const requireOneRun = (call: ModelCall): void => {
    const channel = call.inputs[0]?.split("/")[0];
    if (!channel || !call.open) return;
    const other = model.calls.find(
      (candidate) =>
        candidate !== call &&
        candidate.open &&
        candidate.generation === call.generation &&
        candidate.inputs[0]?.startsWith(`${channel}/`),
    );
    if (!other) return;
    simulation.violation({
      invariant: "one-run-for-each-session",
      operation: "model call",
      detail: `${channel} has two open model calls, for ${other.inputs.join(" ")} and ${call.inputs.join(" ")}`,
    });
  };

  return {
    check() {
      for (const call of model.calls.slice(checked)) {
        checked += 1;
        requireOneSession(call);
        requireNoRepetition(call);
        requireOneRun(call);
      }
    },
  };
}
