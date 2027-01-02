import { expect, setDefaultTimeout, test } from "bun:test";
import { createBuiltinCoreToolPlugins } from "../../src/plugins/builtin";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import { KITS, kitNamed, type KitName } from "./models/tools/kit-names";
import { KINDS } from "./models/tools/plan";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";

setDefaultTimeout(60_000);

const STEP = "channel-1/message-1/tool-1";
const SAYS = /^\d+ core#\d+ (?<tool>\w+) \S+ (?<how>gives|fails) (?<text>.*)$/u;
/** As the command `tools` prints the failure of a tool. */
const FAILURE = '\\"status\\":\\"error\\"';

type Said = { readonly tool: string; readonly isRefused: boolean };

const production = await loadProduction();

/** What the tools say in the only step of a case without faults, each with its name. */
async function play(
  parameters: Readonly<Record<string, string | number>>,
  decisions: Decisions,
): Promise<readonly Said[]> {
  const base = { ...scenarioNamed("core").exhaustive[0]!, messages: 1, workflow: "none" };
  const wants = { "wants:message-1": 1, ...decisions };
  return saidIn(await traceOf("tools", { ...base, ...parameters }, wants));
}

async function traceOf(
  name: string,
  parameters: Readonly<Record<string, string | number>>,
  decisions: Decisions,
): Promise<readonly string[]> {
  const scenario = scenarioNamed(name);
  const chooser = new RecordedChooser(decisions);
  const run = await runCase({ scenario, production, parameters, chooser, sharedHost: true });
  expect(run.outcome).toEqual({ kind: "passed" });
  return run.trace;
}

function saidIn(trace: readonly string[]): readonly Said[] {
  return trace.flatMap((line) => {
    const { tool, how, text } = SAYS.exec(line)?.groups ?? {};
    return tool ? [{ tool, isRefused: how === "fails" || text!.includes(FAILURE) }] : [];
  });
}

/** The tools that did their work in a case that checks what they say. */
const used = new Set<string>();

function credit(said: readonly Said[]): void {
  for (const { tool, isRefused } of said) if (!isRefused) used.add(tool);
}

const known = { idOf: () => "", attached: () => undefined };
/** What an agent asks for in vain. */
const REFUSED = [
  "asks-for-hidden-activity",
  "searches-by-topic",
  "watches-nothing",
  "edits-settings-wrongly",
  "fetches-a-picture",
];
/** How often an agent goes on when a result says that there is more. */
const CALLS: Readonly<Record<string, number>> = {
  "fetches-in-parts": 4,
  "lists-models": 4,
  "reads-a-message-in-pieces": 4,
  "watches-a-video": 4,
};
const scripts = KITS.flatMap((kit) =>
  Object.keys(kitNamed(kit, known)?.scripts ?? {}).map((kind) => [kit, kind] as const),
);

test.each([...scripts])("%s: %s", async (kit: KitName, kind) => {
  const talk = kit === "media" ? "lively" : "none";
  const said = await play({ extra: "tools", kit, talk }, { [`tool:${STEP}`]: kind });
  expect(said.length).toBeGreaterThanOrEqual(CALLS[kind] ?? 1);
  const refused = said.some(({ isRefused }) => isRefused);
  expect(refused).toBe(REFUSED.includes(kind));
  credit(said);
});

test("files and commands", async () => {
  for (const editing of ["patch", "edit", "anchors"])
    for (const kind of editing === "patch" ? KINDS : ["changes"]) {
      credit(await play({ extra: "tools", editing }, { [`tool:${STEP}`]: kind }));
    }
});

test("a list with a job", async () => {
  const steps = {
    [`tool:${STEP}`]: "leaves-a-service",
    "tool:channel-1/message-1/tool-2": "lists-jobs",
  };
  const said = await play({ extra: "tools" }, { "wants:message-1": 2, ...steps });
  expect(said).toEqual(["bash", "job"].map((tool) => ({ tool, isRefused: false })));
  credit(said);
});

test("a question to the user", async () => {
  const asks = { [`uses:${STEP}/1`]: "sync" };
  const said = await play({ extra: "tools", kit: "questions" }, asks);
  expect(said.map(({ tool }) => tool)).toEqual(["question"]);
  used.add("question");
});

test("an agent with a subagent", async () => {
  const uses = ["deferred", "resettle"];
  const decisions = Object.fromEntries(
    uses.map((use, index) => [`uses:channel-1/message-1/tool-${index + 1}/${index + 1}`, use]),
  );
  const said = await play({ extra: "subagents" }, { "wants:message-1": uses.length, ...decisions });
  credit(said);
});

test("a schedule", async () => {
  const parameters = { ...scenarioNamed("core").exhaustive[0]!, messages: 1, extra: "schedules" };
  const creates = { "wants:message-1": 1, [`uses:${STEP}/1`]: "create" };
  const trace = await traceOf("core", parameters, creates);
  expect(trace).toContain("0 core#1 create schedule-1");
  used.add("schedule");
});

test("a secret that only the native surface can ask for", async () => {
  const parameters = { ...scenarioNamed("native").exhaustive[0]!, extra: "secrets" };
  const asks = { "tool:ask-1/tool-1": "asks-and-uses" };
  const said = saidIn(await traceOf("native", parameters, asks));
  const tools = ["find_tools", "request_secret", "bash"].map((tool) => ({
    tool,
    isRefused: false,
  }));
  expect(said).toEqual(tools);
  credit(said);
});

/** Has every service that a plugin may ask for, so that none leaves its tools out. */
const everyService = new Proxy({}, { get: () => ({}) });

async function level1Names() {
  const names: string[] = [];
  for (const plugin of createBuiltinCoreToolPlugins()) {
    const { level1 = [] } = await plugin.create({ runtime: everyService } as never);
    names.push(...level1.map(({ name }) => name));
  }
  return names;
}

/** Comes last, when the cases above have shown which tools they use. */
test("every tool of production that a model has is used in some case", async () => {
  const names = await level1Names();
  expect(names.filter((name) => !used.has(name))).toEqual([]);
  // The manager adds it to those of the plugins.
  expect(used).toContain("find_tools");
});
