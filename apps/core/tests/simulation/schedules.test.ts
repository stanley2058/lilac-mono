import { expect, setDefaultTimeout, test } from "bun:test";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import type { ScheduleRow } from "./models/schedule-rows";
import type { RunAttempt } from "./models/schedules";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";
import { mayGiveUp, nextTryAfter } from "./scenarios/core/schedule-checks";
import { changedNote } from "./scenarios/core/schedule-tool-checks";

setDefaultTimeout(30_000);

const production = await loadProduction();
const CREATE = { "wants:message-1": 1, "uses:channel-1/message-1/tool-1/1": "create" };
const EVERY_MINUTE = { ...CREATE, "schedule:kind(schedule-1)": "every" };
const DUE = ["hands over a run of schedule-1: due", "run of schedule-1 is accepted"];
const TOLD = "tells the model of schedule-1";
/** What the traces of these cases have to say, without the rest. */
const STORY =
  /^\d+ core#\d+ (?:crashes|hands over|run of|tells|check |(?:create|update|delete|run_now) )/u;

type Story = {
  readonly what: string;
  readonly decisions: Decisions;
  readonly heartbeat?: "off" | "yearly";
  /** Each moment, with what happens then. */
  readonly history: readonly (readonly [at: string, ...lines: string[]])[];
};

/** Plays a request that makes a schedule, and another request 40 s later. */
async function play({ decisions, heartbeat = "off" }: Story): Promise<readonly string[]> {
  const scenario = scenarioNamed("core");
  const chooser = new RecordedChooser({ "gap:message-2": 40_000, ...decisions });
  const parameters = { ...scenario.exhaustive[0]!, messages: 2, extra: "schedules", heartbeat };
  const run = await runCase({ scenario, production, parameters, chooser, sharedHost: true });
  expect(run.outcome).toEqual({ kind: "passed" });
  expect(Object.keys(decisions).filter((key) => !(key in run.decisions))).toEqual([]);
  return run.trace.filter((line) => STORY.test(line)).map((line) => line.trim());
}

