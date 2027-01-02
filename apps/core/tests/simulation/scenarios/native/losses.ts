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

/**
 * A known defect: the bus trims what all groups have acknowledged, also when the native surface, which reads the events
 * of workflows without a group, has not read it yet. What it shows of a run that existed by then stays until Core starts
 * again.
 */
export function hasMissedWorkflowEvents({ redis, live }: NativeState, runSince: number): boolean {
  const startedAt = Math.max(live?.generation.startedAt ?? 0, runSince);
  return redis.gaps.some(
    ({ key, at }) => key === redis.streamKey("evt.workflow") && at >= startedAt,
  );
}
