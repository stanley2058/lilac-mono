import { expect, setDefaultTimeout, test } from "bun:test";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";
import { core } from "./scenarios/core";

setDefaultTimeout(30_000);

const production = await loadProduction();
const USES = "uses:channel-1/message-1/tool-1/1";
/** The model call for the first run or for a child has begun. */
const WORK_BEGINS = "core@core#1>model.request~3 executed";
/** What the traces of these cases have to say, without the rest. */
const TOLD =
  /^\d+ (?:(?:run|child|trigger)-\S+ (?!exists|is queued)|the workflow|core#\d+ (?:crashes|tells|workflow\.)|channel-1\/message-1 ended)/u;

type Story = {
  readonly what: string;
  readonly extra: "runs" | "subagents";
  readonly decisions: Decisions;
  readonly history: readonly string[];
};

const ENDED = "channel-1/message-1 ended: completed";
const WELL = "succeeded Workflow completed";

test.each<Story>([
  {
    what: "one reply ends the waits of two runs",
    extra: "runs",
    decisions: { "plan:runs": "reply", "answer:wait-1": 2_000 },
    history: [
      `0 ${ENDED}`,
      "2030 the workflow takes channel-1/message-61",
      `2030 run-12 ended: ${WELL}`,
      `2030 run-11 ended: ${WELL}`,
    ],
  },
  {
    what: "a user cancels one of two runs that sleep",
    extra: "runs",
    decisions: { "plan:runs": "nap", "cancel:run-11": 300 },
    history: [
      `0 ${ENDED}`,
      "300 run-11 ended: cancelled Cancelled through workflow.run.cancel",
      "300 core#1 workflow.run.cancel(run-11): changed true",
      `12250 run-12 ended: ${WELL}`,
    ],
  },
  {
    what: "a paused run goes on when a user wants it",
    extra: "runs",
    decisions: { "plan:runs": "nap", "hold:run-11": 300 },
    history: [
      `0 ${ENDED}`,
      "300 run-11 is paused: Paused through workflow.run.pause",
      "300 core#1 workflow.run.pause(run-11): changed true",
      "1300 core#1 workflow.run.resume(run-11): changed true",
      `12250 run-12 ended: ${WELL}`,
      `12250 run-11 ended: ${WELL}`,
    ],
  },
  {
    what: "a time that passes while Core is down has its run afterwards",
    extra: "runs",
    decisions: { "starts:runs": "timestamp", [`crash:${WORK_BEGINS}`]: 61_000 },
    history: [
      `0 ${ENDED}`,
      "30 core#1 crashes",
      "61030 trigger-1 used up 00:00:20",
      `61060 run-11 ended: ${WELL}`,
      `61060 run-12 ended: ${WELL}`,
      `61060 trigger-1@1 ended: ${WELL}`,
    ],
  },
  {
    what: "an agent hears of its child",
    extra: "subagents",
    decisions: { "wants:message-1": 1, [USES]: "deferred" },
    history: [`30 child-1 ended: ${WELL}`, "280 core#1 tells the model of child-1", `280 ${ENDED}`],
  },
  {
    what: "a child goes on after a crash, and its parent hears of it",
    extra: "subagents",
    decisions: { "wants:message-1": 1, [USES]: "deferred", [`crash:${WORK_BEGINS}`]: 1_000 },
    history: [
      "30 core#1 crashes",
      `1060 child-1 ended: ${WELL}`,
      "1280 core#2 tells the model of child-1",
      `1280 ${ENDED}`,
    ],
  },
  {
    what: "a child ends with its parent",
    extra: "subagents",
    decisions: { "wants:message-1": 1, [USES]: "deferred", "quit:child-1": 10 },
    history: [
      "10 child-1 ended: cancelled parent request aborted",
      "10 channel-1/message-1 ended: cancelled",
    ],
  },
])("$what", async ({ extra, decisions, history }) => {
  const scenario = scenarioNamed("workers");
  const chooser = new RecordedChooser({ "gap:message-2": 40_000, ...decisions });
  const parameters = { ...core.exhaustive[0]!, messages: 2, extra };
  const run = await runCase({ scenario, production, parameters, chooser, sharedHost: true });
  expect(run.outcome).toEqual({ kind: "passed" });
  expect(Object.keys(decisions).filter((key) => !(key in run.decisions))).toEqual([]);
  expect(run.trace.filter((line) => TOLD.test(line)).map((line) => line.trim())).toEqual([
    ...history,
  ]);
});

test("a workflow start during shutdown waits for the next Core", async () => {
  const run = await runCase({
    scenario: scenarioNamed("workers"),
    production,
    parameters: { ...core.exhaustive[0]!, messages: 2, extra: "runs", stops: "anytime" },
    chooser: new RecordedChooser({
      "gap:message-2": 40_000,
      "gap:run-12": 200,
      "stop:core@core#1>model.request~2 executed": 1_000,
    }),
    sharedHost: true,
  });
  const events = run.trace.filter((line) =>
    /core#1 receives SIGTERM|user starts run-12|core#2 ready|run-12 exists|run-12 ended/u.test(
      line,
    ),
  );
  expect(events.map((line) => line.replace(/^\d+ /u, ""))).toEqual([
    "core#1 receives SIGTERM",
    "user starts run-12",
    "core#2 ready",
    "run-12 exists",
    `run-12 ended: ${WELL}`,
  ]);
  expect(run.outcome).toEqual({ kind: "passed" });
});
