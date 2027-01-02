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

test(
  "a pause interrupted by shutdown is retried before a later resume",
  async () => {
    const trace = await traceOf(
      { plan: "reply", shutdown: "stop" },
      {
        "hold:run-1": 3_000,
        "answer:run-1": 10,
        "stall:core@core#1>redis/7.begin-fresh(evt.workflow 1798761600000-1) answered": "<65000",
      },
    );
    expect(trace).toContain("core#2 workflow.run.pause(run-1): changed false");
    expect(trace).toContain("core#2 workflow.run.resume(run-1): changed true");
    expect(trace).toContain("run-1 ended: succeeded");
  },
  CASE_TIMEOUT_MS,
);

test(
  "after a clock rollback the final probe waits for the sleeping runs to release capacity",
  async () => {
    const trace = await traceOf(
      { plan: "nap", maxActive: 2, runs: 2 },
      { "clock:core@core#1/interval(250)~4": -HOUR_MS },
    );
    expect(trace).toContain("the clock of core jumps by -3600000 ms");
    expect(trace).toContain("run-8 ended: succeeded");
    expect(trace).toContain("run-9 ended: succeeded");
  },
  CASE_TIMEOUT_MS,
);

test.each([
  ["step", 2],
  ["run", 3],
] as const)(
  "an expired %s upload releases its workflow slot without another execution",
  async (_, upload) => {
    const trace = await traceOf(
      { plan: "large", maxActive: 1 },
      {
        [`blob:core#1!blobs.startStagedUpload~${upload}`]: "slow/40000",
        "suspend:core@core#1/interval(250)~8": 25 * HOUR_MS,
      },
    );
    expect(trace).toContain("run-1 ended: failed Workflow artifact upload expired");
    expect(trace).toContain("run-9 ended: succeeded");
  },
  CASE_TIMEOUT_MS,
);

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
