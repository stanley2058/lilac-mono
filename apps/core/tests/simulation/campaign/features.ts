import { decisionKind, type Decisions } from "../engine/decisions";
import type { CaseResult } from "../engine/run-case";

/** At least the length of a lease or of the publication claim. */
const LONG_MS = 29_999;
const FAULTS: readonly (readonly [pattern: RegExp, name: string])[] = [
  [/ crashes$/u, "crash"],
  [/ stands still for /u, "pause"],
  [/ sends nothing for /u, "stall>"],
  [/ hears nothing for /u, "stall<"],
  [/ has no connection to /u, "outage"],
  [/ exits: /u, "exit"],
  [/ is killed for a restart$/u, "kill"],
];
const STATE = / (?:logs|ended:|warns:) /u;
const LOST = " dropped, its instance has ended";

export function eventOf(line: string): string {
  return line.slice(line.indexOf(" ") + 1);
}

export function faultIn(event: string): string | undefined {
  return FAULTS.find(([pattern]) => pattern.test(event))?.[1];
}

/** The status that a service answers with, without the data that comes with it. */
function statusOf(answer: string): string {
  const word = /^\[?"?([a-z][a-z-]*)"?(?:$|[,\]])/iu.exec(answer)?.[1];
  return word ?? /^\d{3}$/u.exec(answer)?.[0] ?? "";
}

/** What an event is, without the names, numbers and texts of its case. */
export function kindOf(event: string): string {
  const [what = "", answer] = event.split(" = ", 2);
  const words = what
    .replace(/\b(?=[a-f]*\d)[0-9a-f]{8,}(?:-[0-9a-f]{4,12})*/gu, "")
    .replace(/\((?:([a-z]+(?:\.[a-z]+)*)[^)]*|[^)]*)\)/gu, "($1)")
    .replace(/"[^"]*"/gu, "")
    .replace(/~?\d+/gu, "")
    .split(" ")
    .filter((word) => word !== "");
  const kind = words.filter((word, index) => word !== words[index - 1]).join(" ");
  return answer === undefined ? kind : `${kind} = ${statusOf(answer)}`;
}

/** 1, 2, 3, 4 to 7, 8 to 15 and so on, so that a loop does not count as something new each time. */
function magnitude(count: number): number {
  return count < 4 ? count : 2 ** Math.floor(Math.log2(count));
}

function decided(decisions: Decisions): string[] {
  return Object.entries(decisions).map(([key, value]) => {
    const kind = decisionKind(key);
    const size = Number(value) >= LONG_MS ? "long" : "short";
    return `${kind} ${kindOf(key.slice(kind.length + 1))} ${typeof value === "string" ? value : size}`;
  });
}

/**
 * What a case has reached: kinds of events, which fault met what, what a fault cut off, and the order of the
 * states that production logs or ends in. None has a text or a number, so their number has a limit.
 */
export function statesOf(
  result: Pick<CaseResult, "trace" | "decisions" | "reported">,
): ReadonlySet<string> {
  const found = new Set<string>(result.reported.map((state) => `reports ${state}`));
  for (const decision of decided(result.decisions)) found.add(`decides ${decision}`);
  const counts = new Map<string, number>();
  let before = "";
  let fault = "no fault";
  let state = "start";
  for (const line of result.trace) {
    const event = eventOf(line);
    const kind = kindOf(event);
    found.add(kind);
    const met = faultIn(event);
    if (met) found.add(`${met} at ${before}`);
    if (event.endsWith(LOST)) found.add(`${fault} cuts off ${kind}`);
    before = kind;
    if (!met && !STATE.test(event)) continue;
    const reached = met ?? kind;
    const count = (counts.get(reached) ?? 0) + 1;
    counts.set(reached, count);
    found.add(`${reached} ${magnitude(count)} times`);
    found.add(`${reached} after ${state}`);
    found.add(`${reached} since ${fault}`);
    if (met) fault = met;
    state = reached;
  }
  return found;
}

export function hashesOf(features: Iterable<string>): number[] {
  return [...new Set(Array.from(features, (feature) => Bun.hash.crc32(feature)))];
}
