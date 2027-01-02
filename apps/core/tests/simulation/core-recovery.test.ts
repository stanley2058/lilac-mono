import { expect, setDefaultTimeout, test } from "bun:test";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import { Simulation } from "./engine/simulation";
import type { ModelCall } from "./models/language-model";
import { expiredInput, expiredSince, RecoveryChecks } from "./scenarios/core/recovery-checks";
import type { CoreState, Request } from "./scenarios/core/state";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";

setDefaultTimeout(30_000);

const production = await loadProduction();
const scenario = scenarioNamed("core");
const FIRST_CALL = "core#1>model.request executed";
const MESSAGE = "channel-1/message-1";
const TOOL = `core#1>tool.${MESSAGE}/tool-1/1 executed`;
const HOUR_MS = 60 * 60_000;
const DAY_AWAY = 25 * HOUR_MS;

async function play(decisions: Decisions, settings = {}): Promise<readonly string[]> {
  const chooser = new RecordedChooser(decisions);
  const parameters = { ...scenario.exhaustive[0]!, ...settings };
  const run = await runCase({ scenario, production, parameters, chooser, sharedHost: true });
  expect(run.outcome).toEqual({ kind: "passed" });
  expect(run.decisions).toEqual(decisions);
  return run.trace.map((line) => line.replace(/^\d+ /u, "").trim());
}

test("the first resumed prompt warns of an effect even after a second crash", async () => {
  const trace = await play({
    "tools:message-1": 1,
    [`crash:core@${TOOL}`]: 1_000,
    "crash:core@core#2>redis/11.xgroup-create(cmd.request) executed": 1_000,
  });
  expect(trace).toContain(`core#3 learns of interrupted effect for ${MESSAGE}`);
  expect(trace).toContain(`${MESSAGE} ended: completed`);
  expect(trace).toContain("chat has reply-1 in channel-1 for message-1");
});

test("two interrupted effects need separate notices even at the same wall time", async () => {
  const trace = await play(
    {
      "tools:message-1": 1,
      // A minute elapses before the next effect, exactly offsetting the clock correction.
      [`jump:core@${TOOL}`]: -60_000,
      [`crash:core@${TOOL}`]: 26_000,
      "pause:core@core starts (2)": 31_000,
      "pause:core@core#2>redis/11.xgroup-create(cmd.request) executed": 2_000,
      "time:core#2>model-2": 1_000,
      [`crash:core@core#2>tool.${MESSAGE}/tool-1/2 executed`]: 1_000,
    },
    { clock: "jumps" },
  );
  expect(trace).toContain(`core#2 learns of interrupted effect for ${MESSAGE}`);
  expect(trace).toContain(`core#3 learns of interrupted effect for ${MESSAGE}`);
  expect(trace).toContain(`${MESSAGE} ended: completed`);
});

test("a live process tells the model how long the host slept while its tool ran", async () => {
  const trace = await play({ "tools:message-1": 1, [`sleep:core@${TOOL}`]: 2 * HOUR_MS });
  expect(trace).toContain(`core#1 learns of suspended turn for ${MESSAGE}`);
  expect(trace).toContain(`${MESSAGE} ended: completed`);
});

test("the next prompt accounts for clock gaps during both the model step and its tool", async () => {
  const trace = await play(
    {
      "tools:message-1": 1,
      [`jump:core@${FIRST_CALL}`]: HOUR_MS,
      [`jump:core@${TOOL}`]: 60_000,
    },
    { clock: "jumps" },
  );
  expect(trace).toContain(`core#1 learns of suspended turn for ${MESSAGE}`);
  expect(trace).toContain(`${MESSAGE} ended: completed`);
});

test("the first prompt reports only the gap after the delivery was accepted", async () => {
  const trace = await play(
    {
      "jump:core@core#1>redis.append(discord:channel-1:message-1) executed": HOUR_MS,
      "jump:core@core#1>redis.xadd(evt.request)~2 executed": 60_000,
    },
    { clock: "jumps" },
  );
  expect(trace).toContain(`core#1 learns of clock gap before first call for ${MESSAGE}`);
  expect(trace).toContain(`${MESSAGE} ended: completed`);
});

