import { expect, setDefaultTimeout, test } from "bun:test";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";

setDefaultTimeout(30_000);

const production = await loadProduction();
const TOOL = { "wants:message-1": 1 };
const USES = "uses:channel-1/message-1/tool-1/1";
/** What the traces of these cases have to say, without the rest. */
const TOLD =
  /^\d+ (?:core#\d+ (?:crashes|tells)|job-1 (?:runs|ends|is)|question-1 is|user (?:answers|presses) .*(?:: | on )|run is|channel-1\/message-1 ended|chat has .* for message-1|the host of Core)/u;

type Story = {
  readonly what: string;
  readonly extra: "jobs" | "questions" | "cards";
  readonly decisions: Decisions;
  readonly output?: "preview";
  readonly workflow?: "quick";
  readonly history: readonly string[];
};

/** Plays one request, and another 40 s later. Returns what became of its other work, each line with its time. */
async function play({ extra, decisions, output, ...story }: Story): Promise<readonly string[]> {
  const scenario = scenarioNamed("core");
  const chooser = new RecordedChooser({ "gap:message-2": 40_000, ...decisions });
  const workflow = story.workflow ?? (extra === "cards" && !output ? "nap" : "none");
  const base = scenario.exhaustive[0]!;
  const parameters = { ...base, messages: 2, workflow, extra, ...(output ? { output } : {}) };
  const run = await runCase({ scenario, production, parameters, chooser, sharedHost: true });
  expect(run.outcome).toEqual({ kind: "passed" });
  expect(Object.keys(decisions).filter((key) => !(key in run.decisions))).toEqual([]);
  return run.trace.filter((line) => TOLD.test(line)).map((line) => line.trim());
}

const ENDED = "channel-1/message-1 ended: completed";
const SHOWN = "chat has reply-1 in channel-1 for message-1";

test.each<Story>([
  {
    what: "a request waits for its await job",
    extra: "jobs",
    decisions: { ...TOOL, [USES]: "await", "job:runs(job-1)": 5_000 },
    history: [
      "0 job-1 runs",
      "5000 job-1 ends with 0",
      "5000 core#1 tells the model of job-1",
      "5000 job-1 is exited",
      `5000 ${ENDED}`,
      `5000 ${SHOWN}`,
    ],
  },
  {
    what: "a service job wakes its session after the request",
    extra: "jobs",
    decisions: { ...TOOL, [USES]: "service", "job:runs(job-1)": 5_000 },
    history: [
      "0 job-1 runs",
      `0 ${ENDED}`,
      `0 ${SHOWN}`,
      "5000 job-1 ends with 0",
      "5000 job-1 is exited",
      "5250 core#1 tells the model of job-1",
      "5250 chat has reply-2 in channel-1 for message-1",
    ],
  },
  {
    what: "the next Core tells of a job that ended with the one before",
    extra: "jobs",
    decisions: {
      ...TOOL,
      [USES]: "service",
      "job:runs(job-1)": 40_000,
      "crash:core@core#1<job-1 says 1": 1_000,
    },
    history: [
      "0 job-1 runs",
      "0 core#1 crashes",
      "0 job-1 ends with 137",
      "1000 job-1 is lost core_restart",
      "1000 core#2 tells the model of job-1",
      `1000 ${ENDED}`,
      `1000 ${SHOWN}`,
    ],
  },
  {
    what: "the first of two answers to a question counts",
    extra: "questions",
    decisions: { ...TOOL, [USES]: "deferred", "answers:question-1.1": "changed" },
    history: [
      `0 ${SHOWN}`,
      "0 user answers question-1.1: first",
      "0 question-1 is answered",
      "0 core#1 tells the model of question-1",
      `0 ${ENDED}`,
      "0 chat has reply-2 in channel-1 for message-1",
      "200 user answers question-1.1: second",
    ],
  },
  {
    what: "a user answers a question in their own words",
    extra: "questions",
    decisions: { ...TOOL, [USES]: "sync", "answers:question-1.1": "text" },
    history: [
      `0 ${SHOWN}`,
      "2000 user answers question-1.1: my own answer to question-1",
      "2000 question-1 is answered",
      "2000 core#1 tells the model of question-1",
      `2000 ${ENDED}`,
      "2000 chat has reply-2 in channel-1 for message-1",
    ],
  },
  {
    what: "a restart ends a question",
    extra: "questions",
    decisions: {
      ...TOOL,
      [USES]: "sync",
      "gap:answer(question-1.1)": 3_000,
      "crash:core@core#1<discord/create(channel-1).response arrives": 1_000,
    },
    history: [
      `0 ${SHOWN}`,
      "0 core#1 crashes",
      "1000 question-1 is interrupted",
      `1000 ${ENDED}`,
      "1000 chat has reply-2 in channel-1 for message-1",
    ],
  },
  {
    what: "two presses of one button pause a run once",
    extra: "cards",
    decisions: { "presses:1": "Pause twice", "gap:presses(2)": 3_000 },
    history: [
      "0 run is queued",
      "0 run is running",
      `0 ${ENDED}`,
      `0 ${SHOWN}`,
      "250 user presses Pause on reply-2",
      "250 user presses Pause on reply-2",
      "250 run is paused by Pause",
      "4000 user presses Resume on reply-2",
      "4000 run is queued by Resume",
      "4000 run is running",
      "12250 run is succeeded",
    ],
  },
  {
    what: "the card of a run that has ended is posted although Core ended before it could",
    extra: "cards",
    workflow: "quick",
    decisions: {
      "unposted:card": 660_000,
      "unsent:core#1>discord/create(channel-1)~2": "unsent",
    },
    history: [
      "0 run is queued",
      "0 run is running",
      `0 ${ENDED}`,
      `0 ${SHOWN}`,
      "30 run is succeeded",
      "250 the host of Core goes away while Core posts the card",
    ],
  },
  {
    what: "Core comes back to a card that it never heard of, long after",
    extra: "cards",
    decisions: { "away:card(reply-2)": 660_000 },
    history: [
      "0 run is queued",
      "0 run is running",
      `0 ${ENDED}`,
      `0 ${SHOWN}`,
      "250 the host of Core goes away before Core hears of reply-2",
      "660280 run is succeeded",
    ],
  },
  {
    what: "a card that Core never heard of is no final answer beside a cancelled preview",
    extra: "cards",
    output: "preview",
    decisions: {
      "gap:message-1": 10,
      "away:card(reply-2)": 660_000,
      "act:message-2": "plain",
      "gap:message-2": 3_000,
      "regret:message-2": "stop",
      "gap:regret(message-2)": 10,
      "reply:core#2>redis/22.xread(out.req.discord:channel-1:message-1)": 700,
    },
    history: [
      "0 run is queued",
      "0 run is running",
      "10 chat has reply-1 in channel-1 for message-1",
      "10 channel-1/message-1 ended: completed",
      "30 run is succeeded",
      "250 the host of Core goes away before Core hears of reply-2",
    ],
  },
])("$what", async (story) => {
  expect(await play(story)).toEqual([...story.history]);
});
