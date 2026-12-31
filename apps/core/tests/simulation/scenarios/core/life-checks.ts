import { DEFAULT_EXIT_TIMEOUT_MS } from "../../../../src/runtime/process-handlers";
import type { Generation } from "../../engine/simulation";
import { isDeaf, isHeldUpByCancel, isHeldUpByDownload, isHeldUpByJob } from "./known-faults";
import { isUnheardByItsEngine } from "./model-faults";
import type { LifeState } from "./life";
import type { Check, CoreState } from "./state";

/** What the code of a stop may need on top of its limit, and the network with it. */
const SLACK_MS = 500;
/** How soon a Core ends that no longer hears of something. Its watchdog needs three looks, five seconds apart. */
export const ENDS_WITHIN_MS = 60_000;
/** Three looks of the watchdog, which may each find what the last fault has left behind. */
const RECOVERS_WITHIN_MS = 45_000;
/** Longer than Core may be without Discord, so that a wrong report of its health shows. */
const WATCHED_FOR_MS = 90_000;

export type LifeCheck = Check & {
  /** What the watchdog still has to show before the case can end. */
  readonly missing: readonly string[];
};

/** A Core that was asked to stop does so in time, unless a fault can hold it up. */
export function stopChecks(
  state: LifeState,
  isExcused: (generation: Generation) => boolean = () => false,
): Check {
  const { simulation, stopping, cutOff } = state;
  const judged = new Set<Generation>();

  const requireTimelyStop = (generation: Generation, at: number): void => {
    if (judged.has(generation)) return;
    if (!generation.alive) judged.add(generation);
    // A fault during the stop, or one that Core still suffers from, can hold it up until its forced exit.
    const troubledUntil = cutOff.get(generation) ?? state.troubledUntil;
    const isHeldUp =
      troubledUntil + ENDS_WITHIN_MS >= at || state.hung.has(generation) || isExcused(generation);
    if (cutOff.has(generation) && !isHeldUp) {
      judged.add(generation);
      simulation.violation({
        invariant: "stop-ends-in-time",
        operation: "forced exit",
        detail: `${generation.id} has not stopped ${DEFAULT_EXIT_TIMEOUT_MS} ms after it was asked to`,
      });
    }
    const latest = Math.max(at, state.troubledUntil) + DEFAULT_EXIT_TIMEOUT_MS + SLACK_MS;
    if (!generation.alive || simulation.now <= latest) return;
    simulation.violation({
      invariant: "stop-ends-in-time",
      operation: "no exit",
      detail: `${generation.id} began to stop ${simulation.now - at} ms ago and still runs`,
    });
  };

  return {
    check() {
      for (const [generation, { at }] of stopping) requireTimelyStop(generation, at);
    },
  };
}

/** Core ends when it is asked to or when it cannot go on, and only then. */
export function lifeChecks(state: CoreState): LifeCheck {
  const { simulation, chat, parameters, stopping, ended, unhealthy } = state;
  const stops = stopChecks(
    state,
    (generation) =>
      isHeldUpByCancel(state, generation) ||
      isHeldUpByJob(state, generation) ||
      isHeldUpByDownload(state, generation),
  );
  let watched = 0;
  /** When the present Core last lacked a session with Discord. A new one has none. */
  let withoutSession = 0;

  const quietSince = (): number => Math.max(state.troubledUntil, withoutSession);

  return {
    get missing() {
      const isSeen = simulation.now > quietSince() + WATCHED_FOR_MS;
      return parameters.watchdog !== "on" || isSeen ? [] : ["the watchdog has not seen enough"];
    },
    check() {
      if (!state.core?.alive || chat.gateway.sessionOf(state.core) !== "open")
        withoutSession = simulation.now;
      stops.check();
      for (const { generation, topic, reader, at } of parameters.watchdog === "on" ? ended : []) {
        if (!generation.alive || stopping.has(generation)) continue;
        // The watchdog of a Core begins when that is ready.
        if (state.live?.generation !== generation) continue;
        if (topic === "cmd.request" && isDeaf(state, generation)) continue;
        if (isUnheardByItsEngine(topic, reader)) continue;
        if (simulation.now <= Math.max(at, state.troubledUntil) + ENDS_WITHIN_MS) continue;
        simulation.violation({
          invariant: "deaf-core-ends",
          operation: topic,
          detail: `${generation.id} has not read ${topic} for ${simulation.now - at} ms, and goes on`,
        });
      }
      for (const { generation, checks, at } of unhealthy.slice(watched)) {
        watched += 1;
        if (at <= quietSince() + RECOVERS_WITHIN_MS) continue;
        simulation.violation({
          invariant: "healthy-core-goes-on",
          operation: checks,
          detail: `The watchdog ends ${generation.id} for ${checks}, long after the last fault`,
        });
      }
    },
  };
}
