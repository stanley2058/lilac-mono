import { expect, setDefaultTimeout, test } from "bun:test";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import type { Conduct } from "./models/model-conduct";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";

/** A case with a whole Core takes seconds on a busy machine. */
setDefaultTimeout(30_000);

const production = await loadProduction();
/** What the traces of these cases have to say, without the rest. */
const TOLD =
  /^\d+ (?:core#\d+ (?:crashes|(?:model reads|summary-\d+ is|model-\d+ is|\S+ hangs)(?! executed))|channel-1\/message-1\/tool-\d has|channel-1\/message-\d+ ended|chat has (?!.*\.\.\.))/u;

type Story = {
  readonly what: string;
  readonly conduct: Conduct;
  readonly messages?: number;
  readonly decisions: Decisions;
  readonly history: readonly string[];
};

async function play({ conduct, messages = 1, decisions }: Story): Promise<readonly string[]> {
  const scenario = scenarioNamed("core");
  const chooser = new RecordedChooser(decisions);
  const parameters = { ...scenario.exhaustive[0]!, messages, conduct };
  const run = await runCase({ scenario, production, parameters, chooser, sharedHost: true });
  expect(run.outcome).toEqual({ kind: "passed" });
  expect(Object.keys(decisions).filter((key) => !(key in run.decisions))).toEqual([]);
  // The other messages of every case follow.
  const next = run.trace.findIndex(
    (line) => line.includes("model reads") && line.includes(`message-${messages + 1} `),
  );
  return run.trace
    .slice(0, next)
    .filter((line) => TOLD.test(line))
    .map((line) => line.trim());
}

test.each<Story>([
  {
    what: "a run asks a refused model again",
    conduct: "failing",
    decisions: { "trouble:core#1>model-1": "rate limited" },
    history: [
      "0 core#1 model reads channel-1/message-1 and 0 tool results",
      "0 core#1 model-1 is rate limited",
      "11000 core#1 model reads channel-1/message-1 and 0 tool results",
      "11000 channel-1/message-1 ended: completed",
      "11000 chat has reply-1 in channel-1 for message-1",
    ],
  },
  {
    what: "a broken answer comes again as a whole",
    conduct: "failing",
    decisions: { "trouble:core#1>model-1": "broken", "breaks:core#1>model-1": 2 },
    history: [
      "0 core#1 model reads channel-1/message-1 and 0 tool results",
      "0 core#1 model-1 is broken",
      "2000 core#1 model reads channel-1/message-1 and 0 tool results",
      "2000 channel-1/message-1 ended: completed",
      "2000 chat has reply-1 in channel-1 for message-1",
    ],
  },
  {
    what: "a run ends when its provider refuses it for good",
    conduct: "failing",
    decisions: { "trouble:core#1>model-1": "unauthorized" },
    history: [
      "0 core#1 model reads channel-1/message-1 and 0 tool results",
      "0 core#1 model-1 is unauthorized",
      "0 channel-1/message-1 ended: failed",
      "0 chat has reply-1 in channel-1 for message-1",
    ],
  },
  {
    what: "a second model answers when the first one is overloaded for too long",
    conduct: "spare",
    decisions: {
      "trouble:core#1>model-1": "overloaded",
      "trouble:core#1>model-2": "overloaded",
      "trouble:core#1>model-3": "overloaded",
      "trouble:core#1>model-4": "overloaded",
    },
    history: [
      "0 core#1 model reads channel-1/message-1 and 0 tool results",
      "0 core#1 model-1 is overloaded",
      "2000 core#1 model reads channel-1/message-1 and 0 tool results",
      "2000 core#1 model-2 is overloaded",
      "6000 core#1 model reads channel-1/message-1 and 0 tool results",
      "6000 core#1 model-3 is overloaded",
      "14000 core#1 model reads channel-1/message-1 and 0 tool results",
      "14000 core#1 model-4 is overloaded",
      "14000 core#1 model reads channel-1/message-1 and 0 tool results",
      "14000 channel-1/message-1 ended: completed",
      "14000 chat has reply-1 in channel-1 for message-1",
    ],
  },
  {
    what: "a silent model is asked again",
    conduct: "slow",
    decisions: { "hang:core#1>model-1": "midway" },
    history: [
      "0 core#1 model reads channel-1/message-1 and 0 tool results",
      "0 core#1 model-1 hangs",
      "90000 chat has reply-1 in channel-1 for message-1",
      "92000 core#1 model reads channel-1/message-1 and 0 tool results",
      "92000 channel-1/message-1 ended: completed",
      "92250 chat has reply-2 in channel-1 for message-1",
      "92250 chat has no reply-1 any more",
    ],
  },
  {
    what: "a slow model is no silent one",
    conduct: "slow",
    decisions: {
      "time:core#1>model-1": 70_000,
      "pace:core#1>model-1/1": 80_000,
      "pace:core#1>model-1/2": 80_000,
    },
    history: [
      "0 core#1 model reads channel-1/message-1 and 0 tool results",
      "150040 chat has reply-1 in channel-1 for message-1",
      "230000 channel-1/message-1 ended: completed",
      "230040 chat has reply-2 in channel-1 for message-1",
      "230040 chat has no reply-1 any more",
    ],
  },
  {
    what: "tools run together, and one of them fails",
    conduct: "together",
    decisions: {
      "many:message-1": 3,
      "together:core#1>model-1": 3,
      "upset:core#1>channel-1/message-1/tool-2/1": "yes",
    },
    history: [
      "0 core#1 model reads channel-1/message-1 and 0 tool results",
      "0 channel-1/message-1/tool-1 has its effect",
      "0 channel-1/message-1/tool-2 has its effect",
      "0 channel-1/message-1/tool-3 has its effect",
      "0 core#1 model reads channel-1/message-1 and 3 tool results and 1 interrupted",
      "0 channel-1/message-1 ended: completed",
      "0 chat has reply-1 in channel-1 for message-1",
    ],
  },
  {
    what: "nobody gets an answer that a model does not give",
    conduct: "varied",
    decisions: { "speech:core#1>model-1": "silent" },
    history: [
      "0 core#1 model reads channel-1/message-1 and 0 tool results",
      "0 channel-1/message-1 ended: completed",
    ],
  },
  {
    what: "an empty answer is an error",
    conduct: "varied",
    decisions: { "speech:core#1>model-1": "nothing" },
    history: [
      "0 core#1 model reads channel-1/message-1 and 0 tool results",
      "0 channel-1/message-1 ended: failed",
      "0 chat has reply-1 in channel-1 for message-1",
    ],
  },
  {
    what: "an answer goes on after its limit",
    conduct: "varied",
    decisions: { "speech:core#1>model-1": "too long" },
    history: [
      "0 core#1 model reads channel-1/message-1 and 0 tool results",
      "0 core#1 summary-1 is for channel-1/message-1 channel-1/message-1",
      "0 core#1 model reads channel-1/message-1 and 0 tool results",
      "0 channel-1/message-1 ended: completed",
      "0 chat has reply-1 in channel-1 for message-1",
    ],
  },
  {
    what: "a summary stands for the work so far",
    conduct: "small",
    messages: 2,
    decisions: {
      "act:message-2": "reply-mention",
      "gap:message-2": 40_000,
      "many:message-1": 5,
      "many:message-2": 3,
    },
    history: [
      "0 core#1 model reads channel-1/message-1 and 0 tool results",
      "0 channel-1/message-1/tool-1 has its effect",
      "0 core#1 model reads channel-1/message-1 and 1 tool results",
      "0 channel-1/message-1/tool-2 has its effect",
      "0 core#1 model reads channel-1/message-1 and 2 tool results",
      "0 channel-1/message-1/tool-3 has its effect",
      "0 core#1 model reads channel-1/message-1 and 3 tool results",
      "0 channel-1/message-1/tool-4 has its effect",
      "0 core#1 model reads channel-1/message-1 and 4 tool results",
      "0 channel-1/message-1/tool-5 has its effect",
      "0 core#1 model reads channel-1/message-1 and 5 tool results",
      "0 channel-1/message-1 ended: completed",
      "0 chat has reply-1 in channel-1 for message-1",
      "40000 core#1 model reads channel-1/message-1 channel-1/message-2 and 5 tool results",
      "40000 core#1 model reads channel-1/message-1 channel-1/message-2 and 6 tool results",
      "40000 core#1 model reads channel-1/message-1 channel-1/message-2 and 7 tool results",
      "40000 core#1 summary-1 is for channel-1/message-1 channel-1/message-1 channel-1/message-2",
      "40000 core#1 model reads channel-1/message-1 channel-1/message-2 and 8 tool results",
      "40000 channel-1/message-2 ended: completed",
      "40000 chat has reply-2 in channel-1 for message-2",
    ],
  },
])("$what", async (story) => {
  expect(await play(story)).toEqual([...story.history]);
});
