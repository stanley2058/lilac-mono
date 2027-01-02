import type { LogEntry } from "../../models/logs";
import type { Check, CoreState } from "./state";

/** Their agents also ask for what the tool server refuses, or end a call before its answer. It logs both. */
const REFUSING_KITS: readonly unknown[] = ["config", "web"];
const REFUSALS = ["tool.call.result", "tool plugin operation failed"];
export const FORCED_EXIT = "Process force exit after shutdown deadline";

export function logChecks(state: CoreState): Check {
  const { parameters, chat } = state;
  const hasRestrictions = (parameters.safety ?? "trusted") !== "trusted";
  return undisturbedLogChecks(
    state,
    ({ message, context }) =>
      parameters.model === "outages" ||
      chat.server.unsteadyAt >= 0 ||
      // A restricted session tries to send files that it may not read.
      (hasRestrictions && message === "tool.call.result") ||
      // A user can write while Core connects.
      message === "receives messages that no gateway session told of" ||
      (REFUSALS.includes(message) && REFUSING_KITS.includes(parameters.kit)) ||
      // A request for several messages has no message of its own for a reaction.
      context.errorCode === "surface_usage" ||
      (parameters.gate === "on" && /router gate failed/iu.test(message)),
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
