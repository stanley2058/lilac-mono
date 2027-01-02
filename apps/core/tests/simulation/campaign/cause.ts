import { decisionKind, type Decisions } from "../engine/decisions";
import { eventOf, faultIn, kindOf } from "./features";

const LOGS = " logs ";
const LOGS_SHOWN = 3;

/** One cause often shows itself after each fault of a family, so a finer distinction would split it. */
const FAMILIES: Readonly<Record<string, string>> = {
  crash: "an end of the process",
  exit: "an end of the process",
  kill: "an end of the process",
  pause: "a silence",
  "stall>": "a silence",
  "stall<": "a silence",
  outage: "a silence",
};
const TIMING: ReadonlySet<string> = new Set(["send", "reply", "late", "order"]);

/** For a failure without a crash, pause or outage: whether a command failed, came late, or neither. */
function mildestFault(decisions: Decisions): string {
  const chosen = Object.entries(decisions);
  const lost = chosen.findLast(([key]) => ["net", "post"].includes(decisionKind(key)));
  if (lost) return `a command that is ${lost[1]}`;
  return chosen.some(([key]) => TIMING.has(decisionKind(key))) ? "a delay" : "no fault";
}

/**
 * Tells apart failures of the same check: the last fault before the failure, and what production logged after
 * that fault. Logs that most cases have say nothing about a failure.
 */
export function causeOf(
  failed: { readonly decisions: Decisions; readonly trace?: readonly string[] },
  isRoutine: (kind: string) => boolean,
): string {
  const events = (failed.trace ?? []).map(eventOf);
  const at = events.findLastIndex((event) => faultIn(event) !== undefined);
  const fault = at < 0 ? undefined : FAMILIES[faultIn(events[at]!)!];
  const logged = events
    .slice(at + 1)
    .filter((event) => event.includes(LOGS))
    .map(kindOf)
    .filter((kind) => !isRoutine(kind))
    .map((kind) => kind.slice(kind.indexOf(LOGS) + LOGS.length));
  const logs = [...new Set(logged)].toSorted().slice(0, LOGS_SHOWN);
  const after = `after ${fault ?? mildestFault(failed.decisions)}`;
  return logs.length === 0 ? after : `${after}, with the logs ${logs.join(" and ")}`;
}
