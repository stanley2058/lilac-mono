import type { Check } from "../core/state";
import type { AgentAnswers } from "./answers";
import type { NativeState } from "./state";

type Stop = {
  readonly calls: number;
  /** The agent had finished its answer when the user stopped it, or its run had failed, so that can also be its end. */
  readonly isLate: boolean;
};

/** Once the store says that a user has stopped a turn, no model works for it any more. */
export class StoppedTurns implements Check {
  /** By the ID of the run. */
  readonly #stops = new Map<string, Stop>();

  constructor(
    private readonly state: NativeState,
    private readonly answers: AgentAnswers,
  ) {}

  isLate(requestId: string): boolean {
    return this.#stops.get(requestId)?.isLate ?? false;
  }

  check(): void {
    const { simulation, history } = this.state;
    for (const { requestId, threadId, turnId, mode } of history.inputs) {
      if (mode === "steer" || turnId === undefined) continue;
      const turn = history.latest(threadId).turns.find(({ id }) => id === turnId);
      if (turn?.state !== "canceled") continue;
      const calls = this.answers.callsOf(requestId);
      const stop = this.#stops.get(requestId);
      if (!stop) {
        const last = calls.at(-1);
        const isLate =
          (last?.complete === true && last.answer !== undefined) ||
          this.state.outcomeOf(requestId)?.kind === "failed";
        this.#stops.set(requestId, { calls: calls.length, isLate });
        continue;
      }
      if (calls.length === stop.calls) continue;
      simulation.violation({
        invariant: "stopped-turn-stays-stopped",
        operation: "model",
        detail: `A model reads ${calls.at(-1)!.inputs.join(" ")} after its user has stopped the run`,
      });
    }
  }
}
