import type { HistoryTurn, StoredInput } from "../../models/native-history";
import type { Check } from "../core/state";
import { isLostSteer } from "./known-faults";
import type { NativeState, Request } from "./state";

/** What a turn is after its request has ended in this way. */
const TURN_STATES: Readonly<Record<string, readonly string[]>> = {
  completed: ["complete"],
  failed: ["failed"],
  cancelled: ["canceled"],
};

/** The request delivery and the native store keep the end of a message each on their own. They have to agree. */
export class RequestChecks implements Check {
  readonly #ended = new Set<string>();
  readonly #agreed = new WeakSet<HistoryTurn>();

  constructor(
    private readonly state: NativeState,
    private readonly input: {
      /** Whether the model of this request has given Core a reason to fail it. */
      readonly mayFail: (request: Request) => boolean;
      /** Whether the user has stopped this run when its answer was finished, or when it had failed. */
      readonly isStoppedLate: (requestId: string) => boolean;
      /** Whether this turn shows what the run ended with. */
      readonly agreesWith: (requestId: string, turn: HistoryTurn) => boolean;
      /** Whether Redis stays away for longer than its client waits. */
      readonly hasOutages: boolean;
    },
  ) {}

  check(): void {
    for (const request of this.state.requests.values()) {
      if (!request.outcome || this.#ended.has(request.id)) continue;
      this.#ended.add(request.id);
      this.#requireReason(request);
      this.#requireReader(request);
    }
  }

  #requireReason(request: Request): void {
    const { state, input } = this;
    if (request.outcome!.kind !== "failed" || input.hasOutages) return;
    if (state.isGivenUp(request) || state.core!.failedStatements.length > 0) return;
    if (input.mayFail(request)) return;
    state.simulation.violation({
      invariant: "request-does-not-fail",
      operation: `${request.queue} ${request.outcome!.code}`,
      detail: `${state.nameOf(request)} failed, although its model answers`,
    });
  }

  #requireReader(request: Request): void {
    const { requests, model, simulation } = this.state;
    if (request.outcome!.kind !== "completed") return;
    const isEndedOtherwise = [...requests.values()].some(
      ({ requestId, outcome }) =>
        requestId === request.requestId && outcome && outcome.kind !== "completed",
    );
    if (isEndedOtherwise) return;
    const unread = request.inputs.find(
      (name) => !model.calls.some(({ inputs, complete }) => complete && inputs.includes(name)),
    );
    if (unread === undefined || isLostSteer(this.state, unread)) return;
    simulation.violation({
      invariant: "completed-input-was-read",
      operation: `${request.queue} ${request.outcome!.code}`,
      detail: `The request of ${unread} is completed, but no model has read it`,
    });
  }

  /** Once nothing waits any more. */
  requireAgreement(): void {
    const { state } = this;
    this.#requireLastAnswers();
    const { history } = state;
    for (const input of history.inputs) {
      const request = state.requests.get(input.deliveryId);
      if (!request?.outcome || history.thread(input.threadId).deleted) continue;
      // Nobody waits for a conversation that a known fault holds up, so that can still be at work.
      if (history.blocked.has(input.threadId)) continue;
      const { kind } = request.outcome;
      const found = this.#stateOf(input);
      if (found === undefined || this.#expected(input, request).includes(found)) continue;
      state.simulation.violation({
        invariant: "input-agrees-with-its-delivery",
        operation: `${input.mode} ${kind}`,
        detail: `The request of ${state.nameOf(request)} is ${kind}, but its message is ${found}`,
      });
    }
  }

  /** An answer that was whole before its run ended is the one that the run ended with. */
  #requireLastAnswers(): void {
    const { state, input } = this;
    for (const { requestId, threadId, turnId, mode } of state.history.inputs) {
      const owner = state.ownerOf(requestId);
      // The text of a message that Core writes itself has no name to find the answer by.
      if (mode === "steer" || !owner?.outcome || owner.inputs.length === 0) continue;
      const turn = state.history.latest(threadId).turns.find(({ id }) => id === turnId);
      if (turn?.state !== "complete" || this.#agreed.has(turn)) continue;
      this.#agreed.add(turn);
      if (input.agreesWith(requestId, turn)) continue;
      state.simulation.violation({
        invariant: "the-last-answer-stays",
        operation: "complete turn",
        detail: `${turn.answer} is not what the run ended with`,
      });
    }
  }

  #expected({ mode }: StoredInput, { requestId, outcome }: Request): readonly string[] {
    const { kind } = mode === "steer" ? outcome! : (this.state.outcomeOf(requestId) ?? outcome!);
    const ends = TURN_STATES[kind] ?? [];
    if (mode !== "steer") return this.input.isStoppedLate(requestId) ? [...ends, "canceled"] : ends;
    // What has joined a run ends with it, also when that is cancelled later.
    if (kind === "failed") return ["admitted", "canceled", "failed"];
    const isStopped =
      kind !== "completed" ||
      this.state.cancelled.has(requestId) ||
      this.input.isStoppedLate(requestId);
    return isStopped ? ["admitted", "canceled"] : ["admitted"];
  }

  /** Nothing for a message whose turn a rewind has taken away, or a known fault keeps from its end. */
  #stateOf({ turnId, threadId, mode, state }: StoredInput): string | undefined {
    const { history } = this.state;
    if (turnId === undefined) return state;
    if (history.discarded.has(turnId) || history.endless.has(turnId)) return undefined;
    if (mode === "steer") return state;
    return history.latest(threadId).turns.find(({ id }) => id === turnId)?.state;
  }
}
