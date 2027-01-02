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

/** What happened to the first message of the web client, in order. */
async function play(decisions: Decisions, others = {}, tools = 1): Promise<readonly string[]> {
  const chooser = new RecordedChooser({ "tools:ask-1": tools, ...decisions });
  const parameters = { ...scenario.exhaustive[0]!, ...others };
  const run = await runCase({ scenario, production, parameters, chooser, sharedHost: true });
  expect(run.outcome).toEqual({ kind: "passed" });
  expect(Object.keys(decisions).filter((key) => !(key in run.decisions))).toEqual([]);
  return run.trace
    .map((line) => line.replace(/^\d+ /u, "").trim())
    .filter((line) =>
      /^(?:core#\d+ (?:model reads ask-1 and|learns of (?:suspended|ended) turn|crashes|exits)|ask-1)/u.test(
        line,
      ),
    );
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

test.each([
  { model: 0, tool: 3_600_000 },
  { model: -60_000, tool: 3_600_000 },
  { model: 3_600_000, tool: -60_000 },
])(
  "the native agent sees the forward gap with model shift $model and tool shift $tool",
  async ({ model, tool }) => {
    const history = await play(
      {
        ...(model ? { "jump:core@core#1>model.request executed": model } : {}),
        "jump:core@core#1>tool.ask-1/tool-1/1 executed": tool,
      },
      { clock: "jumps" },
    );
    expect(history).toContain("core#1 learns of suspended turn for ask-1");
    expect(history).toContain(ENDED);
  },
);

test("a provider retry sees the clock gap since the failed attempt", async () => {
  const history = await play(
    {
      "trouble:core#1>model-1": "overloaded",
      "jump:core@core#1>model.request executed": 60_000,
    },
    { conduct: "failing", clock: "jumps" },
  );
  expect(history).toContain("core#1 learns of suspended turn for ask-1");
});

test("a provider retry after a day without progress expires before a second attempt", async () => {
  const history = await play(
    {
      "trouble:core#1>model-1": "overloaded",
      "suspend:core@core#1>model.request executed": 25 * 3_600_000,
    },
    { conduct: "failing" },
    0,
  );
  expect(history).toEqual([
    "core#1 model reads ask-1 and 0 tool results",
    "ask-1 ended: failed interactive-expired",
    "core#1 learns of ended turn for ask-1",
  ]);
});

test("a day without progress after a confirmed tool ends the turn before retrying", async () => {
  const history = await play(
    {
      "time:core#1>ask-1/tool-1/1": 1_000,
      "trouble:core#1>model-2": "overloaded",
      "suspend:core@core#1>model.request~2 executed": 25 * 3_600_000,
    },
    { conduct: "failing" },
  );
  expect(history).toEqual([
    "core#1 model reads ask-1 and 0 tool results",
    EFFECT,
    "core#1 model reads ask-1 and 1 tool results",
    "ask-1 uses the tool 1 times ended: failed interactive-expired",
    "core#1 learns of ended turn for ask-1",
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

test("an intake failure ends after Redis accepted the request but SQLite could not record its cursor", async () => {
  const history = await play({
    "sqlite:core#1!request-delivery.db UPDATE request_delivery_records": "full/60000",
  });
  expect(history).toEqual(["ask-1 uses the tool 1 times ended: failed intake-failed"]);
});