test("an accepted prompt learns of a suspension while waiting for the earlier turn", async () => {
  const trace = await play(
    {
      "time:core#1>model-1": 8_000,
      "gap:message-2": 10,
      "sleep:core@core#1>redis.xadd(evt.request)~3 executed": 2 * HOUR_MS,
    },
    { messages: 2 },
  );
  expect(trace).toContain("core#1 learns of clock gap before first call for channel-1/message-2");
  expect(trace).toContain("channel-1/message-2 ended: completed");
});

test("an answer already published before sleep does not expire as an open prompt", async () => {
  const trace = await play({
    "sleep:core@core#1>redis.publish-output(out.req.discord:channel-1:message-1)~3 executed":
      DAY_AWAY,
  });
  expect(trace).toContain(`${MESSAGE} ended: completed`);
  expect(trace.filter((line) => line.includes(`model reads ${MESSAGE} `))).toHaveLength(1);
});

test("a job result can bring the agent back after its answer was published", async () => {
  const trace = await play(
    {
      "wants:message-1": 1,
      "uses:channel-1/message-1/tool-1/1": "service",
      "job:runs(job-1)": 40_000,
      "crash:core@core#1>redis.publish-output(out.req.discord:channel-1:message-1)~5 executed": 1_000,
      "crash:core@core#2>model.request executed": 1_000,
    },
    { extra: "jobs" },
  );
  expect(trace).toContain("core#2 tells the model of job-1");
  expect(trace).toContain(`core#2 learns of resumed turn for ${MESSAGE}`);
  expect(trace).toContain("core#3 tells the model of job-1");
  expect(trace).toContain(`core#3 learns of resumed turn for ${MESSAGE}`);
  expect(trace).toContain(`${MESSAGE} ended: completed`);
});

test("a consumed clock notice stays out of the next request in the conversation", async () => {
  const trace = await play(
    {
      "tools:message-1": 1,
      [`sleep:core@${TOOL}`]: 2 * HOUR_MS,
      "gap:message-2": 3_000,
    },
    { messages: 2 },
  );
  expect(trace).toContain(`core#1 learns of suspended turn for ${MESSAGE}`);
  expect(trace).toContain("channel-1/message-2 ended: completed");
});

test("the notice stays through a retry and out of an unaffected conversation", async () => {
  const trace = await play(
    {
      [`crash:core@${FIRST_CALL}`]: 1_000,
      "trouble:core#2>model-2": "rate limited",
      "gap:message-2": 3_000,
    },
    { channels: 2, messages: 2, conduct: "failing" },
  );
  expect(trace).toContain("core#2 learns of resumed turn for channel-2/message-1");
  expect(trace).toContain("core#2 model-2 is rate limited");
  expect(trace).toContain("channel-2/message-1 ended: completed");
  expect(trace).toContain("channel-1/message-2 ended: completed");
});

test("the notice survives a crash while the model is summarizing the run", async () => {
  const trace = await play(
    {
      "act:message-2": "reply-mention",
      "gap:message-2": 40_000,
      "many:message-1": 5,
      "many:message-2": 3,
      "crash:core@core#1>model.request~10 executed": 1_000,
    },
    { messages: 2, conduct: "small" },
  );
  expect(trace).toContainEqual(expect.stringContaining("core#2 summary-2 is for"));
  expect(trace).toContain("core#2 learns of resumed turn for channel-1/message-2");
  expect(trace).toContain("channel-1/message-2 ended: completed");
});

test.each(["crash", "suspension"])(
  "after a %s lasting 25 hours, the agent learns of the ended turn on the next request",
  async (how) => {
    const trace = await play(
      {
        "tools:message-1": 1,
        [`sleep:core@${FIRST_CALL}`]: DAY_AWAY,
        ...(how === "crash" ? { [`crash:core@${FIRST_CALL}`]: 1_000 } : {}),
        "gap:message-2": 40_000,
      },
      { messages: 2 },
    );
    expect(trace).not.toContain(`${MESSAGE}/tool-1 has its effect`);
    expect(trace).toContain(`${MESSAGE} ended: failed interactive-expired`);
    expect(trace).toContainEqual(expect.stringContaining(`learns of ended turn for ${MESSAGE}`));
    expect(trace).toContain("channel-1/message-2 ended: completed");
  },
);

