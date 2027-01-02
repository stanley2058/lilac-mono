import path from "node:path";
import type { Domain } from "../../engine/decisions";
import { SubagentModel } from "../../models/subagents";
import { loadToolProduction } from "../../models/tools/production";
import { loadSubagentProduction } from "../../models/tools/subagents";
import { startCoreTools } from "../../models/tools/toolset";
import { createWorkspace } from "../../models/tools/workspace";
import { readSource } from "../../models/workflow-tool";
import { DATABASES } from "../../native-production";
import type { Production } from "../../production";
import { subagentChecks } from "../core/subagent-checks";
import { WorkflowTables } from "../workflow/tables";
import { AgentViews } from "./agent-views";
import { NONE, type Extra, type Users } from "./extras";
import { SecondThoughts } from "./second-thoughts";
import type { NativeState } from "./state";

/** How many runs Core allows at once: more than a case has, or so few that an agent is told to wait. */
const LIMITS: Domain = [64, 2];
/** Without it, a subagent is done before its parent can say anything more to it. */
const LEAST_WORK: Domain = [0, 40];
const GENERATED = "subagent-delegate";

/**
 * A known defect: `cancelNativeSession` of the runner ends a run without a word to its subagents, unlike a stop on
 * Discord. They go on until Core looks for those without a parent.
 */
function nativeStopLeavesSubagents(state: NativeState, parent: string): boolean {
  return state.cancelled.has(parent);
}

/** An agent with the tools of Core that has others work for it. */
export async function subagentExtra(
  state: NativeState,
  production: Production,
  users: Users,
): Promise<Extra> {
  const { simulation, directory, model } = state;
  const tools = await loadToolProduction(production);
  const subagents = await loadSubagentProduction(production);
  const thoughts = new SecondThoughts(state, users);
  const agent = new SubagentModel(
    simulation,
    ({ name, toolCallId }) => thoughts.offer(name, toolCallId.split("/")[0]!),
    () => undefined,
  );
  model.extension = agent;
  model.streams.leastWorkMs = Number(simulation.choose("least:work", LEAST_WORK));
  const workspace = createWorkspace(directory);
  const maxActiveRuns = Number(simulation.choose("limit:runs", LIMITS));
  const tables = new WorkflowTables(simulation, path.join(directory, DATABASES.workflows));
  const work = subagentChecks(state, agent, tables, (parent) =>
    nativeStopLeavesSubagents(state, parent),
  );
  const views = new AgentViews(state, tables);
  const checks = [thoughts, work, views];
  return {
    ...NONE,
    async extendCore(core) {
      const extension = await startCoreTools(core, {
        production: tools,
        workspace,
        editing: "patch",
        runs: [],
        listen() {},
        subagents: { production: subagents, maxActiveRuns },
      });
      return {
        ...extension,
        async loadSnapshot(revision) {
          if (revision.name !== GENERATED) return undefined;
          return await readSource(subagents, core.blobStore, revision);
        },
      };
    },
    check() {
      for (const check of checks) check.check();
    },
    hasNews: (call) =>
      agent.prompts
        .findLast((prompt) => prompt.call === call)!
        .reports.some(({ isFresh }) => isFresh),
    unfinished: () => [...work.unfinished(), ...views.unfinished()],
    close: () => tables.close(),
  };
}
