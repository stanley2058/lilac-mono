import type { ModelCall } from "../../models/language-model";
import type { Generation } from "../../engine/simulation";
import { SCHEDULED_RUN } from "../../models/schedule-rows";
import type { Check, CoreState, Request } from "./state";

const NAME = /^heartbeat:/u;

export type HeartbeatCheck = Check & {
  /** What a heartbeat still has to do before the case can end. */
  readonly missing: readonly string[];
  /** Only heartbeats from now on count. */
  expect(): void;
};

/** Whether the schedule asked for it, and no user or workflow waits for it. */
export function isHeartbeat(requestId: string): boolean {
  return NAME.test(requestId);
}

/** Heartbeats come one at a time, only while no user needs the runner, and always again. */
export function heartbeatChecks(state: CoreState): HeartbeatCheck {
  const { simulation, model, requests, parameters } = state;
  let checked = 0;
  let awaitedFrom: number | undefined;
  let last = 0;
  /** How many this life of Core has run. The first one says nothing about whether another is planned. */
  let count = 0;
  let life: Generation | undefined;

  const requestOf = (call: ModelCall): Request | undefined => requests.get(call.deliveryId);
  /** A run that somebody has asked the heartbeat for has its own time, and waits for nobody. */
  const isOfHeartbeat = (call: ModelCall): boolean => {
    const { requestId = "", texts = [] } = requestOf(call) ?? {};
    return isHeartbeat(requestId) && !texts.some((text) => SCHEDULED_RUN.test(text));
  };

  const isFirstOf = (call: ModelCall): boolean =>
    model.calls.find(({ deliveryId }) => deliveryId === call.deliveryId) === call;

  const requireIdleRunner = (call: ModelCall): void => {
    const request = requestOf(call)!;
    if (!isFirstOf(call) || !call.open) return;
    // A run that began after Core took the heartbeat has its own lane.
    const other = model.calls.find(
      (candidate) =>
        candidate !== call &&
        candidate.open &&
        candidate.generation === call.generation &&
        candidate.startedAt < request.recordedAt,
    );
    if (!other) return;
    simulation.violation({
      invariant: "heartbeat-waits-for-an-idle-runner",
      operation: isOfHeartbeat(other) ? "another heartbeat" : "work",
      detail: `${request.requestId} runs beside ${other.inputs.join(" ") || "other work"}`,
    });
  };

  return {
    get missing() {
      if (parameters.heartbeat !== "often" || awaitedFrom === undefined) return [];
      return last >= awaitedFrom && count > 1
        ? []
        : ["no second heartbeat has run since the last fault"];
    },
    expect() {
      awaitedFrom ??= simulation.now;
    },
    check() {
      if (life !== state.core) count = 0;
      life = state.core;
      for (const call of model.calls.slice(checked)) {
        checked += 1;
        if (!isOfHeartbeat(call)) continue;
        last = simulation.now;
        count += isFirstOf(call) ? 1 : 0;
        simulation.note("a heartbeat runs");
        requireIdleRunner(call);
        if (parameters.heartbeat !== "yearly") continue;
        simulation.violation({
          invariant: "heartbeat-keeps-its-schedule",
          operation: "yearly",
          detail: `A heartbeat that is due once a year runs ${simulation.now} ms after the begin`,
        });
      }
    },
  };
}
