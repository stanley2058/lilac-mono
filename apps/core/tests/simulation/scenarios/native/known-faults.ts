import { eventsIn } from "../../models/jobs";
import type { ModelCall } from "../../models/language-model";
import { KNOWN_FAULTS as CORE_FAULTS } from "../core/known-faults";
import type { NativeState } from "./state";

/**
 * Faults of the runner and of the native surface together that are not fixed. They end so many cases that they would
 * hide others, so a case excuses them. Remove one here with its fix.
 */
export const KNOWN_FAULTS: ReadonlySet<string> = new Set([]);

/** Whether a Redis without `appendfsync always` has lost something that the runner had published for this run. */
export function hasLostOutput(state: NativeState, requestId: string): boolean {
  return state.lostOutputs.has(requestId);
}

/** Whether a run went on in a later life after its whole answer had been published. */
export function hasSaidMoreInALaterLife(calls: readonly ModelCall[]): boolean {
  if (!CORE_FAULTS.has("earlier-text-ends-answer")) return false;
  const [before, last] = calls.slice(-2);
  if (!before?.complete || before.answer === undefined || !last) return false;
  if (before.generation === last.generation) return false;
  return last.texts.flatMap(eventsIn).length > before.texts.flatMap(eventsIn).length;
}

/** Notes what will never end, so that nobody waits for it. */
export function noteEndless(state: NativeState): void {
  const { history } = state;
  // A later start of Core can send the request again.
  history.blocked.clear();
  for (const requestId of state.lostOutputs) {
    const owner = state.ownerOf(requestId);
    if (!owner?.outcome || !hasLostOutput(state, requestId)) continue;
    const turnId = state.inputOf(owner)?.turnId;
    if (turnId) history.endless.add(turnId);
  }
}

/** The outcome of a message whose run has begun with a steer. */
export const JOINED = "coalesced-into-active-run";