test("a queued prompt expires and the next turn learns of it across another crash", async () => {
  const trace = await play(
    {
      "sleep:core@core#1>redis.append(discord:channel-1:message-1) executed": DAY_AWAY,
      "gap:message-2": 40_000,
      "crash:core@core#1>redis.append(discord:channel-1:message-2) executed": 1_000,
    },
    { messages: 2 },
  );
  expect(trace).toContain(`${MESSAGE} ended: failed interactive-expired`);
  expect(trace).toContain(`core#2 learns of ended turn for ${MESSAGE}`);
  expect(trace).toContain("channel-1/message-2 ended: completed");
});

test.each([false, true])(
  "a deferred answer resumes the Discord prompt after 25 hours, restarted=%s",
  async (restarted) => {
    const waiting = "core#1>model.part~7 answered";
    const trace = await play(
      {
        "wants:message-1": 1,
        "uses:channel-1/message-1/tool-1/1": "deferred",
        "gap:answer(question-1.1)": 3_000,
        [`sleep:core@${waiting}`]: DAY_AWAY,
        ...(restarted ? { [`crash:core@${waiting}`]: 1_000 } : {}),
      },
      { extra: "questions" },
    );
    expect(
      trace.filter(
        (line) =>
          line === "question-1 is answered" || line.endsWith("tells the model of question-1"),
      ),
    ).toEqual([
      "question-1 is answered",
      `core#${restarted ? 2 : 1} tells the model of question-1`,
    ]);
    expect(trace).toContain(`${MESSAGE} ended: completed`);
  },
);

test("one outage expires a user prompt but leaves a future reminder on time", async () => {
  const trace = await play(
    {
      "wants:message-1": 1,
      "uses:channel-1/message-1/tool-1/1": "create",
      "schedule:after(schedule-1)": DAY_AWAY / 1000 + 45,
      "gap:message-2": 3_000,
      "sleep:core@core#1>redis.append(discord:channel-1:message-2) executed": DAY_AWAY,
      "gap:message-3": 3_000,
    },
    { messages: 3, extra: "schedules" },
  );
  expect(trace).toContain("channel-1/message-2 ended: failed interactive-expired");
  expect(trace).toContain("core#1 learns of ended turn for channel-1/message-2");
  expect(trace).toContain("channel-1/message-3 ended: completed");
  expect(trace.filter((line) => line.endsWith("tells the model of schedule-1"))).toEqual([
    "core#1 tells the model of schedule-1",
  ]);
});

test.each([25, 8 * 24])(
  "Discord reports a message held for %d hours before intake without creating a request",
  async (hours) => {
    const trace = await play({
      "sleep:core@core#1>redis.xadd(evt.adapter) executed": hours * HOUR_MS,
    });
    expect(trace.filter((line) => line.endsWith(" in channel-1 for message-1"))).toEqual([
      "chat has reply-1 in channel-1 for message-1",
    ]);
    const expiry = "chat reports message-1 is at least 24 hours old and asks for it again";
    expect(trace.filter((line) => line === expiry)).toHaveLength(1);
    expect(trace).not.toContainEqual(expect.stringContaining(`${MESSAGE} ended:`));
    expect(trace).toContain("channel-1/message-2 ended: completed");
  },
);

const DAY = 24 * HOUR_MS;
const MARKER = '<LILAC_GENERATED:v1>\n{"kind":"restart_notice","id":"disruption:expired:first"}';
const EXPIRED =
  "Core downtime. Request first expired and was interrupted. Last confirmed progress was at 2027-01-01T00:00:00.000Z. Verify outstanding effects.";

function noticeReader() {
  const calls: ModelCall[] = [];
  const turn = (id: string) =>
    ({ id, requestId: id, channel: "chat", queue: "prompt", inputs: [id] }) as unknown as Request;
  const requests = new Map(["first", "reader", "later"].map((id) => [id, turn(id)]));
  const state = {
    simulation: {
      wallOf: () => Date.parse("2027-01-03T00:00:00.000Z"),
      clockReading: () => ({ offset: 0, rewound: 0 }),
      violation: ({ operation }: { operation: string }) => {
        throw new Error(operation);
      },
    },
    named: (text: string) => text,
    model: { calls, tools: [] },
    requests,
  } as unknown as CoreState;
  const observer = new RecoveryChecks(state);
  observer.expired({ ...turn("first"), outcome: { kind: "failed", code: "interactive-expired" } });
  const generation = { note() {} };
  const next = { note() {} };
  let setup = {};
  return (
    deliveryId: string,
    texts: string[],
    {
      finishedStep = false,
      historyTexts = 0,
      restarted = false,
      newAttempt = false,
    }: {
      finishedStep?: boolean;
      historyTexts?: number;
      restarted?: boolean;
      newAttempt?: boolean;
    } = {},
  ) => {
    if (newAttempt) setup = {};
    calls.push({
      setup,
      generation: restarted ? next : generation,
      deliveryId,
      texts,
      historyTexts,
      finishedStep,
      complete: true,
      results: [],
    } as unknown as ModelCall);
    observer.check();
  };
}

