import { expect, setDefaultTimeout, test } from "bun:test";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import { RESTRICTED_STEPS } from "./models/tools/restricted-plan";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";

setDefaultTimeout(30_000);

const production = await loadProduction();
const scenario = scenarioNamed("native");
const FIRST = "tool:ask-1/tool-1 restricted";

/** Plays messages that need one tool each. Returns what the model read of its tools. */
async function play(input: {
  readonly safety: string;
  readonly decisions: Decisions;
  readonly actions?: number;
}): Promise<readonly string[]> {
  const { safety, decisions, actions = 1 } = input;
  const parameters = { ...scenario.exhaustive[0]!, extra: "tools", safety, actions };
  const chooser = new RecordedChooser(decisions);
  const run = await runCase({ scenario, production, parameters, chooser, sharedHost: true });
  expect(run.outcome).toEqual({ kind: "passed" });
  expect(Object.keys(decisions).filter((key) => !(key in run.decisions))).toEqual([]);
  return run.trace
    .filter((line) => / (?:gives|fails) /u.test(line))
    .map((line) => line.trim().replace(/^\d+ /u, ""));
}

/** Without the first, which the model does when nothing else is chosen. */
const KINDS = [...new Set(RESTRICTED_STEPS.map(String))].slice(1);

test.each(KINDS)("the checks of a restricted conversation take %s for correct", async (kind) => {
  await play({ safety: "restricted", decisions: { [FIRST]: kind } });
});

test("the private directory of a conversation outlives its runs", async () => {
  const lines = await play({
    safety: "restricted",
    actions: 2,
    decisions: {
      [FIRST]: "keeps-a-private-note",
      "tool:ask-2/tool-1 restricted": "keeps-a-private-note",
    },
  });
  expect(lines.at(-1)).toContain(String.raw`"stdout":"ask-1/tool-1/1\nask-2/tool-1/3\n"`);
});

test("the conversation of a restricted guest has one of the owner beside it", async () => {
  const lines = await play({
    safety: "mixed",
    actions: 3,
    decisions: {
      [FIRST]: "calls-absent-tools",
      "what:action-2": "open",
      "tool:ask-3/tool-1": "searches",
    },
  });
  const greps = lines.filter((line) => line.includes(" grep "));
  expect(greps.find((line) => line.includes("ask-1/"))).toContain("AI_NoSuchToolError");
  expect(greps.find((line) => line.includes("ask-3/"))).toContain("gives");
});

test("a run stays restricted over a restart, although its guest is trusted by then", async () => {
  const lines = await play({
    safety: "changes",
    decisions: {
      [FIRST]: "runs-slow",
      "safety:after(ask-1)": "safety",
      "quit:safety(ask-1)": 0,
      "crash:core@core#1/interval(500)~7": 1000,
    },
  });
  expect(lines[0]).toStartWith("core#2 bash ask-1/tool-1/1 fails This tool call was interrupted");
  expect(lines[1]).toStartWith("core#2 bash ask-1/tool-1/2 gives");
});
