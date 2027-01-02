import { isUnfinished, type StoredInput } from "../../models/native-history";
import type { SimulatedSchedules } from "../../models/schedules";
import type { Wake } from "../core/schedule-checks";
import { readerChecks, type RunReach } from "../core/schedule-reach";
import type { NativeState, Request } from "./state";

/** `NATIVE_JOB_WAKE_COMMAND_PREFIX` of the native store. A run comes as a message with this command. */
const COMMAND = "job-wake:";
const SESSION = "native:";

export function threadIn(session: string): string {
  return session.slice(SESSION.length);
}

export function sessionOf(threadId: string): string {
  return SESSION + threadId;
}

/** The message that a run has become, if its conversation has taken it. */
export function inputOf({ history }: NativeState, wakeId: string): StoredInput | undefined {
  return history.inputs.find(({ commandId }) => commandId === COMMAND + wakeId);
}

/** A run is a message that Core writes into the conversation. It gets a new delivery when it has missed its run. */
export function nativeReach(state: NativeState, schedules: SimulatedSchedules): RunReach {
  const { simulation, history, requests } = state;
  /** By wake, every delivery that its message has had. */
  const deliveries = new Map<string, string[]>();
  const closed = new Set<string>();

  const noteClosed = (): void => {
    for (const { id, archived, deleted } of history.threads.values())
      if (archived || deleted) closed.add(id);
  };

  const isGone = ({ id }: Wake): boolean => {
    const input = inputOf(state, id);
    if (!input) return false;
    const { deleted, historyGeneration } = history.thread(input.threadId);
    return (
      deleted ||
      input.state === "canceled" ||
      input.historyGeneration !== historyGeneration ||
      history.discarded.has(input.turnId ?? "")
    );
  };

  const isWaiting = ({ id }: Wake): boolean => {
    const input = inputOf(state, id);
    return !!input && isUnfinished(input) && !requests.get(input.deliveryId)?.outcome;
  };

  /** Work that the run has to join, because a model had it when Core handed over the run. */
  const workBeside = ({ attempts }: Wake): Request | undefined => {
    const { joins, at, generation } = attempts.at(-1)!;
    const work = joins === undefined ? undefined : state.ownerOf(joins);
    const isBegun = state.model.calls.some(
      (call) =>
        call.deliveryId === work?.id && call.generation === generation && call.startedAt < at,
    );
    return isBegun && !work?.outcome ? work : undefined;
  };

  const requireJoined = (wake: Wake, { mode }: StoredInput): void => {
    const work = mode === "steer" ? undefined : workBeside(wake);
    if (!work) return;
    simulation.violation({
      invariant: "scheduled-run-joins-the-work",
      operation: mode,
      detail: `The run of ${wake.name} waits for the end of ${work.inputs.join(" ") || work.requestId}`,
    });
  };

  const requireOneMessage = (wakes: readonly Wake[]): void => {
    const copies = new Map<string, string>();
    for (const { id, text } of history.inputs) {
      const wake = wakes.find(({ attempts }) => attempts.some((attempt) => attempt.text === text));
      if (!wake) continue;
      if (copies.has(wake.id))
        simulation.violation({
          invariant: "scheduled-run-comes-once",
          operation: "message",
          detail: `The run of ${wake.name} is in its conversation as ${copies.get(wake.id)} and as ${id}`,
        });
      copies.set(wake.id, id);
    }
  };

  let known: readonly StoredInput[] = [];
  return {
    ...readerChecks(state, schedules, {
      idsOf: ({ id }) => deliveries.get(id) ?? [],
      isWaiting,
      isGone,
    }),
    wasClosed(session) {
      noteClosed();
      return closed.has(threadIn(session));
    },
    look(wakes) {
      noteClosed();
      if (known === history.inputs) return;
      known = history.inputs;
      for (const wake of wakes) {
        const input = inputOf(state, wake.id);
        if (!input) continue;
        const ids = deliveries.get(wake.id) ?? [];
        if (ids.length === 0) requireJoined(wake, input);
        if (!ids.includes(input.deliveryId)) deliveries.set(wake.id, [...ids, input.deliveryId]);
      }
      requireOneMessage(wakes);
    },
  };
}
