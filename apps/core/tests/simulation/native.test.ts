import { expect, setDefaultTimeout, test } from "bun:test";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";

setDefaultTimeout(30_000);

const production = await loadProduction();
const scenario = scenarioNamed("native");
const EFFECT = "ask-1/tool-1 has its effect";
const ENDED = "ask-1 uses the tool 1 times ended: completed";

/** A user of the web client asks for one use of the tool. Returns what happened to the message, in order. */
async function play(decisions: Decisions, others = {}): Promise<readonly string[]> {
  const chooser = new RecordedChooser({ "tools:ask-1": 1, ...decisions });
  const parameters = { ...scenario.exhaustive[0]!, ...others };
  const run = await runCase({ scenario, production, parameters, chooser, sharedHost: true });
  expect(run.outcome).toEqual({ kind: "passed" });
  expect(Object.keys(decisions).filter((key) => !(key in run.decisions))).toEqual([]);
  return run.trace
    .map((line) => line.replace(/^\d+ /u, "").trim())
    .filter((line) => /^(?:core#\d+ (?:model reads ask-1 and|crashes|exits)|ask-1)/u.test(line));
}

test("a prompt from the web client reaches the model, and its answer the page", async () => {
  expect(await play({})).toEqual([
    "core#1 model reads ask-1 and 0 tool results",
    EFFECT,
    "core#1 model reads ask-1 and 1 tool results",
    ENDED,
  ]);
});

test("a crash while a tool runs lets the next Core go on", async () => {
  const history = await play({ "crash:core@core#1>tool.ask-1/tool-1/1 executed": 1_000 });
  expect(history).toEqual([
    "core#1 model reads ask-1 and 0 tool results",
    EFFECT,
    "core#1 crashes",
    "core#2 model reads ask-1 and 0 tool results and 1 interrupted",
    EFFECT,
    "core#2 model reads ask-1 and 1 tool results and 1 interrupted",
    ENDED,
  ]);
});

test("a stop in order while the model writes ends after the answer", async () => {
  const history = await play(
    { "stop:core@core#1>model.request~2 executed": 1_000 },
    { stops: "anytime" },
  );
  expect(history.filter((line) => line.includes("model reads"))).toEqual([
    "core#1 model reads ask-1 and 0 tool results",
    "core#1 model reads ask-1 and 1 tool results",
  ]);
  expect(history).toContain("core#1 exits: with 0");
});
