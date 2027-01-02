import { expect, setDefaultTimeout, test } from "bun:test";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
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
    expect(trace).toContain("chat has reply-1 in channel-1 for message-1");
    expect(trace).not.toContainEqual(expect.stringContaining(`${MESSAGE} ended:`));
    expect(trace).toContain("channel-1/message-2 ended: completed");
  },
);
