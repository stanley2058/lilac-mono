import { expect, setDefaultTimeout, test } from "bun:test";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";

const production = await loadProduction();
const MESSAGE = "channel-1/message-1";
const READS = `model reads ${MESSAGE} and`;
const EFFECT = `${MESSAGE}/tool-1 has its effect`;
const TOOL_RUNS = `core#1>tool.${MESSAGE}/tool-1/1 executed`;

/** One request that uses a tool once. Returns the lines of the trace that match, in order. */
async function play(
  pattern: RegExp,
  { decisions, others }: { readonly decisions: Decisions; readonly others: object },
): Promise<readonly string[]> {
  const scenario = scenarioNamed("core");
  const chooser = new RecordedChooser({ "tools:message-1": 1, ...decisions });
  const parameters = { ...scenario.exhaustive[0]!, ...others };
  const run = await runCase({ scenario, production, parameters, chooser, sharedHost: true });
  expect(run.outcome).toEqual({ kind: "passed" });
  expect(Object.keys(decisions).filter((key) => !(key in run.decisions))).toEqual([]);
  return run.trace.map((line) => line.replace(/^\d+ /u, "").trim()).filter((l) => pattern.test(l));
}

const LIFE =
  /^core#[12] (?:ready|receives|exits|crashes|watchdog|model reads channel-1\/message-1 )|^channel-1\/message-1/u;

/** A case with a whole Core takes seconds on a busy machine. */
setDefaultTimeout(30_000);

test("a stop while a tool runs lets the run go on in the next life", async () => {
  const history = await play(LIFE, {
    others: { stops: "anytime" },
    decisions: { [`stop:core@${TOOL_RUNS}`]: 1_000, [`time:core#1>${MESSAGE}/tool-1/1`]: 20_000 },
  });
  expect(history).toEqual([
    "core#1 ready",
    `core#1 ${READS} 0 tool results`,
    EFFECT,
    "core#1 receives SIGTERM",
    "core#1 exits: with 0",
    "core#2 ready",
    `core#2 ${READS} 0 tool results and 1 interrupted`,
    EFFECT,
    `core#2 ${READS} 1 tool results and 1 interrupted`,
    `${MESSAGE} ended: completed`,
  ]);
});

const STARTS_ENGINE = "send:core#1>redis/20.xgroup-create(evt.workflow)";
/** A message waits for the gate when Redis goes away and Core stops. */
const HELD = {
  others: { redis: "outages", stops: "anytime", mode: "active", users: "anytime", gate: "on" },
  decisions: {
    "act:message-1": "plain",
    "gap:message-1": 200,
    "outage:core@core#1>redis/10.commit(evt.adapter 1798761600200-0) answered": 40_000,
    "stop:core@core#1/interval(250)~6": 1_000,
    "thinks:core#1>gate/channel-1/message-1": 4_000,
  },
};

test.each([
  ["", {}, ["core#1 ready"]],
  [" that interrupts the start", { [STARTS_ENGINE]: 61_000 }, []],
])(
  "a stop without Redis%s leaves the messages that the router holds to the next life",
  async (_, decisions, begun) => {
    const history = await play(LIFE, {
      ...HELD,
      decisions: { ...HELD.decisions, ...decisions },
    });
    expect(history.slice(0, begun.length + 4)).toEqual([
      ...begun,
      "core#1 receives SIGTERM",
      "core#1 exits: with 0",
      "core#2 ready",
      `core#2 ${READS} 0 tool results`,
    ]);
    expect(history).toContain(`${MESSAGE} ended: completed`);
  },
);

const ARRIVES = "core#1<gateway/1.create(message-2) arrives";

test.each([
  [
    "Redis does not hear of",
    {},
    {
      "gap:message-2": 40_000,
      "send:core#1>redis.xadd(evt.adapter)": 30_001,
      "unsent:core#1>redis.xadd(evt.adapter)": "unsent",
      "stop:core@core#1<gateway/1.create(message-1) arrives": 1_000,
    },
  ],
  [
    "Redis refuses",
    { redis: "outages" },
    {
      "gap:message-2": 40_000,
      [`outage:core@${ARRIVES}`]: 40_000,
      [`stop:core@${ARRIVES}`]: 1_000,
    },
  ],
  [
    "Redis does not hear of while Core starts",
    { redis: "outages", extra: "cards", workflow: "none", users: "anytime" },
    {
      "hurry:message-1@core#1 starting": 10,
      "gap:message-2": 40_000,
      "send:core#1>redis.register-subscription(evt.adapter:subscription-owner:uuid:uuid)~2": 61_000,
      "stop:core@core#1>redis/4.xread(evt.adapter)~9 answered": 29_400,
    },
  ],
])("a message is lost that %s until a stop has ended", async (_, others, decisions) => {
  const history = await play(/^core#1 (?:receives|exits|logs disconnecting)/u, {
    others: { stops: "anytime", messages: 2, ...others },
    decisions,
  });
  expect(history).toEqual([
    "core#1 receives SIGTERM",
    "core#1 logs disconnecting before every Discord event was published",
    "core#1 exits: with 0",
  ]);
});

