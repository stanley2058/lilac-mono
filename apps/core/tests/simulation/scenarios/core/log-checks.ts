import type { LogEntry } from "../../models/logs";
import { isHeldUpByCancel, isHeldUpByDownload, isHeldUpByJob } from "./known-faults";
import type { Check, CoreState } from "./state";

export const FORCED_EXIT = "Process force exit after shutdown deadline";

export function logChecks(state: CoreState): Check {
  const { parameters, chat } = state;
  return undisturbedLogChecks(
    state,
    ({ generation, message }) =>
      parameters.model === "outages" ||
      chat.server.unsteadyAt >= 0 ||
      (parameters.gate === "on" && /router gate failed/iu.test(message)) ||
      (message === FORCED_EXIT &&
        (isHeldUpByCancel(state, generation) ||
          isHeldUpByJob(state, generation) ||
          isHeldUpByDownload(state, generation))),
  );
}

/** Core reports no problem as long as nothing has disturbed it. */
export function undisturbedLogChecks(
  { simulation, logs }: Pick<CoreState, "simulation" | "logs">,
  isExpected: (entry: LogEntry) => boolean,
): Check {
  let checked = 0;
  return {
    check() {
      for (const entry of logs.slice(checked)) {
        checked += 1;
        if (simulation.disturbedUntil > Number.NEGATIVE_INFINITY || isExpected(entry)) continue;
        const { level, message } = entry;
        simulation.violation({
          invariant: "undisturbed-core-reports-nothing",
          operation: message,
          detail: `Core logs a ${level} although nothing has disturbed it: ${message}`,
        });
      }
    },
  };
}
