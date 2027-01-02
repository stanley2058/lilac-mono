import { expect, setDefaultTimeout, test } from "bun:test";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase, type Parameters } from "./engine/run-case";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";

setDefaultTimeout(30_000);

const production = await loadProduction();
const scenario = scenarioNamed("surfaces");
/** What the traces of these cases have to say, without the rest. */
const TOLD =
  /^(?:owner has|relay |(?:ask-1|channel-1\/message-1\d*) .*ended|core#1 (?:orchestrate|context|schedule) \S+ (?:gives|fails)|chat has reply-\d in channel-1 for message-1)/u;
/** The result of a tool has IDs, of which the stories need none. */
const RESULT = /^core#1 (\w+) (\S+) gives .*?"(?:disposition|status|title)":"([^"]+)".*$/u;

type Story = {
  readonly what: string;
  readonly parameters?: Parameters;
  readonly decisions: Decisions;
  readonly history: readonly string[];
};

const LINKED = "owner has linked user";
const COMPLETED = "ask-1 uses the tool 1 times ended: completed";
const TOOL = "tool:ask-1/tool-1";
/** The run on Discord goes on for longer than the one in the web needs to reach it. */
const AT_WORK = { "time:core#1>model-1": 8_000 };

// Each of these cases also passes the checks of the scenario, such as that every answer stays on its surface.
test.each<Story>([
  {
    what: "a message from the web begins a run on Discord",
    decisions: { [TOOL]: "relays" },
    history: [
      LINKED,
      "channel-1/message-1 ended: completed",
      "chat has reply-1 in channel-1 for message-1",
      "relay channel-1/message-101 comes for user",
      "orchestrate ask-1/tool-1/3: started",
      COMPLETED,
      "channel-1/message-101 ended: completed",
      "chat has reply-2 in channel-1 for message-101",
    ],
  },
  {
    what: "a message from the web steers the run that is at work",
    decisions: { ...AT_WORK, "tools:message-1": 1, [TOOL]: "steers" },
    history: [
      LINKED,
      "relay channel-1/message-101 comes for user",
      "orchestrate ask-1/tool-1/3: steered",
      COMPLETED,
      "channel-1/message-1 ended: completed",
      "channel-1/message-101 ended: completed active-input-applied",
      "chat has reply-1 in channel-1 for message-101",
    ],
  },
  {
    what: "an agent of the web stops a run on Discord",
    decisions: { ...AT_WORK, [TOOL]: "stops-discord" },
    history: [
      LINKED,
      "orchestrate ask-1/tool-1/3: cancelled",
      "chat has reply-1 in channel-1 for message-1",
      "channel-1/message-1 ended: cancelled",
      COMPLETED,
    ],
  },
  {
    what: "nobody reaches Discord without an account",
    parameters: { links: "nobody" },
    decisions: { [TOOL]: "relays" },
    history: [
      "channel-1/message-1 ended: completed",
      "chat has reply-1 in channel-1 for message-1",
      "core#1 orchestrate ask-1/tool-1/3 fails This run cannot reach Discord threads; a native user reaches them only through a linked Discord account",
      COMPLETED,
    ],
  },
  {
    what: "nobody reaches Discord while the provider is down",
    parameters: { provider: "outages" },
    decisions: { [TOOL]: "relays", "link:core#1 accounts of owner": "fails" },
    history: [
      LINKED,
      "channel-1/message-1 ended: completed",
      "chat has reply-1 in channel-1 for message-1",
      "core#1 orchestrate ask-1/tool-1/3 fails The account provider is unavailable, so linked accounts are unknown; try again",
      COMPLETED,
    ],
  },
  {
    what: "a message that Discord does not answer for is in the chat once",
    parameters: { chat: "outages" },
    decisions: {
      [TOOL]: "relays",
      ...Object.fromEntries(
        [2, 3, 4, 5].map((n) => [`post:core#1>discord/create(channel-1)~${n}`, "reply-lost"]),
      ),
    },
    history: [
      LINKED,
      "channel-1/message-1 ended: completed",
      "chat has reply-1 in channel-1 for message-1",
      "relay channel-1/message-101 comes for user",
      "core#1 orchestrate ask-1/tool-1/3 fails Discord may have received the message. Check channel <id> before sending it again.",
      COMPLETED,
      "channel-1/message-101 ended: completed",
      "chat has reply-2 in channel-1 for message-101",
    ],
  },
  {
    what: "the run on Discord reads the conversation that has written to it",
    decisions: {
      [TOOL]: "relays",
      "tools:channel-1/message-101": 1,
      "tool:channel-1/message-101/tool-1": "reads-native",
    },
    history: [
      LINKED,
      "channel-1/message-1 ended: completed",
      "chat has reply-1 in channel-1 for message-1",
      "relay channel-1/message-101 comes for user",
      "orchestrate ask-1/tool-1/3: started",
      COMPLETED,
      "context channel-1/message-101/tool-1/5: Conversation 1",
      "channel-1/message-101 ended: completed",
      "chat has reply-2 in channel-1 for message-101",
    ],
  },
])("$what", async ({ parameters, decisions, history }) => {
  const chooser = new RecordedChooser(decisions);
  const run = await runCase({
    scenario,
    production,
    parameters: { ...scenario.exhaustive[0]!, ...parameters },
    chooser,
    sharedHost: true,
  });
  expect(run.outcome).toEqual({ kind: "passed" });
  expect(Object.keys(decisions).filter((key) => !(key in run.decisions))).toEqual([]);
  const told = run.trace
    .map((line) => line.replace(/^\d+ /u, "").trim())
    .filter((line) => TOLD.test(line));
  expect(
    told.map((line) =>
      line.replace(RESULT, "$1 $2: $3").replace(/Check channel \d+/u, "Check channel <id>"),
    ),
  ).toEqual([...history]);
});

test("the heartbeat sees what its owner has planned on both surfaces", async () => {
  const decisions = {
    [TOOL]: "plans-a-run",
    "tools:message-1": 1,
    "tool:channel-1/message-1/tool-1": "plans-a-run",
  };
  const run = await runCase({
    scenario,
    production,
    parameters: { ...scenario.exhaustive[0]!, heartbeat: "often" },
    chooser: new RecordedChooser(decisions),
    sharedHost: true,
  });
  expect(run.outcome).toEqual({ kind: "passed" });
  const look = run.trace.find((line) => line.includes("core#1 schedule look/schedules gives"));
  expect(look).toContain('"title":"ask-1/tool-1/5"');
});