test.each<Story>([
  {
    what: "a one-time schedule runs once",
    decisions: CREATE,
    history: [
      ["0 core#1", "create schedule-1"],
      ["10000 core#1", ...DUE, TOLD],
    ],
  },
  {
    what: "a reminder first seen after a week leaves a durable missed-run notice",
    decisions: {
      ...CREATE,
      "sleep:core@core#1/interval(5000)": 8 * 24 * 60 * 60_000,
    },
    history: [["0 core#1", "create schedule-1"]],
  },
  {
    what: "an unconfirmed reminder that expires during sleep leaves a durable notice",
    decisions: {
      ...CREATE,
      "lookup:schedule-1.1": 40_000,
      "sleep:core@core#1/interval(5000)~3": 8 * 24 * 60 * 60_000,
    },
    history: [
      ["0 core#1", "create schedule-1"],
      [
        "10000 core#1",
        DUE[0]!,
        "run of schedule-1 is failed: Discord does not tell where the conversation is",
      ],
      [
        "15000 core#1",
        DUE[0]!,
        "run of schedule-1 is failed: Discord does not tell where the conversation is",
      ],
    ],
  },
  {
    what: "a run has the note as the run before has left it",
    decisions: {
      ...EVERY_MINUTE,
      "schedule:goal(schedule-1)": 3,
      "hears:run/4": "note",
      "hears:run/6": "skip_reply",
    },
    history: [
      ["0 core#1", "create schedule-1"],
      ["60000 core#1", ...DUE, TOLD, "update schedule-1"],
      ["120000 core#1", ...DUE, TOLD],
      ["180000 core#1", ...DUE, TOLD, "delete schedule-1"],
    ],
  },
  {
    what: "a run joins the request that is at work",
    decisions: { ...EVERY_MINUTE, "time:core#1>model-3": 70_000 },
    history: [
      ["0 core#1", "create schedule-1"],
      ["60000 core#1", ...DUE],
      ["110000 core#1", TOLD, "delete schedule-1"],
    ],
  },
  {
    what: "a run whose target just ended gets its own request while it is still due",
    decisions: {
      ...EVERY_MINUTE,
      "schedule:expires(schedule-1)": 140,
      "time:core#1>model-3": 20_000,
    },
    history: [
      ["0 core#1", "create schedule-1"],
      ["60000 core#1", ...DUE, TOLD, "delete schedule-1"],
    ],
  },
  {
    what: "a run that expires during handoff leaves a notice and only the expiry reaches the model",
    decisions: {
      ...EVERY_MINUTE,
      "schedule:expires(schedule-1)": 140,
      "time:core#1>model-3": 20_000,
      "pause:core@core#1>redis/18.commit(cmd.request 1798761660000-0) executed": 300_000,
      "time:core#1>model-4": 70_000,
    },
    history: [
      ["0 core#1", "create schedule-1"],
      ["60000 core#1", ...DUE],
      [
        "360000 core#1",
        "hands over a run of schedule-1: expired",
        "run of schedule-1 is accepted",
        TOLD,
      ],
    ],
  },
  {
    what: "one run makes up for all that Core has missed",
    decisions: {
      ...EVERY_MINUTE,
      "schedule:goal(schedule-1)": 2,
      "pause:core@core#1<discord/create(channel-1)~2.response arrives": 300_000,
    },
    history: [
      ["0 core#1", "create schedule-1"],
      ["340000 core#1", ...DUE, TOLD],
      ["360000 core#1", ...DUE, TOLD, "delete schedule-1"],
    ],
  },
  {
    what: "the next Core runs what came due without one",
    decisions: {
      ...EVERY_MINUTE,
      "crash:core@core#1<discord/create(channel-1)~2.response arrives": 61_000,
    },
    history: [
      ["0 core#1", "create schedule-1"],
      ["40000 core#1", "crashes"],
      ["101000 core#2", ...DUE, TOLD, "delete schedule-1"],
    ],
  },
  {
    what: "an expiry has one last run",
    decisions: {
      ...EVERY_MINUTE,
      "schedule:goal(schedule-1)": 3,
      "schedule:expires(schedule-1)": 140,
    },
    history: [
      ["0 core#1", "create schedule-1"],
      ["60000 core#1", ...DUE, TOLD],
      ["120000 core#1", ...DUE, TOLD],
      [
        "140000 core#1",
        "hands over a run of schedule-1: expired",
        "run of schedule-1 is accepted",
        TOLD,
      ],
    ],
  },
  {
    what: "a call that is repeated after its schedule has run makes no other one",
    decisions: { ...CREATE, "repeats:create(schedule-1)": 25_000 },
    history: [
      ["0 core#1", "create schedule-1"],
      ["10000 core#1", ...DUE],
      ["25000 core#1", "create schedule-1", TOLD],
    ],
  },
  {
    what: "a check that waits starts no run",
    decisions: {
      ...EVERY_MINUTE,
      "schedule:check(schedule-1)": "has one",
      "check:schedule-1.1": "waits",
    },
    history: [
      ["0 core#1", "create schedule-1"],
      ["60010 core#1", "check schedule-1.1 waits"],
      ["120010 core#1", "check schedule-1.2 passes"],
      ["125000 core#1", ...DUE, TOLD, "delete schedule-1"],
    ],
  },
  {
    what: "the third failure of a check in a row starts a run",
    decisions: {
      ...EVERY_MINUTE,
      "schedule:check(schedule-1)": "has one",
      "check:schedule-1.1": "fails",
      "check:schedule-1.2": "fails",
      "check:schedule-1.3": "fails",
    },
    history: [
      ["0 core#1", "create schedule-1"],
      ["60010 core#1", "check schedule-1.1 fails"],
      ["120010 core#1", "check schedule-1.2 fails"],
      ["180010 core#1", "check schedule-1.3 fails"],
      [
        "185000 core#1",
        "hands over a run of schedule-1: check_failing",
        "run of schedule-1 is accepted",
        TOLD,
        "delete schedule-1",
      ],
    ],
  },
  {
    what: "a paused schedule does not run",
    decisions: {
      ...EVERY_MINUTE,
      "wants:message-2": 1,
      "uses:channel-1/message-2/tool-1/3": "pause",
    },
    history: [
      ["0 core#1", "create schedule-1"],
      ["40000 core#1", "update schedule-1"],
    ],
  },
  {
    what: "the heartbeat runs what was made for it",
    decisions: { ...EVERY_MINUTE, "schedule:where(schedule-1)": "heartbeat" },
    heartbeat: "yearly",
    history: [
      ["0 core#1", "create schedule-1"],
      ["60000 core#1", ...DUE, TOLD, "delete schedule-1"],
    ],
  },
])("$what", async (story) => {
  const expected = story.history.flatMap(([at, ...lines]) => lines.map((line) => `${at} ${line}`));
  expect(await play(story)).toEqual(expected);
});

