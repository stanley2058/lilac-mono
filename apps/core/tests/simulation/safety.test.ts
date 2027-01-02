import { expect, setDefaultTimeout, test } from "bun:test";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import { RESTRICTED_STEPS } from "./models/tools/restricted-plan";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";

setDefaultTimeout(30_000);

const production = await loadProduction();
const FIRST = "tool:channel-1/message-1/tool-1";

/** Plays messages that need one tool each. Returns what the model read of its tools, each line with its time. */
async function play(input: {
  readonly safety: string;
  readonly decisions: Decisions;
  readonly messages?: number;
  readonly channels?: number;
}): Promise<readonly string[]> {
  const { safety, decisions, messages = 1, channels = 1 } = input;
  const scenario = scenarioNamed("tools");
  const base = scenarioNamed("core").exhaustive[0]!;
  const parameters = { ...base, extra: "tools", safety, messages, channels };
  const wants = Object.fromEntries(
    Array.from({ length: messages }, (_, index) => [`wants:message-${index + 1}`, 1]),
  );
  const chooser = new RecordedChooser({ "gap:message-2": 40_000, ...wants, ...decisions });
  const run = await runCase({ scenario, production, parameters, chooser, sharedHost: true });
  expect(run.outcome).toEqual({ kind: "passed" });
  expect(Object.keys(decisions).filter((key) => !(key in run.decisions))).toEqual([]);
  return run.trace
    .filter((line) => / (?:gives|fails) /u.test(line))
    .map((line) => line.trim().replace(/^\d+ core#/u, "core#"));
}

/** Without the first, which the model does when nothing else is chosen. */
const KINDS = [...new Set(RESTRICTED_STEPS.map(String))].slice(1);

test.each(KINDS)("the checks of a restricted session take %s for correct", async (kind) => {
  await play({ safety: "restricted", decisions: { [`${FIRST} restricted`]: kind } });
});

test("the private directory of a session outlives its requests", async () => {
  const lines = await play({
    safety: "restricted",
    messages: 2,
    decisions: {
      [`${FIRST} restricted`]: "keeps-a-private-note",
      "tool:channel-1/message-2/tool-1 restricted": "keeps-a-private-note",
    },
  });
  expect(lines.at(-1)).toContain(
    String.raw`"stdout":"channel-1/message-1/tool-1/1\nchannel-1/message-2/tool-1/3\n"`,
  );
});

test("a restricted channel has a trusted one beside it", async () => {
  const lines = await play({
    safety: "mixed",
    messages: 2,
    channels: 2,
    decisions: {
      "tool:channel-1/message-2/tool-1 restricted": "calls-absent-tools",
      "tool:channel-2/message-1/tool-1": "searches",
    },
  });
  const greps = lines.filter((line) => line.includes(" grep "));
  expect(greps.find((line) => line.includes("channel-1/"))).toContain("AI_NoSuchToolError");
  expect(greps.find((line) => line.includes("channel-2/"))).toContain("gives");
});

test("a new request follows a changed safety mode", async () => {
  const lines = await play({
    safety: "changes",
    messages: 2,
    decisions: {
      "safety:first": "trusted",
      [FIRST]: "runs-short",
      "tune:message-2": "safety",
      "tool:channel-1/message-2/tool-1 restricted": "reads-a-file",
    },
  });
  expect(lines[0]).toContain("core#1 bash channel-1/message-1/tool-1/1 gives");
  expect(lines[1]).toContain("core#1 read channel-1/message-2/tool-1/3 fails");
  expect(lines[1]).toContain("PERMISSION");
});
