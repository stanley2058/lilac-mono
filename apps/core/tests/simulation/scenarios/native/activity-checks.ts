import type { PromptedCall } from "../../models/tools/prompt";
import { activityOf, isOpen, type HistoryTurn } from "../../models/native-history";
import { hasUnreadOutput } from "../../models/native-output";
import type { Check } from "../core/state";
import type { AgentAnswers } from "./answers";
import { hasLostOutput } from "./losses";
import type { NativeState } from "./state";

/** The runner hides it, because it only says that there is nothing to say. */
const HIDDEN: ReadonlySet<string> = new Set(["skip_reply"]);

/** The AI SDK or the agent refuses such a call before the runner hears of it. */
const NEVER_BEGUN =
  /^(?:AI_\w+: )?(?:Model tried to call unavailable tool|Invalid input for tool|Tool call was not executed)/u;

/**
 * A complete turn shows each tool of its run once, and as the agent knows it: none still works. What a stopped or
 * failed turn shows as running has stopped with it, and the page shows it so.
 */
export class ActivityChecks implements Check {
  readonly #checked = new WeakSet<HistoryTurn>();

  constructor(
    private readonly state: NativeState,
    private readonly answers: AgentAnswers,
  ) {}

  #violation(operation: string, { position }: HistoryTurn, detail: string): never {
    return this.state.simulation.violation({
      invariant: "complete-turn-shows-its-tools",
      operation,
      detail: `Turn ${position} ${detail}`,
    });
  }

  check(): void {
    const { history, redis } = this.state;
    for (const { requestId, threadId, turnId, mode } of history.inputs) {
      if (mode === "steer" || turnId === undefined || history.thread(threadId).deleted) continue;
      const turn = history.latest(threadId).turns.find(({ id }) => id === turnId);
      if (!turn || isOpen(turn) || this.#checked.has(turn)) continue;
      if (hasUnreadOutput(redis, requestId)) continue;
      this.#checked.add(turn);
      if (hasLostOutput(this.state, requestId)) continue;
      if (turn.state !== "complete") continue;
      this.#requireEnds(turn);
      this.#requireAll(turn, requestId);
    }
  }

  #requireEnds(turn: HistoryTurn): void {
    const running = turn.activities.find(({ state }) => state === "running");
    if (running)
      this.#violation(
        running.kind,
        turn,
        `is complete, but shows that ${running.label} still works`,
      );
  }

  #lastPromptOf(requestId: string): readonly PromptedCall[] {
    const last = this.answers.callsOf(requestId).findLast(({ complete }) => complete);
    return last?.prompted ?? [];
  }

  /** What the last prompt of the run has of its own calls. */
  #callsOf(requestId: string): readonly PromptedCall[] {
    return this.#lastPromptOf(requestId).filter(
      ({ id, toolName, output, isInterrupted }) =>
        output !== undefined &&
        !NEVER_BEGUN.test(output) &&
        !isInterrupted &&
        !HIDDEN.has(toolName) &&
        this.answers.askerOf(id) === requestId,
    );
  }

  #requireAll(turn: HistoryTurn, requestId: string): void {
    for (const { id, toolName, isError } of this.#callsOf(requestId)) {
      const shown = turn.activities.filter((activity) => activity.id === activityOf(id));
      if (shown.length !== 1)
        this.#violation(toolName, turn, `shows ${id} ${shown.length} times, which its agent used`);
      if (isError && shown[0]!.state !== "failed")
        this.#violation(toolName, turn, `shows ${id} as ${shown[0]!.state}, but it has failed`);
    }
  }
}
