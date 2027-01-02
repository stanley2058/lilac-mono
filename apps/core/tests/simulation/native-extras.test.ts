import { expect, setDefaultTimeout, test } from "bun:test";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";

setDefaultTimeout(30_000);

const production = await loadProduction();
const scenario = scenarioNamed("native");
const COMPLETED = "ask-1 uses the tool 1 times ended: completed";
const WELL = "succeeded Workflow completed";
/** What the traces of these cases have to say, without the rest. */
const TOLD =
  /^(?:ask-1 uses|(?:child|run)-\d+ ended|core#\d+ tells|core#\d+>(?:tools\.\S+ for|runner\.terminate)|tab-1#1 (?:stops|archives))/u;

type Story = {
  readonly what: string;
  readonly extra: "tools" | "subagents" | "runs";
  readonly decisions: Decisions;
  readonly history: readonly string[];
};

// Each of these cases also passes the checks of the scenario, such as that the file is in the answer.
test.each<Story>([
  {
    what: "the agent sends a file",
    extra: "tools",
    decisions: { "tool:ask-1/tool-1": "attaches-a-file" },
    history: ["core#1>tools.attachment.add_files for ask-1/tool-1/1 arrives", COMPLETED],
  },
  {
    what: "the agent sends a message",
    extra: "tools",
    decisions: { "tool:ask-1/tool-1": "sends-a-message" },
    history: ["core#1>tools.surface.messages.send for ask-1/tool-1/1 arrives", COMPLETED],
  },
  {
    what: "a stop ends the job that the run has started",
    extra: "tools",
    decisions: { "tool:ask-1/tool-1": "starts-a-job", "regret:ask-1/tool-1/1": "stops" },
    history: [
      "tab-1#1 stops the run because of ask-1/tool-1/1",
      "core#1>runner.terminate 1 arrives",
      "core#1>runner.terminate 1~2 arrives",
      "ask-1 uses the tool 1 times ended: cancelled",
      "tab-1#1 stops the run because of ask-1/tool-1/1: done",
    ],
  },
  {
    what: "the archive of a conversation ends the service that it has left",
    extra: "tools",
    decisions: {
      "tool:ask-1/tool-1": "leaves-a-long-service",
      "regret:ask-1/tool-1/1": "archives",
    },
    history: [
      COMPLETED,
      "tab-1#1 archives conversation 1",
      "core#1>runner.terminate 1 arrives",
      "tab-1#1 archives conversation 1: done",
      "core#1>runner.terminate 1~2 arrives",
    ],
  },
  {
    what: "the agent hears of its child",
    extra: "subagents",
    decisions: { "uses:ask-1/tool-1/1": "deferred" },
    history: [`child-1 ended: ${WELL}`, "core#1 tells the model of child-1", COMPLETED],
  },
  {
    what: "users start workflows from a conversation",
    extra: "runs",
    decisions: { "plan:runs": "nap" },
    history: [COMPLETED, `run-11 ended: ${WELL}`, `run-12 ended: ${WELL}`],
  },
  {
    what: "a run that waits for a reply goes on without one",
    extra: "runs",
    decisions: { "plan:runs": "reply" },
    history: [`run-12 ended: ${WELL}`, `run-11 ended: ${WELL}`, COMPLETED],
  },
])("$what", async ({ extra, decisions, history }) => {
  const parameters = { ...scenario.exhaustive[0]!, extra };
  const chooser = new RecordedChooser(decisions);
  const run = await runCase({ scenario, production, parameters, chooser, sharedHost: true });
  expect(run.outcome).toEqual({ kind: "passed" });
  expect(Object.keys(decisions).filter((key) => !(key in run.decisions))).toEqual([]);
  const told = run.trace.map((line) => line.replace(/^\d+ /u, "").trim());
  expect(told.filter((line) => TOLD.test(line))).toEqual([...history]);
});