const DUE_AT = 1_000_000;
const WEEK_MS = 7 * 24 * 60 * 60_000;

/** A run of a schedule without another time. */
function lastRun(
  kind: ScheduleRow["timing"]["kind"],
  changes: Partial<RunAttempt> = {},
): RunAttempt {
  const row = { timing: { kind }, nextRunAt: null } as ScheduleRow;
  const attempt: Partial<RunAttempt> = { row, reason: "due", dueAt: DUE_AT, expiresAt: null };
  return { ...attempt, startedOn: DUE_AT, ...changes } as RunAttempt;
}

test("the tries of a run come ever later, and then every ten minutes", () => {
  expect([0, 1, 2, 3, 4, 6, 9].map(nextTryAfter)).toEqual([
    0, 5_000, 30_000, 120_000, 600_000, 600_000, 600_000,
  ]);
});

test.each(["due", "expired"] as const)(
  "an unconfirmed %s publication stops at the receipt deadline even with retries left",
  (reason) => {
    const startedAt = DUE_AT + 10_000;
    const run = lastRun("every", { reason });
    const pending = {
      reason,
      wakeId: "wake",
      dueAt: DUE_AT,
      checkOutput: null,
      text: "published",
      retry: { attempt: 1, at: startedAt + 5_000, startedAt },
    };
    const published = { ...run, row: { ...run.row!, pending } };
    const refused = { ...run, row: { ...run.row!, pending: { ...pending, text: null } } };
    expect(mayGiveUp(published, 1, startedAt + WEEK_MS - 1)).toBe(false);
    expect(mayGiveUp(published, 1, startedAt + WEEK_MS)).toBe(true);
    expect(mayGiveUp(refused, 1, startedAt + WEEK_MS)).toBe(false);
  },
);

test.each<[what: string, run: RunAttempt, failures: number, mayGiveUp: boolean]>([
  ["a run with tries left", lastRun("at", { reason: "requested" }), 6, false],
  ["a run that a user can ask for again", lastRun("at", { reason: "requested" }), 7, true],
  ["the only run", lastRun("at"), 7, false],
  ["the last run of several", lastRun("every"), 7, true],
  ["the word that it is over", lastRun("at", { reason: "expired", expiresAt: DUE_AT }), 7, true],
  ["the only run before a week", lastRun("at", { startedOn: DUE_AT + WEEK_MS - 1 }), 7, false],
  [
    "a long expiry capped at a week",
    lastRun("at", { expiresAt: DUE_AT + 2 * WEEK_MS, startedOn: DUE_AT + WEEK_MS }),
    1,
    true,
  ],
  [
    "an early expiry before the first retry",
    lastRun("at", { expiresAt: DUE_AT + 1, startedOn: DUE_AT + 1 }),
    1,
    true,
  ],
  ["the only run after a week", lastRun("at", { startedOn: DUE_AT + WEEK_MS }), 7, true],
  ["a run with the last one still to come", lastRun("at", { expiresAt: DUE_AT + 1 }), 7, false],
  ["a run that is over", lastRun("at", { expiresAt: DUE_AT + 1, startedOn: DUE_AT + 1 }), 7, true],
])("whether Core may give up on %s", (_what, run, failures, expected) => {
  expect(mayGiveUp(run, failures, run.startedOn)).toBe(expected);
});

test("edits of a note follow one another", () => {
  const edits = [
    { oldText: "0 times", newText: "1 times" },
    { oldText: "1 times", newText: "2 times" },
  ];
  expect(changedNote("Told 0 times.", { edits })).toBe("Told 2 times.");
  expect(changedNote("Told 0 times.", { note: "New" })).toBe("New");
});
