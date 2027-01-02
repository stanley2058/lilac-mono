import type { SimulatedSchedules } from "../../models/schedules";
import { Deadlines } from "./deadline";
import { executionDeadline, type Wake } from "./schedule-checks";
import type { CoreState, JobState, Request, RunRequest } from "./state";

const ENDED_LATE = "target-ended";

/** How a run comes from its schedule to a model, which each surface does in its own way. */
export type RunReach = {
  look(wakes: readonly Wake[]): void;
  /** What a conversation has accepted reaches its model. */
  requireReaders(accepted: readonly Wake[]): void;
  /** Whether users have put the conversation away for good at some time. */
  wasClosed(session: string): boolean;
};

type Carrying = {
  /** The IDs of the requests that can carry a run, in their order. */
  idsOf(wake: Wake): readonly string[];
  /** Whether the surface still keeps the run for a later request. */
  isWaiting(wake: Wake): boolean;
  /** Whether the surface has cancelled the run or recorded its expiry. */
  isGone(wake: Wake, request: RunRequest | undefined): boolean;
};

export function readerChecks(
  state: Pick<JobState, "simulation" | "requests" | "cancelled">,
  schedules: SimulatedSchedules,
  { idsOf, isWaiting, isGone }: Carrying,
): Pick<RunReach, "requireReaders"> {
  const { simulation, requests } = state;
  const deadlines = new Deadlines(simulation);
  const heard = new Set<string>();

  const hasStopped = ({ requestId }: RunRequest): boolean =>
    state.cancelled.has(requestId) ||
    [...requests.values()].some(
      (other) =>
        other.requestId === requestId &&
        (other.outcome?.kind === "cancelled" || other.outcome?.kind === "failed"),
    );

  const requireReader = (wake: Wake): void => {
    const request = idsOf(wake)
      .flatMap((id) => requests.get(id) ?? [])
      .at(-1);
    if (isGone(wake, request)) {
      heard.add(wake.id);
      return;
    }
    const outcome = request?.outcome;
    const isLeft = !isWaiting(wake) && (!request || outcome?.code === ENDED_LATE);
    deadlines.require(
      `${wake.id} has a request ${request?.id}`,
      !isLeft || (request !== undefined && hasStopped(request)),
      () =>
        simulation.violation({
          invariant: "scheduled-run-reaches-a-model",
          operation: request ? "late" : "lost",
          detail: `Nothing carries the run of ${wake.name} any more`,
        }),
    );
    if (!outcome || isLeft || isWaiting(wake)) return;
    heard.add(wake.id);
    if (outcome.kind !== "completed" || hasStopped(request)) return;
    if (schedules.readers.get(wake.id)?.some(({ complete }) => complete)) return;
    simulation.violation({
      invariant: "scheduled-run-reaches-a-model",
      operation: outcome.code ?? "completed",
      detail: `The request with the run of ${wake.name} is completed, but no model has read it`,
    });
  };

  return {
    requireReaders(accepted) {
      for (const wake of accepted) if (!heard.has(wake.id)) requireReader(wake);
    },
  };
}

/** The router gives a run its ID, and another one when the run comes too late for the work that it was to join. */
export function discordReach(state: CoreState, schedules: SimulatedSchedules): RunReach {
  const { simulation, requests } = state;
  const seen = new Set<string>();

  /** Work that the run has to join, because the router knew of it and a model had it by then. */
  const workBeside = (wake: Wake): Request | undefined => {
    const { joins, at, generation } = wake.attempts.at(-1)!;
    if (joins === undefined) return undefined;
    const work = [...requests.values()].find(
      ({ requestId, queue, outcome }) =>
        state.chat.withIds(requestId) === joins && queue === "prompt" && !outcome,
    );
    const isBegun = state.model.calls.some(
      (call) =>
        call.deliveryId === work?.id && call.generation === generation && call.startedAt < at,
    );
    return isBegun ? work : undefined;
  };

  /** One request has the run, and only when that comes too late for the work that it was to join, one more. */
  const requireOneRequest = (request: Request, wakes: readonly Wake[]): void => {
    const text = request.texts.at(-1) ?? "";
    const wake = wakes.find(({ attempts }) =>
      attempts.some((attempt) => text.includes(attempt.text)),
    );
    if (!wake) return;
    if (!schedules.idsOf(wake.id, requests).includes(request.id))
      simulation.violation({
        invariant: "scheduled-run-comes-once",
        operation: request.queue,
        detail: `${request.requestId} has a run of ${wake.name} that has a request already`,
      });
    if (request.id !== wake.id || request.queue !== "prompt") return;
    const work = workBeside(wake);
    if (!work) return;
    simulation.violation({
      invariant: "scheduled-run-joins-the-work",
      operation: request.requestId.split(":")[0]!,
      detail: `The run of ${wake.name} has a request beside ${work.inputs.join(" ") || work.requestId}`,
    });
  };

  return {
    ...readerChecks(state, schedules, {
      idsOf: ({ id }) => schedules.idsOf(id, requests),
      isWaiting: () => false,
      isGone(wake, request) {
        if (request?.outcome?.code !== ENDED_LATE) return false;
        const run = wake.attempts.at(-1);
        if (!run?.row || simulation.wallOf("core") < executionDeadline(run)) return false;
        const key = `schedule:${wake.scheduleId}:${run.dueAt}:expired`;
        return (
          state.records.read(
            "SELECT 1 FROM conversation_disruptions WHERE session_id = ? AND key = ?",
            run.row.session,
            key,
          ).length > 0
        );
      },
    }),
    wasClosed: () => false,
    look(wakes) {
      for (const request of requests.values()) {
        if (seen.has(request.id)) continue;
        seen.add(request.id);
        requireOneRequest(request, wakes);
      }
    },
  };
}