test.each([false, true])(
  "a failed first reader cannot lose an expired turn, restarted=%s",
  (restarted) => {
    const read = noticeReader();
    read("reader", [MARKER, EXPIRED]);
    expect(() => read("later", [], { restarted })).toThrow("retry");
  },
);

test("a second reader can finish the interrupted step after a restart", () => {
  const read = noticeReader();
  read("reader", [MARKER, EXPIRED]);
  read("later", [MARKER, EXPIRED], { finishedStep: true, restarted: true });
  read("later", [MARKER, EXPIRED, "new input"], {
    finishedStep: true,
    historyTexts: 2,
    restarted: true,
  });
});

test("a completed step leaves the notice in history but cannot present it again", () => {
  const read = noticeReader();
  read("reader", [MARKER, EXPIRED], { finishedStep: true });
  read("later", [MARKER, EXPIRED, "new request"], { finishedStep: true, historyTexts: 2 });
  expect(() => read("later", ["new request", MARKER, EXPIRED])).toThrow("repeated notice");
});

function restoredReader() {
  const read = noticeReader();
  read("reader", [MARKER, EXPIRED], { finishedStep: true });
  read("reader", [MARKER, EXPIRED], { finishedStep: true, historyTexts: 2 });
  return (texts: string[], newAttempt = false) =>
    read("reader", texts, { restarted: true, newAttempt });
}

test("restoring a checkpoint before the assistant reply keeps the original prefix in history", () => {
  const read = restoredReader();
  const restart = MARKER.replace("disruption:expired:first", "restart:another");
  const notice =
    "Core downtime interrupted request reader again. Last confirmed progress was at 2027-01-02T00:00:00.000Z. Verify the result.";
  read([MARKER, EXPIRED, restart, notice]);
  read([MARKER, EXPIRED, restart, notice]);
});

test.each([false, true])(
  "a new attempt can restore the completed step's full input, restarted=%s",
  (restarted) => {
    const read = noticeReader();
    const history = Array.from({ length: 26 }, (_, index) => `message ${index}`);
    const previous = [...history, MARKER, EXPIRED, "reader input"];
    read("reader", previous, { finishedStep: true, historyTexts: history.length });
    const restart = MARKER.replace("disruption:expired:first", "restart:another");
    const notice =
      "Core downtime interrupted request reader again. Last confirmed progress was at 2027-01-02T00:00:00.000Z. Verify the result.";
    const restored = [...previous, restart, notice];
    read("reader", restored, { historyTexts: history.length, restarted, newAttempt: true });
    expect(() =>
      read("reader", [...restored, MARKER, EXPIRED], { historyTexts: history.length, restarted }),
    ).toThrow("repeated notice");
  },
);

test("a new attempt in the same process reissues its own marker while preserving the unread facts", () => {
  const read = restoredReader();
  const marker = MARKER.replace("disruption:expired:first", "restart:one");
  const next = marker.replace("restart:one", "restart:two");
  const fact =
    "Core downtime interrupted request reader again. Last confirmed progress was at 2027-01-02T00:00:00.000Z. Verify the result.";
  read([MARKER, EXPIRED, marker, fact]);
  read([MARKER, EXPIRED, next, fact], true);
  read([MARKER, EXPIRED, next, fact]);
  expect(() => read([MARKER, EXPIRED, next, "Core downtime"], true)).toThrow("retry");
});

test("an inherited prefix cannot replace the new restart notice", () => {
  const read = restoredReader();
  expect(() => read([MARKER, EXPIRED])).toThrow("resumed turn");
});

