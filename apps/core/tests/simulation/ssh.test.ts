import { expect, setDefaultTimeout, test } from "bun:test";
import { z } from "zod";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";

setDefaultTimeout(30_000);

const production = await loadProduction();
const STEP = "channel-1/message-1/tool-1";
const NEXT = "channel-1/message-2/tool-1";
/** The first connection to a machine finds out what it is, brings the runner and starts it. */
const FIRST = ["0 box-1 probe", "0 box-1 upload", "0 box-1 serve"];
const EVENTS =
  /^(\d+) (?:core#1 )?(?:ssh(?:~\d+)? goes to (\S+) to (\S+)|(?:bash|read|patch) (channel-1\/message-[12])\S* gives (.*)|(a user edits|box-\d loses its power|remote(?:~\d+)? (?:dies|has heard nothing)).*)$/u;
const resultSchema = z.object({
  value: z.object({
    exitCode: z.number().optional(),
    status: z.string().optional(),
    content: z.string().optional(),
  }),
});

function described(result: string): string {
  // The trace cuts a long result.
  const machine = /line 1 on (box-\d)/u.exec(result)?.[1];
  if (machine) return `reads ${machine}`;
  const code = /"code":"(\w+)"/u.exec(result)?.[1];
  if (code) return code;
  if (result.includes("Started background job")) return "starts a job";
  const { value } = resultSchema.parse(JSON.parse(result));
  if (value.content === "") return "reads nothing";
  return value.status ?? `exit ${value.exitCode}`;
}

/** Plays one request, and another 40 s later. Returns what Core does on the other host and what it tells the model. */
async function play(kind: string, decisions: Decisions): Promise<readonly string[]> {
  const scenario = scenarioNamed("core");
  const chooser = new RecordedChooser({
    "wants:message-1": 1,
    "gap:message-2": 40_000,
    [`tool:${STEP}`]: kind,
    [`host:${STEP}`]: "remote",
    ...decisions,
  });
  const base = scenario.exhaustive[0]!;
  const parameters = { ...base, messages: 2, extra: "tools", host: "remote" };
  const run = await runCase({ scenario, production, parameters, chooser, sharedHost: true });
  expect(run.outcome).toEqual({ kind: "passed" });
  expect(Object.keys(decisions).filter((key) => !(key in run.decisions))).toEqual([]);
  return run.trace.flatMap((line) => {
    const [, at, machine, work, request, result, event] = EVENTS.exec(line.trim()) ?? [];
    if (machine) return [`${at} ${machine} ${work}`];
    if (request) return [`${at} ${request.slice("channel-1/".length)} ${described(result!)}`];
    return event ? [`${at} ${event}`] : [];
  });
}

const then = (kind: string): Decisions => ({
  "wants:message-2": 1,
  [`tool:${NEXT}`]: kind,
  [`host:${NEXT}`]: "remote",
});

test.each<readonly [string, string, Decisions, readonly string[]]>([
  ["the host works", "runs-short", {}, [...FIRST, "0 message-1 exit 0"]],
  [
    "a later request uses the connection again",
    "runs-short",
    then("runs-short"),
    [...FIRST, "0 message-1 exit 0", "40000 message-2 exit 0"],
  ],
  [
    "nobody uses the connection for long",
    "runs-short",
    { "gap:message-2": 700_000, ...then("runs-short") },
    [...FIRST, "0 message-1 exit 0", "700000 box-1 serve", "700000 message-2 exit 0"],
  ],
  [
    "the host refuses",
    "runs-short",
    { "ssh:ssh connects": "refused" },
    ["0 box-1 probe", "0 message-1 spawn_failed"],
  ],
  [
    "the host does not accept the key",
    "runs-short",
    { "ssh:ssh connects": "denied" },
    ["0 box-1 probe", "0 message-1 spawn_failed"],
  ],
  [
    "the first connection resets",
    "runs-short",
    { "ssh:ssh connects": "resets" },
    ["0 box-1 probe", ...FIRST, "0 message-1 exit 0"],
  ],
  [
    "somebody has removed the runner",
    "runs-short",
    { "ssh:ssh~3 serves": "missing" },
    [...FIRST, ...FIRST, "0 message-1 exit 0"],
  ],
  [
    "the runner is of another version",
    "runs-short",
    { "ssh:ssh~3 serves": "other-version" },
    [...FIRST, "0 message-1 spawn_failed"],
  ],
  [
    "the connection drops as the command starts",
    "runs-short",
    { "line:ssh~3 > spawn 1": "drops" },
    [...FIRST, "0 message-1 connection_lost"],
  ],
  [
    "nobody hears that the command has started",
    "runs-short",
    { "told:ssh~3 < started 1": "drops" },
    [...FIRST, "0 message-1 connection_lost"],
  ],
  [
    "the end of a command is lost",
    "runs-slow",
    { "told:ssh~3 < exit 1": "drops" },
    [...FIRST, "20000 message-1 connection_lost"],
  ],
  [
    "the host does not hear that Core stops a command",
    "runs-too-long",
    { "told:ssh~3 > terminate 1": "freezes" },
    [...FIRST, "22000 message-1 connection_lost", "40000 remote has heard nothing"],
  ],
  [
    "the connection freezes",
    "runs-slow",
    { "line:ssh~3 > ack 1": "freezes" },
    [
      ...FIRST,
      "30000 remote has heard nothing",
      "40000 message-1 connection_lost",
      "40000 box-1 serve",
      "60000 message-1 exit 0",
    ],
  ],
  [
    "the host reboots",
    "runs-slow",
    { "line:ssh~3 > ack 1": "reboots" },
    [...FIRST, "0 box-1 loses its power", "0 remote dies", "20000 message-1 connection_lost"],
  ],
  [
    "the answer to a patch is lost",
    "changes-unread",
    { "told:ssh~3 < replyEnd 1": "drops" },
    [...FIRST, "0 message-1 failed"],
  ],
  [
    "the alias names another machine",
    "runs-short",
    { "alias:edit": "moves", ...then("reads") },
    [
      ...FIRST,
      "0 message-1 exit 0",
      "3000 a user edits",
      "40000 box-2 probe",
      "40000 box-2 upload",
      "40000 box-2 serve",
      "40000 message-2 reads box-2",
      "40000 message-2 reads nothing",
    ],
  ],
  [
    "the alias goes away",
    "runs-short",
    { "alias:edit": "leaves", ...then("runs-short") },
    [...FIRST, "0 message-1 exit 0", "3000 a user edits", "40000 message-2 spawn_failed"],
  ],
  [
    "the alias moves during a job",
    "starts-a-job",
    { "alias:edit": "moves", ...then("runs-short") },
    [
      ...FIRST,
      "0 message-1 starts a job",
      "3000 a user edits",
      "60000 box-2 probe",
      "60000 box-2 upload",
      "60000 box-2 serve",
      "60000 message-1 starts a job",
      "60000 message-2 exit 0",
    ],
  ],
])("%s", async (_name, kind, decisions, told) => {
  expect(await play(kind, decisions)).toEqual([...told]);
});
