import {
  hasLostItsStorage,
  hasOtherModel,
  isLockedByItsCard,
  isNeverRead,
  isSaidTwice,
  waitsInVain,
} from "./known-faults";
import { staysAfterARetry } from "./model-faults";
import type { Check, CoreState, RunRow } from "./state";

const ACTIVE: ReadonlySet<string> = new Set(["queued", "running", "waiting", "blocked", "paused"]);

/**
 * After a restart, the runner keeps what an agent had said before, and tells it to go on from there. This model begins
 * again, so both are in the result.
 */
function withoutCutOff({ model, requests }: CoreState, result: string): string {
  return model.calls
    .filter(
      (call) => !call.complete && call.heard !== "" && (!call.trouble || staysAfterARetry(call)),
    )
    .filter(({ deliveryId }) => requests.get(deliveryId)?.inputs.length === 0)
    .reduce(
      (rest, { heard }) => rest.replace(JSON.stringify(`${heard}\n\n`).slice(1, -1), ""),
      result,
    );
}

/** Whether an agent has said again what it had said before. */
export function isSaidAgain(state: CoreState, result: string, expected: string): boolean {
  return withoutCutOff(state, result) === expected || isSaidTwice(state, result, expected);
}

/** The reason of a run that a user has cancelled over its card. */
export const CANCELLED_BY_USER = "Cancelled from surface control";

/** Core does not know what became of an agent, so only its user can end the run. */
export function needsAttention(detail: string | null): boolean {
  return detail?.startsWith("Manual reconciliation required") ?? false;
}

/** The ends of a run whose agent the engine takes for idle. After a restart it has forgotten why it cancelled it. */
const TAKEN_FOR_IDLE = [
  "Agent operation idle timeout",
  "Agent operation did not start within the idle timeout",
  "cancelled by interrupt",
];

/** Whether an agent can seem to say nothing for long. A Core that stands still hears nothing either. */
function canSeemIdle({ model, simulation }: CoreState): boolean {
  return model.conduct.kind === "slow" && simulation.disturbedUntil > Number.NEGATIVE_INFINITY;
}

/** Whether a run has failed because the engine takes its agent for idle. */
export function isTakenForIdle(state: CoreState, { detail }: Pick<RunRow, "detail">): boolean {
  return canSeemIdle(state) && TAKEN_FOR_IDLE.includes(detail ?? "");
}

/** Whether a run stops for a person because Core cannot know in time whether its agent is idle. */
export function isUnclearWhetherIdle(
  state: CoreState,
  { detail }: Pick<RunRow, "detail">,
): boolean {
  return canSeemIdle(state) && needsAttention(detail);
}

export type RunCheck = Check & { readonly ended: boolean };

/** The workflow run of a case ends once, with what its plan returns. */
export function workflowChecks(
  state: CoreState,
  run: {
    readonly name: string;
    readonly results: readonly unknown[];
    readonly started: () => boolean;
  },
): RunCheck {
  const { simulation, parameters, requests } = state;
  const results = run.results.map((result) => JSON.stringify(result));
  let end: string | undefined;
  let isWaitingInVain = false;
  let isLocked = false;

  const isLeftByItsModel = (): boolean =>
    [...requests.values()].some((request) => request.inputs.length === 0 && state.mayFail(request));

  /** Whether Core asks somebody to cancel the run, because it does not know in time what became of an agent. */
  const isUnclear = (row: RunRow): boolean =>
    isUnclearWhetherIdle(state, row) ||
    (needsAttention(row.detail) && (simulation.databaseErrors.size > 0 || isLeftByItsModel()));

  return {
    get ended() {
      return end !== undefined || isWaitingInVain || isLocked;
    },
    check() {
      const row = run.started() ? state.workflowRun(run.name) : undefined;
      isLocked = row?.state === "paused" && (isLockedByItsCard(state) || isUnclear(row));
      if (row?.state === "running")
        isWaitingInVain ||= waitsInVain(state, run.name) || isNeverRead(state);
      if (!row || ACTIVE.has(row.state) || end === row.state) return;
      if (end) {
        simulation.violation({
          invariant: "run-end-is-final",
          operation: "workflow_runs",
          detail: `${run.name} went from ${end} to ${row.state}`,
        });
      }
      end = row.state;
      simulation.note(`${run.name} ended: ${row.state} ${row.detail ?? ""}`);
      const isRight = results.some(
        (result) => row.result === result || isSaidAgain(state, row.result ?? "", result),
      );
      if (row.state === "succeeded" && !isRight) {
        simulation.violation({
          invariant: "run-result",
          operation: "terminalizeRun",
          detail: `${run.name} returned ${row.result} instead of ${results.join(" or ")}`,
        });
      }
      if (row.state === "succeeded" || row.detail === CANCELLED_BY_USER || isWaitingInVain) return;
      if (parameters.redis === "outages" || parameters.model === "outages") return;
      const isGivenUp = state
        .rows()
        .some((other) => requests.get(other.id)?.inputs.length === 0 && state.isGivenUp(other));
      if (isGivenUp || hasLostItsStorage(state)) return;
      if (isLeftByItsModel() || isTakenForIdle(state, row)) return;
      if (hasOtherModel(state, row)) return;
      simulation.violation({
        invariant: "run-does-not-fail",
        operation: (row.detail ?? "").replace(/[\d:].*$/u, "").trim(),
        detail: `${run.name} is ${row.state}, although every agent answers: ${row.detail}`,
      });
    },
  };
}
