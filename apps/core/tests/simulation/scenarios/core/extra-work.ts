import type { WorkflowRun } from "@stanley2058/lilac-workflow/workflow-domain";
import type { SimulatedProcess } from "../../engine/process";
import type { ExtendCore } from "../../models/core-extension";
import { REQUEST_DB } from "../../models/core";
import { loadJobs, SimulatedJobs } from "../../models/jobs";
import { installRunner } from "../../models/runner/install";
import { CommandHost } from "../../models/runner/process";
import { ToolAgent } from "../../models/tools/agent";
import type { ModelExtension, UsualAct } from "../../models/language-model";
import type { Editing } from "../../models/tools/plan";
import { kitNamed, type KitName } from "../../models/tools/kit-names";
import { loadKitProduction, prepareKit } from "../../models/tools/kit-services";
import { loadToolProduction } from "../../models/tools/production";
import { createMedia } from "../../models/tools/media";
import type { AskedCall } from "../../models/tools/steps";
import { startCoreTools } from "../../models/tools/toolset";
import { WebService } from "../../models/tools/web-service";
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
import { scheduleWork } from "./schedule-work";
import { subagentWork } from "./subagent-work";
import { createOutside, discordSafety, placeOf, safetyChecks } from "./safety-checks";
import { sshWork } from "./ssh-work";
import { toolChecks } from "./tool-checks";
import { toolJobChecks } from "./tool-job-checks";
import { toolKitChecks } from "./tool-kit-checks";
import { toolServerChecks } from "./tool-server-checks";
import { toolStatusChecks } from "./tool-status-checks";
import type { Users } from "./users";

/** Work that a case has besides its messages. Most have none, so that they stay fast. */
export const EXTRAS = [
  "none",
  "none",
  "none",
  "jobs",
  "questions",
  "cards",
  "tools",
  "schedules",
] as const;

export type ExtraWork = {
  readonly extendCore: ExtendCore;
  readonly checks: readonly Check[];
  /** It needs a workflow run, also in a case that has none. */
  readonly needsRun: boolean;
  /** The workflow run of the case, as it needs that. */
  prepareRun(run: WorkflowRun): WorkflowRun;
  /** What Core still has to do for it, without what lies in the hands of users. */
  unfinished(): readonly string[];
  /** What the case waits for besides, such as a later time. Core can have nothing to do until then. */
  awaited(): readonly string[];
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
  awaited: () => [],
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

type QuestionWork = ExtraWork & {
  readonly questions: SimulatedQuestions;
  /** An agent that asks its user in some of its steps, and uses its other tools in the rest. */
  with(agent: ToolAgent): ModelExtension;
};

async function questionWork(
  state: CoreState,
  production: Production,
  users: Users,
): Promise<QuestionWork> {
  const loaded = await loadQuestions(production);
  const { simulation, model } = state;
  const { Result } = production;
  const questions = new SimulatedQuestions(simulation, model, loaded, Result, REQUEST_DB);
  const people = new QuestionUsers(state, questions, users);
  const check = questionChecks(state, questions, people);
  return {
    ...NO_EXTRA,
    questions,
    with: (agent) => ({
      tools: () => ({}),
      doneIn: (prompt) => agent.doneIn(prompt),
      act: (call, prompt, usual) =>
        agent.act(call, prompt, questions.act(call, prompt, usual) as UsualAct),
    }),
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
  const { simulation, directory, requests, model, chat } = state;
  const tools = await loadToolProduction(production);
  const editing = String(state.parameters.editing ?? "patch") as Editing;
  const workspace = createWorkspace(directory);
  const outside = createOutside(directory, workspace);
  const kitName = String(state.parameters.kit ?? "files") as KitName;
  const kit = { name: kitName, production: await loadKitProduction(production) };
  const giveBack = prepareKit(kitName, directory, kit.production);
  const onCall = ({ id, kind, deliveryId }: AskedCall): void => {
    if (kind !== "starts-a-job") return;
    const after = Number(simulation.choose(`quit:${id}`, [0, 3_000, 30_000]));
    if (after === 0) return;
    users.act(`quits ${id}`, after, (core) => {
      if (!requests.get(deliveryId)?.outcome) users.cancelDelivery(core, deliveryId);
    });
  };
  const usedKit = kitNamed(kitName, {
    idOf: (name) => chat.server.idOf(name),
    attached: () => agent.attached.at(-1),
  });
  const hasHost = state.parameters.host === "remote";
  const agent: ToolAgent = new ToolAgent(simulation, editing, state.unanswered, onCall, {
    hasHost,
    kit: usedKit,
    placeOf: (sessionId) => placeOf(state, outside, sessionId),
  });
  const asking = kitName === "questions" ? await questionWork(state, production, users) : undefined;
  model.extension = asking ? asking.with(agent) : agent;
  if (kitName === "media") createMedia(workspace, production.root);
  const host = new CommandHost(simulation, directory);
  state.host = host;
  const web = new WebService(simulation);
  host.tools.internet = web;
  const runner = installRunner({
    host,
    directory,
    module: tools.runner,
    guestShell: tools.guestShell,
  });
  const ssh = hasHost ? await sshWork(state, production.root, agent, host, workspace) : undefined;
  const served = toolServerChecks(state, agent, host.tools);
  const jobs = toolJobChecks(state, agent);
  return {
    ...NO_EXTRA,
    async extendCore(core) {
      ssh?.begin(core.generation);
      const questions = await asking?.extendCore(core);
      const extension = await startCoreTools(core, {
        production: tools,
        workspace,
        editing,
        kit,
        runs: agent.steps.runs,
        listen: (generation, handle) => host.tools.listen(generation, handle),
        questions: asking?.questions,
      });
      return {
        ...extension,
        parts: { ...questions?.parts, ...extension.parts },
        releases: { ...questions?.releases, ...extension.releases },
      };
    },
    checks: [
      safetyChecks(state, agent, outside, discordSafety(state)),
      toolChecks(state, agent, host, workspace, { placesOf: ssh?.placesOf }),
      toolStatusChecks(state),
      served,
      jobs,
      ...(ssh ? [ssh.check] : []),
      ...(asking?.checks ?? []),
      ...toolKitChecks(kitName, { state, agent, web, workspace }),
    ],
    unfinished: () => [
      ...jobs.unfinished(),
      ...served.unfinished(),
      ...(asking?.unfinished() ?? []),
    ],
    afterFaults: () => asking?.afterFaults(),
    close() {
      jobs.close();
      ssh?.close();
      giveBack();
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
    case "schedules":
      return scheduleWork(state, production);
    case "subagents":
      return subagentWork(state, production, users);
    case "runs":
      return runWork(state, production, users);
    default:
      return NO_EXTRA;
  }
}
