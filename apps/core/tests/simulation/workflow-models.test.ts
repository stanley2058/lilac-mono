import { describe, expect, test } from "bun:test";
import { computeNextCronAtMs } from "@stanley2058/lilac-workflow/cron";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase, type Parameters } from "./engine/run-case";
import { cutInParts } from "./models/workflow-sandbox-faults";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";
import { CRONS, nextFire, type Zone } from "./scenarios/workflow/schedule";

const HOUR_MS = 60 * 60_000;
const MIDNIGHT = Date.UTC(2027, 0, 1);
/** A busy host makes the CPU work of a case several times slower. */
const CASE_TIMEOUT_MS = 60_000;
const TRAFFIC = /^\d+ core#\d+[</>]/u;
const production = await loadProduction();

async function traceOf(parameters: Parameters, decisions: Decisions): Promise<string> {
  const { outcome, trace } = await runCase({
    scenario: scenarioNamed("workflow"),
    production,
    parameters,
    chooser: new RecordedChooser(decisions),
    sharedHost: true,
  });
  expect(outcome).toEqual({ kind: "passed" });
  return trace.filter((line) => !TRAFFIC.test(line)).join("\n");
}

test("a split pipe cuts characters apart and loses nothing", () => {
  const bytes = new TextEncoder().encode("a答é.");
  const parts = cutInParts(bytes);
  expect(parts.map(({ length }) => length)).toEqual([1, 1, 3, 1, 1]);
  expect(Buffer.concat(parts).toString()).toBe("a答é.");
  expect(cutInParts(new TextEncoder().encode("a"))).toHaveLength(1);
});

test.each(Object.keys(CRONS) as Zone[])("the %s cron fires when production says", (zone) => {
  const { expression: expr, timezone: tz } = CRONS[zone];
  for (let from = MIDNIGHT; from < MIDNIGHT + 26 * HOUR_MS; from += 7 * 60_000 + 1) {
    expect(nextFire(zone, from)).toBe(computeNextCronAtMs({ expr, tz }, from));
  }
});

describe("a workflow whose program", () => {
  const cases = [
    ["dies", "exited with code 137"],
    ["tears", "incomplete protocol message"],
    ["slow", "run-1 ended: succeeded"],
    ["split", "run-1 ended: succeeded"],
  ] as const;

  test.each(cases)(
    "%s ends with: %s",
    async (fault, end) => {
      expect(await traceOf({ plan: "agent" }, { "sandbox:sandbox": fault })).toContain(end);
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "ignores SIGTERM is killed when a user pauses the run, which goes on later",
    async () => {
      const decisions = { "sandbox:sandbox": "ignores SIGTERM", "hold:run-1": 3_000 };
      const trace = await traceOf({ plan: "nap" }, decisions);
      expect(trace).toContain("run-1 ended: succeeded");
    },
    CASE_TIMEOUT_MS,
  );
});

describe("an agent that", () => {
  test(
    "says nothing is interrupted, and one that keeps talking is not",
    async () => {
      const parameters = { plan: "retry", idleSeconds: 30 };
      const silent = await traceOf(parameters, { "silence:(agent(one))": "yes" });
      expect(silent).toContain("is idle for the engine");
      const talking = { "work:(agent(one))": 100_000, "output:(agent(one))": "steady" };
      expect(await traceOf(parameters, talking)).not.toContain("is idle for the engine");
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "ends without a receipt leaves a run that needs a person",
    async () => {
      const trace = await traceOf({ plan: "agent" }, { "agent:(agent(one))": "no receipt" });
      expect(trace).toContain("run-1 cannot resume");
    },
    CASE_TIMEOUT_MS,
  );
});
