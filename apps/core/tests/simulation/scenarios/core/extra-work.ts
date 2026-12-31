import type { WorkflowRun } from "@stanley2058/lilac-workflow/workflow-domain";
import type { SimulatedProcess } from "../../engine/process";
import type { ExtendCore } from "../../models/core-extension";
import { REQUEST_DB } from "../../models/core";
import { loadJobs, SimulatedJobs } from "../../models/jobs";
import { installRunner } from "../../models/runner/install";
import { CommandHost } from "../../models/runner/process";
import { ToolAgent } from "../../models/tools/agent";
import type { Editing } from "../../models/tools/plan";
import { loadToolProduction } from "../../models/tools/production";
import { startCoreTools } from "../../models/tools/toolset";
import { createWorkspace } from "../../models/tools/workspace";
import { loadQuestions, SimulatedQuestions } from "../../models/questions";
import { extendWithCards, loadCards, runWithCard } from "../../models/workflow-cards";
import type { Production } from "../../production";
import { cardChecks } from "./card-checks";
import { CardUsers } from "./card-users";
import { jobChecks } from "./job-checks";
import { JobUsers } from "./job-users";
import { questionChecks } from "./question-checks";
import { QuestionUsers } from "./question-users";
import type { Check, CoreState } from "./state";
import { runWork } from "./run-work";
import { subagentWork } from "./subagent-work";
import { toolChecks } from "./tool-checks";
import { toolJobChecks } from "./tool-job-checks";
import { toolServerChecks } from "./tool-server-checks";
import type { Users } from "./users";

/** Work that a case has besides its messages. Most have none, so that they stay fast. */
export const EXTRAS = ["none", "none", "none", "jobs", "questions", "cards", "tools"] as const;

export type ExtraWork = {
  readonly extendCore: ExtendCore;
  readonly checks: readonly Check[];
  /** It needs a workflow run, also in a case that has none. */
  readonly needsRun: boolean;
  /** The workflow run of the case, as it needs that. */
  prepareRun(run: WorkflowRun): WorkflowRun;
  /** What Core still has to do for it, without what lies in the hands of users. */
  unfinished(): readonly string[];
  /** What can happen to Core because of it. Asked after every event. */
  disturb(core: SimulatedProcess): void;
  /** The case comes to its end. Users keep nothing waiting any more. */
  afterFaults(): void;
  close(): void;
};

export const NO_EXTRA: ExtraWork = {
  extendCore: () => ({}),
  checks: [],
  needsRun: false,
  prepareRun: (run) => run,
  unfinished: () => [],
  disturb() {},
  afterFaults() {},
  close() {},
};

async function jobWork(state: CoreState, production: Production, users: Users): Promise<ExtraWork> {
  const loaded = await loadJobs(production);
  const jobs = new SimulatedJobs(state.simulation, state.model, loaded, production.Result);
  state.processes = jobs.processes;
  const people = new JobUsers(state, jobs, users);
  const check = jobChecks(state, jobs, people);
  return {
    ...NO_EXTRA,
    extendCore: jobs.extendCore,
    checks: [check],
    unfinished: () => check.unfinished(),
    close() {
      jobs[Symbol.dispose]();
      check.close();
    },
  };
}

async function questionWork(
  state: CoreState,
  production: Production,
  users: Users,
): Promise<ExtraWork> {
  const loaded = await loadQuestions(production);
  const { simulation, model } = state;
  const { Result } = production;
  const questions = new SimulatedQuestions(simulation, model, loaded, Result, REQUEST_DB);
  const people = new QuestionUsers(state, questions, users);
  const check = questionChecks(state, questions, people);
  return {
    ...NO_EXTRA,
    extendCore: questions.extendCore,
    checks: [check],
    unfinished: () => check.unfinished(),
    afterFaults: () => people.hurry(),
  };
}

async function cardWork(
  state: CoreState,
  production: Production,
  users: Users,
): Promise<ExtraWork> {
  const people = new CardUsers(state, users);
  const check = cardChecks(state, people);
  return {
    ...NO_EXTRA,
    extendCore: extendWithCards(await loadCards(production)),
    checks: [check],
    needsRun: true,
    prepareRun: (run) => runWithCard(run, state.chat, "channel-1"),
    unfinished: () => check.unfinished(),
    disturb: (core) => people.disturb(core),
    afterFaults: () => people.hurry(),
  };
}

/** An agent with the tools of Core, which works on files and runs commands on a simulated host. */
async function toolWork(
  state: CoreState,
  production: Production,
  users: Users,
): Promise<ExtraWork> {
  const { simulation, directory, requests, model } = state;
  const tools = await loadToolProduction(production);
  const editing = String(state.parameters.editing ?? "patch") as Editing;
  const agent = new ToolAgent(simulation, editing, state.unanswered, (job, deliveryId) => {
    const after = Number(simulation.choose(`quit:${job.id}`, [0, 3_000, 30_000]));
    if (after === 0) return;
    users.act(`quits ${job.id}`, after, (core) => {
      if (!requests.get(deliveryId)?.outcome) users.cancelDelivery(core, deliveryId);
    });
  });
  model.extension = agent;
  const workspace = createWorkspace(directory);
  const host = new CommandHost(simulation, directory);
  state.host = host;
  const runner = installRunner({
    host,
    directory,
    module: tools.runner,
    guestShell: tools.guestShell,
  });
  const served = toolServerChecks(state, agent, host.tools);
  const jobs = toolJobChecks(state, agent);
  return {
    ...NO_EXTRA,
    extendCore: (core) =>
      startCoreTools(core, {
        production: tools,
        workspace,
        editing,
        runs: agent.steps.runs,
        listen: (generation, handle) => host.tools.listen(generation, handle),
      }),
    checks: [toolChecks(state, agent, host, workspace), served, jobs],
    unfinished: () => [...jobs.unfinished(), ...served.unfinished()],
    close() {
      jobs.close();
      runner[Symbol.dispose]();
    },
  };
}

export async function extraWork(
  kind: string,
  state: CoreState,
  production: Production,
  users: Users,
): Promise<ExtraWork> {
  switch (kind) {
    case "jobs":
      return jobWork(state, production, users);
    case "questions":
      return questionWork(state, production, users);
    case "cards":
      return cardWork(state, production, users);
    case "tools":
      return toolWork(state, production, users);
    case "subagents":
      return subagentWork(state, production, users);
    case "runs":
      return runWork(state, production, users);
    default:
      return NO_EXTRA;
  }
}
