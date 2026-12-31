import { AGENT_IDLE_TIMEOUT_MS } from "../../models/model-conduct";
import { hasFailedWrites, isDeaf, keepsAnAnswer } from "./known-faults";
import { isHeldUpByTool } from "./model-faults";
import type { Check, RunState } from "./state";

/**
 * How long Core has to finish its work once nothing disturbs it. The longest wait of production between two tries is
 * the lease of a delivery, 60 s.
 */
const SETTLES_WITHIN_MS = 3 * 60_000;

/** Something that says nothing any more counts from the last disturbance again, and only then Core gives up on it. */
function settlesWithin({ model }: RunState): number {
  return SETTLES_WITHIN_MS + (model.streams.silences.length > 0 ? AGENT_IDLE_TIMEOUT_MS : 0);
}

/** Work that waits for the next start of Core counts as stuck, because nobody starts it again in production. */
export function settlingChecks(
  state: RunState,
  input: {
    /**
     * What is not finished, without what lies in the hands of users. Heartbeats do not belong here, because they come
     * so often that no stuck work would show.
     */
    readonly unfinished: () => readonly string[];
    /** When somebody last asked for something. */
    readonly askedAt: () => number;
    readonly restart: () => void;
    /** Whether a known fault of this scenario keeps the work until the next start. */
    readonly isKept?: () => boolean;
  },
): Check {
  const { simulation, model } = state;
  let since = 0;
  let life = state.live;
  let known: readonly string[] = [];

  return {
    check() {
      const current = input.unfinished();
      // Each piece of work that ends shows that the others still have their turn.
      if (current.length < known.length || known.some((item) => !current.includes(item)))
        since = simulation.now;
      // An outage of Discord can delay a start for longer than Core then needs for its work.
      if (life !== state.live) since = simulation.now;
      life = state.live;
      known = current;
      const [first] = current;
      const { disturbedUntil } = simulation;
      const quietSince = Math.max(since, disturbedUntil, model.busyUntil, input.askedAt());
      if (first === undefined || !state.live?.generation.alive) return;
      if (isDeaf(state, state.live.generation)) return;
      if (simulation.now <= quietSince + settlesWithin(state)) return;
      const { generation } = state.live;
      if (input.isKept?.()) return input.restart();
      if (keepsAnAnswer(state) || hasFailedWrites(generation) || isHeldUpByTool(state, generation))
        return input.restart();
      simulation.violation({
        invariant: "work-settles-in-one-life",
        operation: first.replace(/\d+/gu, "N").replaceAll(/channel-N\/message-N\s?/gu, "M "),
        detail: `Nothing has disturbed Core for ${settlesWithin(state)} ms, but ${current.join("; ")}`,
      });
    },
  };
}