test("a notice moved after new input is a repeat, even on restart", () => {
  const read = restoredReader();
  expect(() => read(["new input", MARKER, EXPIRED])).toThrow("repeated notice");
});

test("a new marker cannot announce the same expired request again", () => {
  const read = noticeReader();
  read("reader", [MARKER, EXPIRED], { finishedStep: true });
  expect(() => read("later", [MARKER.replace("expired:first", "expired:second"), EXPIRED])).toThrow(
    "repeated notice",
  );
});

test("a day since intake still permits another step after confirmed progress", async () => {
  const exchanges = ["request", "part", "part~2", "request~2", "part~3", "part~4"];
  const trace = await play({
    "tools:message-1": 2,
    ...Object.fromEntries(
      exchanges.flatMap((exchange) =>
        ["executed", "answered"].map((event) => [
          `sleep:core@core#1>model.${exchange} ${event}`,
          2 * HOUR_MS,
        ]),
      ),
    ),
  });
  expect(trace).toContain(`core#1 model reads ${MESSAGE} and 2 tool results`);
  expect(trace).toContain(`${MESSAGE} ended: completed`);
});

test("a result reaching Core at the deadline cannot extend it", () => {
  expect(expiredSince(0, [DAY - 1], DAY + 1)).toBe(false);
  expect(expiredSince(0, [DAY], DAY + 1)).toBe(true);
});

test("only a matching deferred Discord answer restarts the prompt deadline", () => {
  const request = {
    id: "owner",
    requestId: "ask",
    queue: "prompt",
    inputs: [MESSAGE],
  } as unknown as Request;
  const resolution = {
    deliveryId: request.id,
    requestId: request.requestId,
    mode: "deferred",
    messageId: "card",
    state: "answered",
    createdAt: 1,
    updatedAt: DAY_AWAY,
  };
  const expired = (changes: Partial<typeof resolution>, now = DAY_AWAY, confirmed = [1]) =>
    expiredInput(
      {
        simulation: { wallOf: () => now },
        cancelled: new Map(),
        messages: new Map([[MESSAGE, { name: MESSAGE, sentAt: 0 }]]),
        model: { confirmed: new Map([[request.id, confirmed]]) },
        outputsOf: () => [],
        named: String,
        questionRows: () => [{ ...resolution, ...changes }],
      } as unknown as CoreState,
      request,
    );
  expect(expired({})).toBe(false);
  expect(expired({}, DAY_AWAY + DAY - 1)).toBe(false);
  expect(expired({}, DAY_AWAY + DAY)).toBe(true);
  expect(expired({ state: "cancelled" })).toBe(true);
  expect(expired({ deliveryId: "other" })).toBe(true);
  expect(expired({ requestId: "other" })).toBe(true);
  expect(expired({ state: "pending" })).toBe(true);
  expect(expired({ state: "interrupted" })).toBe(true);
  expect(expired({ mode: "sync" })).toBe(true);
  expect(expired({ createdAt: DAY_AWAY })).toBe(true);
  expect(expired({}, DAY_AWAY + DAY, [1, DAY_AWAY + 1])).toBe(false);
  expect(expired({}, DAY_AWAY + DAY, [1, DAY_AWAY + DAY])).toBe(true);
});

test("a Core clock jump closes the Discord prompt window at the last progress deadline", () => {
  const simulation = new Simulation(new RecordedChooser({}), {
    events: 100,
    eventsPerInstant: 100,
    virtualMs: 60_000,
  });
  const request = { id: "reader", queue: "prompt", inputs: [MESSAGE] } as unknown as Request;
  const state = {
    simulation,
    cancelled: new Map(),
    messages: new Map([[MESSAGE, { name: MESSAGE, sentAt: simulation.wallNow }]]),
    model: { confirmed: new Map([[request.id, [simulation.wallOf("core") + 60_000]]]) },
    outputsOf: () => [],
  } as unknown as CoreState;
  simulation.suspend(DAY);
  simulation.setClock("core", 59_999);
  expect(expiredInput(state, request)).toBe(false);
  simulation.setClock("core", 1);
  expect(expiredInput(state, request)).toBe(true);
  request.terminalAt = simulation.wallOf("core");
  simulation.setClock("core", -60_000);
  expect(expiredInput(state, request)).toBe(true);
});
