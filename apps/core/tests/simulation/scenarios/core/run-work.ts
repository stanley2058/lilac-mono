import path from "node:path";
import type { Domain } from "../../engine/decisions";
import { WORKFLOW_DB } from "../../models/core";
import type { ExtendCore } from "../../models/core-extension";
import { RunAgents } from "../../models/run-agents";
import {
  loadWorkflowToolProduction,
  readSource,
  startWorkflowTool,
} from "../../models/workflow-tool";
import type { Production } from "../../production";
import { planNamed } from "../workflow/plans";
import { TriggerRules } from "../workflow/schedule";
import { WorkflowTables } from "../workflow/tables";
import type { Schedule } from "../workflow/schedule";
import { NO_EXTRA, type ExtraWork } from "./extra-work";
import { replyChecks } from "./reply-checks";
import { runChecks, type RunsCheck } from "./run-checks";
import { ChannelPeople } from "./run-answers";
import { RunUsers, type RunPeople } from "./run-users";
import type { Check, CoreState, WorkState } from "./state";
import type { Users } from "./users";

const PLANS: Domain = ["agent", "pair", "nap", "reply"];
/** How many runs Core allows at once: more than a case has, or so few that some have to wait. */
const LIMITS: Domain = [64, 2];
/** The run that a case can have without the tool. Core cannot read its source. */
const WITHOUT_TOOL = "revision-1";

/** What both surfaces need of a case whose users start workflows. */
export type RunParts = {
  readonly extendCore: ExtendCore;
  readonly check: Check;
  readonly tables: WorkflowTables;
  wasPaused(runId: string): boolean;
  unfinished(): readonly string[];
  /** Users keep nothing waiting any more. */
  afterFaults(): void;
};

/** Workflows that users and triggers start, stop and go on with, while the agents of Core work for them. */
export async function startRuns(
  state: WorkState & Pick<CoreState, "directory" | "stopping">,
  production: Production,
  users: RunPeople,
  database: string,
): Promise<RunParts> {
  const { simulation, requests, model } = state;
  const tools = await loadWorkflowToolProduction(production);
  model.extension = new RunAgents(simulation, model, (id) => requests.get(id)?.requestId);
  const plan = planNamed(String(simulation.choose("plan:runs", PLANS)));
  const maxActiveRuns = Number(simulation.choose("limit:runs", LIMITS));
  const tables = new WorkflowTables(simulation, database);
  const schedules = new Map<string, Schedule>();
  const triggers = new TriggerRules(simulation, schedules, maxActiveRuns);
  const check: RunsCheck = runChecks(state, tables, {
    plan,
    maxActiveRuns,
    triggers,
    users: () => people,
  });
  const nameOf = (runId: string): string => check.nameOf(runId);
  const people = new RunUsers(state, users, tables, { plan, maxActiveRuns, nameOf, schedules });
  let isOver = false;
  people.begin();
  return {
    async extendCore(core) {
      const { tool, parts } = await startWorkflowTool(core, { production: tools, maxActiveRuns });
      people.meet(core.generation, tool, core.blobStore);
      return {
        parts,
        loadSnapshot: async (revision) =>
          revision.revisionId === WITHOUT_TOOL
            ? undefined
            : await readSource(tools, core.blobStore, revision),
      };
    },
    check: {
      check() {
        check.check();
        people.look(isOver, check.sinceOf);
      },
    },
    tables,
    wasPaused: (runId) => people.people.pausedRuns.has(runId),
    unfinished: () => [
      ...check.unfinished().filter((line) => isOver || !line.endsWith(" is paused")),
      ...people.unfinished(isOver),
    ],
    afterFaults() {
      isOver = true;
      people.finish();
    },
  };
}

export async function runWork(
  state: CoreState,
  production: Production,
  users: Users,
): Promise<ExtraWork> {
  const database = path.join(state.directory, WORKFLOW_DB);
  const people = new ChannelPeople(state, users);
  const runs = await startRuns(state, production, people, database);
  return {
    ...NO_EXTRA,
    extendCore: runs.extendCore,
    checks: [runs.check, replyChecks(state, runs.wasPaused)],
    unfinished: runs.unfinished,
    afterFaults: runs.afterFaults,
    close: () => runs.tables.close(),
  };
}
