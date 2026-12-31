import type { NativeState } from "./state";

/** Whether a Redis without `appendfsync always` has lost something that the runner had published for this run. */
export function hasLostOutput(state: NativeState, requestId: string): boolean {
  return state.lostOutputs.has(requestId);
}

/** Notes the turns whose end Redis has lost, so that nobody waits for it. */
export function noteEndless(state: NativeState): void {
  const { history } = state;
  for (const requestId of state.lostOutputs) {
    const owner = state.ownerOf(requestId);
    if (!owner?.outcome) continue;
    const turnId = state.inputOf(owner)?.turnId;
    if (turnId) history.endless.add(turnId);
  }
}
