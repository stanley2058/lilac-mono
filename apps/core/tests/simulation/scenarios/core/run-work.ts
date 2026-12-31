import path from "node:path";
import type { Domain } from "../../engine/decisions";
import { WORKFLOW_DB } from "../../models/core";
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
import { RunUsers } from "./run-users";
import type { CoreState } from "./state";
import type { Users } from "./users";

const PLANS: Domain = ["agent", "pair", "nap", "reply"];
/** How many runs Core allows at once: more than a case has, or so few that some have to wait. */
const LIMITS: Domain = [64, 2];
/** The run that a case can have without the tool. Core cannot read its source. */
const WITHOUT_TOOL = "revision-1";

/** Workflows that users and triggers start, stop and go on with, while the agents of Core work for them. */
export async function runWork(
  state: CoreState,
  production: Production,
  users: Users,
): Promise<ExtraWork> {
  const { simulation, directory, requests, model } = state;
  const tools = await loadWorkflowToolProduction(production);
  model.extension = new RunAgents(simulation, model, (id) => requests.get(id)?.requestId);
  const plan = planNamed(String(simulation.choose("plan:runs", PLANS)));
  const maxActiveRuns = Number(simulation.choose("limit:runs", LIMITS));
  const tables = new WorkflowTables(simulation, path.join(directory, WORKFLOW_DB));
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
  const wasPaused = (runId: string): boolean => people.people.pausedRuns.has(runId);
  let isOver = false;
  people.begin();
  return {
    ...NO_EXTRA,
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
    checks: [
      check,
      { check: () => people.look(isOver, check.sinceOf) },
      replyChecks(state, wasPaused),
    ],
    unfinished: () => [
      ...check.unfinished().filter((line) => isOver || !line.endsWith(" is paused")),
      ...people.unfinished(isOver),
    ],
    afterFaults() {
      isOver = true;
      people.finish();
    },
    close: () => tables.close(),
  };
}
