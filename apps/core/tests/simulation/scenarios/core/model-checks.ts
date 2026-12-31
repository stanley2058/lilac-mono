import type { ModelCall } from "../../models/language-model";
import { REQUEST } from "../../models/model-prompt";
import {
  comesWithAnEndedOne,
  followsASilentWake,
  hasJoinedWithFile,
  isStartedByJoining,
} from "./known-faults";
import { comesWithALateAnswer, isKeptByEarlierRun, isKeptWithFile } from "./model-faults";
import type { Check, CoreState } from "./state";

const VERSIONED = new RegExp(String.raw`${REQUEST.source}(?: \(version \d+\))?`, "gu");

/** Whether the prompt has the message as it was when it joined a run, and as its user has changed it since. */
function isInVersions({ texts }: ModelCall, name: string): boolean {
  const copies = texts
    .flatMap((text) => text.match(VERSIONED) ?? [])
    .filter((copy) => copy === name || copy.startsWith(`${name} `) || copy.startsWith(`${name},`));
  return copies.length > 1 && new Set(copies).size === copies.length;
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
    for (const [what, seen] of [
      ["input", call.inputs],
      ["tool result", call.results],
    ] as const) {
      const repeated = seen.find((item, index) => seen.indexOf(item) !== index);
      if (repeated === undefined || followsASilentWake(state, call.deliveryId)) continue;
      if (hasJoinedWithFile(state, repeated) || isKeptWithFile(state, repeated)) continue;
      if (isKeptByEarlierRun(state, repeated) || isInVersions(call, repeated)) continue;
      if (comesWithAnEndedOne(state, repeated, call)) continue;
      if (comesWithALateAnswer(state, repeated, call)) continue;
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
    // The run has failed, but the agent that the message started goes on.
    const earlier = state.requests.get(other.deliveryId);
    const later = state.requests.get(call.deliveryId);
    if (earlier && isStartedByJoining(state, earlier)) return;
    if (later && isStartedByJoining(state, later)) return;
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
