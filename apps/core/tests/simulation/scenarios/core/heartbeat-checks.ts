import type { ModelCall } from "../../models/language-model";
import type { Generation } from "../../engine/simulation";
import { KNOWN_FAULTS } from "./known-faults";
import type { Check, CoreState, Request } from "./state";
import { TopicLog } from "./topic-log";

const NAME = /^heartbeat:/u;
const TOPIC = "evt.request";
const READER = /:heartbeat:lifecycle(?::|$)/u;
const ENDS: ReadonlySet<string> = new Set(["resolved", "failed", "cancelled"]);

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
  const log = new TopicLog(state.redis, TOPIC, READER);
  /** By entry of Redis, which request it is about, and whether that has ended. */
  const lifecycle = new Map<string, { readonly requestId: string; readonly hasEnded: boolean }>();
  /** The requests of which this life has heard, and of no end. */
  const awaited = new Set<string>();
  let life: Generation | undefined;

  const followLifecycle = (): void => {
    if (life !== state.core) {
      awaited.clear();
      count = 0;
    }
    life = state.core;
    for (const { id, fields } of log.published()) {
      if (fields.type !== "evt.request.lifecycle.changed") continue;
      const { json } = JSON.parse(fields.data!) as { json: { state: string } };
      const headers = JSON.parse(fields.headers!) as { json: { request_id: string } };
      const requestId = state.chat.named(headers.json.request_id);
      lifecycle.set(id, { requestId, hasEnded: ENDS.has(json.state) });
    }
    for (const event of log.handled().map((id) => lifecycle.get(id))) {
      if (!event) continue;
      if (event.hasEnded) awaited.delete(event.requestId);
      else awaited.add(event.requestId);
    }
  };

  /** It has heard of the end before, or Redis has lost that. */
  const isAwaitedInVain = (): boolean =>
    [...requests.values()].some(({ requestId, outcome }) => outcome && awaited.has(requestId));

  const requestOf = (call: ModelCall): Request | undefined => requests.get(call.deliveryId);
  const isOfHeartbeat = (call: ModelCall): boolean => isHeartbeat(requestOf(call)?.requestId ?? "");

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
      if (KNOWN_FAULTS.has("late-event-silences-heartbeat") && isAwaitedInVain()) return [];
      return last >= awaitedFrom && count > 1
        ? []
        : ["no second heartbeat has run since the last fault"];
    },
    expect() {
      awaitedFrom ??= simulation.now;
    },
    check() {
      if (parameters.heartbeat === "often") followLifecycle();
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
