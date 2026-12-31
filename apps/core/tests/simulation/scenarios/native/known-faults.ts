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