test("a message that is older than the connection of Core stays unread, as its log says", async () => {
  const history = await play(
    /^core#1 logs connecting|^user writes message-1|^channel-1\/message-1 /u,
    {
      others: { users: "anytime" },
      decisions: { "cpu:core#1@core starts (1)": 900, "gap:message-1": 3_000 },
    },
  );
  expect(history).toEqual([
    "core#1 logs connecting, older Discord messages stay unread",
    "user writes message-1",
  ]);
});

test("a stop ends a Discord session also while it waits to connect again", async () => {
  const maintenance = "redis.maintain-subscription(evt.adapter:subscription-owner:uuid:uuid)~4";
  const history = await play(
    /^user writes message-2|^core#1 (?:receives|exits|logs Discord gateway)|^core#1>gateway\/\d+\.(?:connect|resume) /u,
    {
      others: { stops: "anytime", messages: 2 },
      decisions: {
        "gap:message-2": 40_000,
        // Redis keeps the stop busy, so that Core still runs when the pause of the session is over.
        [`send:core#1>${maintenance}`]: 29_999,
        "stop:core@core#1/interval(250)~293": 1_000,
        "gateway:core#1<create(message-2)": "dropped",
      },
    },
  );
  expect(history).toEqual([
    "core#1>gateway/1.connect arrives",
    "core#1 receives SIGTERM",
    "user writes message-2",
    "core#1 logs Discord gateway connection lost; reconnecting",
    "core#1 exits: with 0",
  ]);
});

test("nobody answers what the gate refuses while the router stops", async () => {
  const history = await play(/^gate |^core#1 (?:receives|routes|exits|model)/u, {
    others: { stops: "anytime", mode: "active", gate: "on", users: "anytime" },
    decisions: {
      "act:message-1": "plain",
      "gap:message-1": 200,
      "gate:core#1>gate/channel-1/message-1": "refuse",
      "stop:core@core#1/interval(250)~6": 1_000,
    },
  });
  expect(history).toEqual([
    "core#1 receives SIGTERM",
    "gate refuses channel-1/message-1",
    "core#1 routes a batch: skip, active_batch_gate:refuse",
    "core#1 exits: with 0",
  ]);
});

test("a signal before Core is ready ends its start in order", async () => {
  const history = await play(LIFE, {
    others: { stops: "anytime" },
    decisions: { "stop:core@core#1>redis/11.xgroup-create(cmd.request) executed": 1_000 },
  });
  expect(history).toEqual([
    "core#1 receives SIGTERM",
    "core#1 exits: with 0",
    "core#2 ready",
    `core#2 ${READS} 0 tool results`,
    EFFECT,
    `core#2 ${READS} 1 tool results`,
    `${MESSAGE} ended: completed`,
  ]);
});

test("the watchdog ends a Core that hears nothing of Redis", async () => {
  const history = await play(LIFE, {
    others: { watchdog: "on" },
    decisions: { [`stall:core@${TOOL_RUNS}`]: "<35000" },
  });
  expect(history).toContain("core#1 watchdog detected redis.ping");
  expect(history).toContain("core#1 exits: with 1");
  expect(history.at(-1)).toBe(`${MESSAGE} ended: completed`);
}, 30_000);

test("a stop does all its steps when the watchdog gives up on Core meanwhile", async () => {
  const history = await play(LIFE, {
    others: { watchdog: "on", stops: "anytime" },
    decisions: {
      [`stall:core@${TOOL_RUNS}`]: "<35000",
      "stop:core@core#1>redis/2.ping~3 executed": 1_000,
    },
  });
  expect(history.slice(-6)).toEqual([
    "core#1 receives SIGTERM",
    "core#1 watchdog detected redis.ping",
    "core#1 exits: with 0",
    "core#2 ready",
    `core#2 ${READS} 1 tool results`,
    `${MESSAGE} ended: completed`,
  ]);
});

test("settings change and days pass between two messages", async () => {
  const history = await play(/^settings change|^core#1 model reads|^everything/u, {
    others: { settings: "edited", messages: 2, clock: "days" },
    decisions: { [`settings:core@${TOOL_RUNS}`]: "model", "idle:message-2": 8 },
  });
  expect(history.slice(0, 5)).toEqual([
    `core#1 ${READS} 0 tool results`,
    'settings change: model to {"model":"openai/other-1","instruction":"","routing":"mention"}',
    `core#1 ${READS} 1 tool results`,
    "everything is suspended for 691200000 ms",
    "core#1 model reads channel-1/message-2 and 0 tool results",
  ]);
});

test("a gateway that refuses the first connection counts as a fault", async () => {
  const history = await play(LIFE, {
    others: {},
    decisions: { "net:core#1>gateway/1": "refused" },
  });
  expect(history).toContain(`${MESSAGE} ended: completed`);
});
