import { expect, setDefaultTimeout, test } from "bun:test";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";

setDefaultTimeout(30_000);

const production = await loadProduction();
const MESSAGE = "channel-1/message-1";
const READS = `model reads ${MESSAGE} and`;
const EFFECT = `${MESSAGE}/tool-1 has its effect`;
const SHOWN = "chat has reply-1 in channel-1 for message-1";
const ANSWERED = [`${MESSAGE} ended: completed`, SHOWN];

/** One request that uses a tool once. Returns what happened to it, in order. */
async function play(decisions: Decisions, others = {}): Promise<readonly string[]> {
  const scenario = scenarioNamed("core");
  const chooser = new RecordedChooser({ "tools:message-1": 1, ...decisions });
  const parameters = { ...scenario.exhaustive[0]!, ...others };
  const run = await runCase({ scenario, production, parameters, chooser, sharedHost: true });
  expect(run.outcome).toEqual({ kind: "passed" });
  const unused = Object.keys(decisions).filter((key) => !(key in run.decisions));
  expect(unused).toEqual([]);
  return run.trace
    .map((line) => line.replace(/^\d+ /u, "").trim())
    .filter((line) =>
      /^core#\d+ (?:model reads channel-1\/message-1 |crashes)|^chat .*message-1$|^channel-1\/message-1/u.test(
        line,
      ),
    );
}

/** The same moments as in tests/stress/crash.stress.ts, where a real Core with a real Redis ends. */
test.each([
  {
    moment: "before its claim on the publication is confirmed",
    at: "redis.append(discord:channel-1:message-1) executed",
    before: [],
    after: [`core#2 ${READS} 0 tool results`, EFFECT, `core#2 ${READS} 1 tool results`],
  },
  {
    moment: "while the model has the request",
    at: "model.request executed",
    before: [`core#1 ${READS} 0 tool results`],
    after: [`core#2 ${READS} 0 tool results`, EFFECT, `core#2 ${READS} 1 tool results`],
  },
  {
    moment: "while a tool runs",
    at: `tool.${MESSAGE}/tool-1/1 executed`,
    before: [`core#1 ${READS} 0 tool results`, EFFECT],
    after: [
      `core#2 ${READS} 0 tool results and 1 interrupted`,
      EFFECT,
      `core#2 ${READS} 1 tool results and 1 interrupted`,
    ],
  },
  {
    moment: "after a tool has ended",
    at: "model.request~2 executed",
    before: [`core#1 ${READS} 0 tool results`, EFFECT, `core#1 ${READS} 1 tool results`],
    after: [`core#2 ${READS} 1 tool results`],
  },
])("a crash $moment", async ({ at, before, after }) => {
  const history = await play({ [`crash:core@core#1>${at}`]: 1_000 });
  expect(history).toEqual([...before, "core#1 crashes", ...after, ...ANSWERED]);
});

test("a crash while the answer is written does not ask the model again", async () => {
  const history = await play({
    "crash:core@core#1>discord/create(channel-1).request arrives": 1_000,
  });
  const reads = history.filter((line) => line.includes(READS));
  expect(reads).toEqual([`core#1 ${READS} 0 tool results`, `core#1 ${READS} 1 tool results`]);
});

test("a crash of a starting Core leaves the request to the next one", async () => {
  const history = await play({
    [`crash:core@core#1>tool.${MESSAGE}/tool-1/1 executed`]: 1_000,
    "crash:core@core#2>redis/11.xgroup-create(cmd.request) executed": 1_000,
  });
  expect(history.filter((line) => line.startsWith("core#2"))).toEqual(["core#2 crashes"]);
  expect(history).toContain(`core#3 ${READS} 1 tool results and 1 interrupted`);
});

type Conversation = {
  readonly what: string;
  readonly mode: string;
  readonly decisions: Decisions;
  readonly history: string[];
};

test.each<Conversation>([
  {
    what: "two messages in an active channel share a request",
    mode: "active",
    decisions: { "act:message-1": "plain", "act:message-2": "plain" },
    history: [
      "core#1 model reads channel-1/message-1 channel-1/message-2 and 0 tool results",
      EFFECT,
      "core#1 model reads channel-1/message-1 channel-1/message-2 and 1 tool results",
      "channel-1/message-1 channel-1/message-2 ended: completed",
    ],
  },
  {
    what: "a direct message joins the request that runs",
    mode: "direct",
    decisions: {
      "act:message-2": "plain",
      "gap:message-2": 200,
      "reply:core#1>model.request": 4_800,
    },
    history: [
      `core#1 ${READS} 0 tool results`,
      EFFECT,
      `core#1 ${READS} 1 tool results`,
      "core#1 model reads channel-1/message-1 channel-1/message-2 and 1 tool results",
      ...ANSWERED,
    ],
  },
  {
    what: "a user cancels the request that runs",
    mode: "mention",
    decisions: {
      "act:message-2": "cancel",
      "gap:message-2": 200,
      "reply:core#1>model.request": 4_800,
    },
    history: [`core#1 ${READS} 0 tool results`, SHOWN, `${MESSAGE} ended: cancelled`],
  },
])("$what", async ({ mode, decisions, history }) => {
  const played = await play(decisions, { mode, messages: 2 });
  expect(played.slice(0, history.length)).toEqual(history);
});
