import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { createScratch } from "./campaign/scratch";
import { caseFile, readCase, type CaseFile } from "./engine/case-file";
import { RecordedChooser } from "./engine/decisions";
import { failureKey, minimize } from "./engine/minimize";
import { runCase, type CaseResult } from "./engine/run-case";
import { loadProduction, REPOSITORY, revisionOf, silenceProduction } from "./production";
import { scenarioNamed } from "./scenarios";

const USAGE = `Replays or minimizes one recorded case.

  bun run fuzz:replay <case.json> [--root <checkout>] [--strict] [--trace] [--logs]
  bun run fuzz:minimize <case.json> [--root <checkout>] [--out <file>] [--budget <seconds>]

--root    Runs the case in another checkout, with the simulator of that checkout.
--strict  Requires the exact events of the original run, for the same build.
--trace   Prints every event.
--logs    Prints what production logs.`;

/** The first event in which a strict replay differs from the recorded run. */
function divergence(recorded: CaseFile, result: CaseResult): string | undefined {
  if (result.traceHash === recorded.observed.traceHash) return undefined;
  const expected = recorded.observed.trace;
  if (!expected) return "The events differ, and the case holds no trace to compare them with.";
  const at = expected.findIndex((line, index) => line !== result.trace[index]);
  const index = at < 0 ? expected.length : at;
  return `Event ${index} differs.\n  recorded: ${expected[index] ?? "(end)"}\n  now:      ${result.trace[index] ?? "(end)"}`;
}

function verdict(recorded: CaseFile, result: CaseResult): { text: string; code: number } {
  const missing = Object.keys(recorded.decisions).filter((key) => !(key in result.decisions));
  const { outcome } = result;
  if (outcome.kind === "violation") {
    const { invariant, operation, detail } = outcome.violation;
    return { text: `FAILS ${invariant} (${operation})\n${detail}`, code: 1 };
  }
  if (outcome.kind !== "passed")
    return { text: `${outcome.kind.toUpperCase()} ${outcome.detail}`, code: 3 };
  if (missing.length > 0) {
    return {
      text: `INCONCLUSIVE. No check failed, but these conditions never occurred:\n  ${missing.join("\n  ")}`,
      code: 2,
    };
  }
  return { text: "PASSES. Every recorded condition occurred.", code: 0 };
}

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    root: { type: "string" },
    strict: { type: "boolean", default: false },
    trace: { type: "boolean", default: false },
    logs: { type: "boolean", default: false },
    out: { type: "string" },
    budget: { type: "string", default: "60" },
    help: { type: "boolean", default: false },
  },
});
const [command, file] = positionals;
if (values.help || !file || (command !== "replay" && command !== "minimize")) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 64);
}

/**
 * A simulator plays only the production code beside it. It throws errors of its own dependencies, for one, which
 * the code of another checkout does not know by their class.
 */
async function runIn(root: string): Promise<number> {
  const simulator = path.join(root, path.relative(REPOSITORY, import.meta.path));
  if (!existsSync(simulator)) {
    console.error(`${root} has no simulator, so no case can run there: ${simulator} is missing.`);
    return 64;
  }
  const flags = (["strict", "trace", "logs"] as const).filter((flag) => values[flag]);
  const child = Bun.spawn(
    [
      process.execPath,
      simulator,
      command!,
      path.resolve(file!),
      ...flags.map((flag) => `--${flag}`),
      ...(values.out ? ["--out", path.resolve(values.out)] : []),
      "--budget",
      values.budget,
    ],
    { cwd: root, stdin: "ignore", stdout: "inherit", stderr: "inherit" },
  );
  return await child.exited;
}

const root = values.root ? path.resolve(values.root) : REPOSITORY;
if (root !== REPOSITORY) process.exit(await runIn(root));

const scratch = await createScratch();
process.env.TMPDIR = scratch;
process.once("exit", () => rmSync(scratch, { recursive: true, force: true }));
silenceProduction(values.logs ? "debug" : undefined);
const recorded = await readCase(file);
const production = await loadProduction();
const scenario = scenarioNamed(recorded.scenario);
const { parameters, decisions } = recorded;

if (command === "minimize") {
  const reduced = await minimize({
    scenario,
    production,
    parameters,
    decisions,
    budgetMs: Number(values.budget) * 1_000,
  });
  const out = values.out ?? file.replace(/(\.min)?\.json$/u, ".min.json");
  const revision = await revisionOf(REPOSITORY);
  const written = caseFile(
    { scenario: scenario.name, parameters: reduced.parameters, revision },
    reduced.result,
  );
  await Bun.write(out, `${JSON.stringify(written, null, 2)}\n`);
  const before = Object.keys(decisions).length;
  const after = Object.keys(reduced.result.decisions).length;
  console.log(
    `${failureKey(reduced.result)}: ${before} decisions became ${after} in ${reduced.runs} runs` +
      `${reduced.complete ? "" : ", and the time budget ended first"}.\n${out}`,
  );
  process.exit(0);
}

const result = await runCase({
  scenario,
  production,
  parameters,
  chooser: new RecordedChooser(decisions),
});
if (values.trace) console.log(result.trace.join("\n"));
const { text, code } = verdict(recorded, result);
console.log(text);
console.log(
  `${result.events} events, ${result.virtualMs} virtual ms, ${result.hostMs.toFixed(0)} ms`,
);
if (values.strict) {
  const difference = divergence(recorded, result);
  console.log(difference ?? `Same events as the recorded run: ${result.traceHash}`);
  if (difference) process.exit(4);
}
process.exit(code);
