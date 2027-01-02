import path from "node:path";
import {
  AvoidingChooser,
  MutatingChooser,
  RecordedChooser,
  SeededChooser,
  seededRandom,
  type Chooser,
} from "../engine/decisions";
import { explore } from "../engine/explore";
import { failureKey, minimize } from "../engine/minimize";
import { runCase, type CaseResult, type Parameters, type Scenario } from "../engine/run-case";
import { loadProduction, silenceProduction } from "../production";
import { scenarioNamed } from "../scenarios";
import { hashesOf, statesOf } from "./features";
import type { CaseReport, FromWorker, Job, ToWorker } from "./protocol";

const MINIMIZE_MAX_RUNS = 2_000;
const MINIMIZE_BUDGET_MS = 25_000;

silenceProduction();
const production = await loadProduction(path.resolve(import.meta.dir, "../../../../.."));

function send(message: FromWorker): void {
  process.send!(message);
}

function reportOf(parameters: Parameters, result: CaseResult, divergence?: string): CaseReport {
  return {
    parameters,
    decisions: result.decisions,
    outcome: result.outcome,
    traceHash: result.traceHash,
    ...(failureKey(result) || divergence ? { trace: result.trace } : {}),
    events: result.events,
    virtualMs: result.virtualMs,
    hostMs: result.hostMs,
    crashes: result.crashes,
    features: hashesOf(statesOf(result)),
    ...(divergence ? { divergence } : {}),
  };
}

async function repeated(
  scenario: Scenario,
  parameters: Parameters,
  first: CaseResult,
): Promise<string | undefined> {
  const chooser = new RecordedChooser(first.decisions);
  const second = await runCase({ scenario, production, parameters, chooser });
  if (second.traceHash === first.traceHash) return undefined;
  const at = first.trace.findIndex((line, index) => line !== second.trace[index]);
  return `event ${at}: ${first.trace[at]} | ${second.trace[at]}`;
}

async function runJob(job: Job): Promise<void> {
  const scenario = scenarioNamed(job.scenario);
  const single = async (parameters: Parameters, chooser: Chooser, repeat: boolean) => {
    const result = await runCase({ scenario, production, parameters, chooser });
    const divergence = repeat ? await repeated(scenario, parameters, result) : undefined;
    const report = reportOf(parameters, result, divergence);
    send({ kind: "case", index: job.index, report });
  };
  switch (job.kind) {
    case "control":
      return single(job.parameters, new RecordedChooser({}), false);
    case "seed": {
      const parameters = { ...scenario.parameters(seededRandom(job.seed)), ...job.forced };
      const chooser = new SeededChooser(job.seed, scenario.rates);
      return single(parameters, new AvoidingChooser(chooser, job.avoid), job.repeat);
    }
    case "mutate": {
      const chooser = new MutatingChooser(job.seed, job.decisions, scenario.rates);
      return single(job.parameters, new AvoidingChooser(chooser, job.avoid), job.repeat);
    }
    case "explore": {
      for await (const result of explore({ ...job, scenario, production })) {
        send({ kind: "case", index: job.index, report: reportOf(job.parameters, result) });
      }
      return;
    }
    case "minimize": {
      const { parameters, decisions } = job;
      const { parameters: smallest, result } = await minimize({
        scenario,
        production,
        parameters,
        decisions,
        budgetMs: MINIMIZE_BUDGET_MS,
        maxRuns: MINIMIZE_MAX_RUNS,
      });
      send({ kind: "case", index: job.index, report: reportOf(smallest, result) });
    }
  }
}

process.on("message", async (message: ToWorker) => {
  for (const job of message.jobs) {
    send({ kind: "started", index: job.index });
    await runJob(job);
    send({ kind: "done", index: job.index });
  }
});
process.on("disconnect", () => process.exit(0));
send({ kind: "ready" });
