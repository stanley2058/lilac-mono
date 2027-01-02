import { expect, setDefaultTimeout, test } from "bun:test";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";

setDefaultTimeout(30_000);

const production = await loadProduction();
const scenario = scenarioNamed("native");
/** What the traces of these cases have to say, each with its second, without the rest. */
const TOLD =
  /^\d+ (?:core#\d+ (?:create|update|delete|run_now|run of|tells)|tab-1#1 (?:archives|deletes|rewinds|pause|resume)[^:]*$)/u;
const ONCE: Decisions = { "uses:ask-1/tool-1/1": "create" };
const EVERY: Decisions = { ...ONCE, "schedule:kind(schedule-1)": "every" };

type Story = {
  readonly what: string;
  readonly decisions: Decisions;
  readonly history: readonly string[];
};

// Each of these cases also passes the checks of the scenario, such as that the page shows what Core did.
test.each<Story>([
  {
    what: "a one-time schedule wakes its conversation once",
    decisions: ONCE,
    history: [
      "1 core#1 create schedule-1",
      "15 core#1 run of schedule-1 is accepted",
      "15 core#1 tells the model of schedule-1",
    ],
  },
  {
    what: "a schedule repeats, and keeps its notes, until its goal is met",
    decisions: { ...EVERY, "schedule:goal(schedule-1)": 3, "hears:run/3": "note" },
    history: [
      "1 core#1 create schedule-1",
      "65 core#1 run of schedule-1 is accepted",
      "65 core#1 tells the model of schedule-1",
      "65 core#1 update schedule-1",
      "125 core#1 run of schedule-1 is accepted",
      "125 core#1 tells the model of schedule-1",
      "185 core#1 run of schedule-1 is accepted",
      "185 core#1 tells the model of schedule-1",
      "185 core#1 delete schedule-1",
    ],
  },
  {
    what: "an expired schedule has one last run",
    decisions: {
      ...EVERY,
      "schedule:goal(schedule-1)": 3,
      "schedule:expires(schedule-1)": 140,
    },
    history: [
      "1 core#1 create schedule-1",
      "65 core#1 run of schedule-1 is accepted",
      "65 core#1 tells the model of schedule-1",
      "125 core#1 run of schedule-1 is accepted",
      "125 core#1 tells the model of schedule-1",
      "145 core#1 run of schedule-1 is accepted",
      "145 core#1 tells the model of schedule-1",
    ],
  },
  {
    what: "an undelivered run becomes the expiry notice before its next retry",
    decisions: {
      ...EVERY,
      "schedule:expires(schedule-1)": 140,
      "lookup:schedule-1.1": 40_000,
    },
    history: [
      "1 core#1 create schedule-1",
      "65 core#1 run of schedule-1 is unavailable",
      "70 core#1 run of schedule-1 is unavailable",
      "100 core#1 run of schedule-1 is unavailable",
      "145 core#1 run of schedule-1 is accepted",
      "145 core#1 tells the model of schedule-1",
    ],
  },
  {
    what: "a run is tried until its conversation can be reached",
    decisions: { ...ONCE, "lookup:schedule-1.1": 40_000 },
    history: [
      "1 core#1 create schedule-1",
      "15 core#1 run of schedule-1 is unavailable",
      "20 core#1 run of schedule-1 is unavailable",
      "50 core#1 run of schedule-1 is unavailable",
      "170 core#1 run of schedule-1 is accepted",
      "170 core#1 tells the model of schedule-1",
    ],
  },
  {
    what: "a run joins the work of its conversation",
    decisions: { ...ONCE, "time:core#1>model-2": 70_000 },
    history: [
      "1 core#1 create schedule-1",
      "15 core#1 run of schedule-1 is accepted",
      "71 core#1 tells the model of schedule-1",
    ],
  },
  {
    what: "a run that comes due while Core is down comes after the start",
    decisions: { ...ONCE, "crash:core@core#1/interval(5000)": 61_000 },
    history: [
      "1 core#1 create schedule-1",
      "66 core#2 run of schedule-1 is accepted",
      "66 core#2 tells the model of schedule-1",
    ],
  },
  {
    what: "a user starts a run on the page",
    decisions: { ...EVERY, "page:about(schedule-1)": "run" },
    history: [
      "1 core#1 create schedule-1",
      "4 core#1 run_now schedule-1",
      "5 core#1 run of schedule-1 is accepted",
      "5 core#1 tells the model of schedule-1",
      "5 core#1 delete schedule-1",
    ],
  },
  {
    what: "a schedule that a user pauses on the page does not run",
    decisions: { ...EVERY, "page:about(schedule-1)": "pause" },
    history: [
      "1 core#1 create schedule-1",
      "4 tab-1#1 pause schedule-1 on its page",
      "4 core#1 update schedule-1",
    ],
  },
  ...(["archives", "deletes"] as const).map((act) => ({
    what: `a schedule ends when somebody ${act} its conversation while a run waits`,
    decisions: {
      ...EVERY,
      "time:core#1>model-2": 70_000,
      "regret:about(schedule-1)~2": act,
      "quit:about(schedule-1)~2": 10,
    },
    history: [
      "1 core#1 create schedule-1",
      "65 core#1 run of schedule-1 is accepted",
      `65 tab-1#1 ${act} conversation 1`,
      // An archived conversation finishes its work, and the run has joined that.
      ...(act === "archives" ? ["71 core#1 tells the model of schedule-1"] : []),
    ],
  })),
  {
    what: "a schedule stays when a user takes back the message that made it",
    decisions: {
      ...EVERY,
      "schedule:goal(schedule-1)": 2,
      "regret:about(schedule-1)~2": "rewinds",
      "quit:about(schedule-1)~2": 0,
    },
    history: [
      "1 core#1 create schedule-1",
      "65 core#1 run of schedule-1 is accepted",
      "65 core#1 tells the model of schedule-1",
      "65 tab-1#1 rewinds to turn -2",
      "125 core#1 run of schedule-1 is accepted",
      "125 core#1 tells the model of schedule-1",
      "125 core#1 delete schedule-1",
    ],
  },
])("$what", async ({ decisions, history }) => {
  const parameters = { ...scenario.exhaustive[0]!, extra: "schedules" };
  const chooser = new RecordedChooser(decisions);
  const run = await runCase({ scenario, production, parameters, chooser, sharedHost: true });
  expect(run.outcome).toEqual({ kind: "passed" });
  expect(Object.keys(decisions).filter((key) => !(key in run.decisions))).toEqual([]);
  const told = run.trace.filter((line) => TOLD.test(line.trim()));
  expect(told.map((line) => line.trim().replace(/^(\d+)\d{3} /u, "$1 "))).toEqual([...history]);
});
