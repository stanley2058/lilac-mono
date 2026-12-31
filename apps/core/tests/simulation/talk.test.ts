import { expect, setDefaultTimeout, test } from "bun:test";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";

setDefaultTimeout(30_000);

const production = await loadProduction();
const FACTS =
  /^(?:core#1 model reads|the workflow takes|core#1 routes|gate |guest cancels|channel-1\/message-21 ended)/u;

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

const FAILS = { "act:message-1": "plain", "gate:core#1>gate/channel-1/message-1": "error" };
const GATED = { talk: "none", gate: "on" };

test("a message that mentions the bot takes those with it for which the gate has failed", async () => {
  const facts = await play({ ...FAILS, "gap:message-2": 3_000 }, { ...GATED, messages: 2 });
  expect(facts.slice(0, 2)).toEqual([
    "gate errors channel-1/message-1",
    "core#1 model reads channel-1/message-1 channel-1/message-2 and 0 tool results",
  ]);
});

test("nobody answers a message when its gate fails until the router gives up", async () => {
  const again = [2, 3, 4, 5].map((n) => [`gate:core#1>gate/channel-1/message-1~${n}`, "error"]);
  const slow = { "thinks:core#1>gate/channel-1/message-1~5": 4_000 };
  const facts = await play({ ...FAILS, ...Object.fromEntries(again), ...slow }, GATED);
  expect(facts.slice(0, 6)).toEqual([
    ...Array(5).fill("gate errors channel-1/message-1"),
    "core#1 routes a batch: skip, active_batch_gate:error",
  ]);
});

test("nobody misses a message that is deleted before a new session can read it", async () => {
  const facts = await play(
    {
      "gateway:core#1<create(message-1)": "forgotten",
      "talk:talk-1": "delete",
      "gap:talk-1": 10,
    },
    { chat: "outages" },
  );
  expect(facts.filter((fact) => fact.includes("channel-1/message-1 "))).toEqual([]);
});

test("nobody misses a message that is deleted while the router waits for more", async () => {
  const facts = await play({
    "act:message-1": "plain",
    "talk:talk-1": "delete",
    "gap:talk-1": 200,
  });
  expect(facts.filter((fact) => fact.includes("channel-1/message-1 "))).toEqual([]);
});

test("nobody misses an answer that a guest cancels before Core knows that the chat shows it", async () => {
  const facts = await play(
    {
      "talk:talk-1": "cancel-any",
      "gap:talk-1": 10,
      "reply:core#1<discord/create(channel-1).response": 40,
    },
    { output: "preview", chat: "outages" },
  );
  expect(facts.slice(0, 2)).toEqual([
    "core#1 model reads channel-1/message-1 and 0 tool results",
    "guest cancels at reply-1",
  ]);
});

test("nobody misses an answer after Core has asked for the message again", async () => {
  const slow = [7, 8, 9, 10, 11].map((n) => [
    `send:core#1>discord/list(channel-1)~${n}.request`,
    61_000,
  ]);
  const facts = await play(
    {
      "act:message-1": "plain",
      "act:message-2": "plain",
      "gap:message-2": 200,
      "reply:core#1>model.request": 4_800,
      // The request that message-2 joins ends before it hears of it.
      "send:core#1>redis.append(discord:channel-1:message-1)~2": 30_001,
      ...Object.fromEntries(slow),
    },
    { talk: "none", mode: "direct", users: "anytime", messages: 2, chat: "outages" },
  );
  expect(facts.slice(0, 2)).toEqual([
    "core#1 model reads channel-1/message-1 and 0 tool results",
    "core#1 model reads channel-1/message-1 channel-1/message-2 channel-1/message-3 and 0 tool results",
  ]);
});
