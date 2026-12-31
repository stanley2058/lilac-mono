import { expect, setDefaultTimeout, test } from "bun:test";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";

setDefaultTimeout(30_000);

const production = await loadProduction();
const FACTS =
  /^(?:core#1 model reads|the workflow takes|core#1 routes|gate |channel-1\/message-21 ended)/u;

/** What Core makes of the acts of a lively chat until it ends for the first time. */
async function play(decisions: Decisions, others = {}): Promise<readonly string[]> {
  const scenario = scenarioNamed("core");
  const chooser = new RecordedChooser(decisions);
  const parameters = { ...scenario.exhaustive[0]!, mode: "active", talk: "lively", ...others };
  const run = await runCase({ scenario, production, parameters, chooser, sharedHost: true });
  expect(run.outcome).toEqual({ kind: "passed" });
  expect(Object.keys(decisions).filter((key) => !(key in run.decisions))).toEqual([]);
  const facts = run.trace.map((line) => line.replace(/^\d+ /u, "").trim());
  return facts.filter((line) => FACTS.test(line));
}

type Case = {
  readonly what: string;
  readonly decisions: Decisions;
  readonly others?: object;
  readonly first: string;
};

test.each<Case>([
  {
    what: "a prompt in a thread has what was said before Core started",
    decisions: { "history:chat": "3 last 5 every 1", "place:chat": "threads" },
    first:
      "core#1 model reads channel-1/message-101 channel-1/message-102 channel-1/message-103 channel-1/message-1 and 0 tool results",
  },
  {
    what: "a divider ends the context",
    decisions: {
      "history:chat": "3 last 5 every 1",
      "talk:talk-1": "divide",
      "gap:message-1": 3_000,
    },
    first: "core#1 model reads channel-1/message-1 and 0 tool results",
  },
  {
    what: "messages after a pause of some hours are not context",
    decisions: { "history:chat": "4 last 150 every 1" },
    first: "core#1 model reads channel-1/message-1 and 0 tool results",
  },
  {
    what: "a workflow takes the reply that it waits for, and the router does not",
    decisions: { "gap:message-1": 3_000 },
    others: { talk: "none", workflow: "reply" },
    first: "the workflow takes channel-1/message-1",
  },
  {
    what: "nobody answers what the gate refuses",
    decisions: {
      "act:message-1": "plain",
      "gate:core#1>gate/channel-1/message-1": "refuse",
    },
    others: { talk: "none", gate: "on" },
    first: "gate refuses channel-1/message-1",
  },
])("$what", async ({ decisions, others, first }) => {
  const facts = await play(decisions, others);
  expect(facts[0]).toBe(first);
});

test("a prompt has older messages as they are after an edit and a deletion", async () => {
  const facts = await play({
    "history:chat": "3 last 5 every 1",
    "talk:talk-1": "edit",
    "talk:talk-2": "delete",
    "which:talk-2": 1,
    "gap:message-1": 3_000,
  });
  expect(facts[0]).toBe(
    "core#1 model reads channel-1/message-101 channel-1/message-103 channel-1/message-1 and 0 tool results",
  );
});
