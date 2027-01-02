import path from "node:path";
import type { Domain } from "../../engine/decisions";
import { WORKFLOW_DB } from "../../models/core";
import { SubagentModel } from "../../models/subagents";
import { loadToolProduction } from "../../models/tools/production";
import { loadSubagentProduction } from "../../models/tools/subagents";
import { startCoreTools } from "../../models/tools/toolset";
import { createWorkspace } from "../../models/tools/workspace";
import { readSource } from "../../models/workflow-tool";
import type { Production } from "../../production";
import { WorkflowTables } from "../workflow/tables";
import type { CoreState } from "./state";
import { NO_EXTRA, type ExtraWork } from "./extra-work";
import { subagentChecks } from "./subagent-checks";
import { subagentLookChecks } from "./subagent-look-checks";
import type { Users } from "./users";

/** How many runs Core allows at once: more than a case has, or so few that an agent is told to wait. */
const LIMITS: Domain = [64, 2];
/** When a user cancels a request after its agent has asked for a child. */
const QUITS: Domain = [0, 10, 3_000, 30_000];
/** Without it, a subagent is done before its parent can say anything more to it. */
const LEAST_WORK: Domain = [0, 40];
const GENERATED = "subagent-delegate";

/** Agents with the tools of Core that have others work for them. */
export async function subagentWork(
  state: CoreState,
  production: Production,
  users: Users,
): Promise<ExtraWork> {
  const { simulation, directory, requests, model } = state;
  const tools = await loadToolProduction(production);
  const subagents = await loadSubagentProduction(production);
  const agent = new SubagentModel(
    simulation,
    ({ name, deliveryId }) => {
      const after = Number(simulation.choose(`quit:${name}`, QUITS));
      if (after === 0) return;
      users.act(`quits ${name}`, after, (core) => {
        if (!requests.get(deliveryId)?.outcome) users.cancelDelivery(core, deliveryId);
      });
    },
    (deliveryId) => state.waiting.add(requests.get(deliveryId)!.requestId),
  );
  model.extension = agent;
  model.streams.leastWorkMs = Number(simulation.choose("least:work", LEAST_WORK));
  const workspace = createWorkspace(directory);
  const maxActiveRuns = Number(simulation.choose("limit:runs", LIMITS));
  const tables = new WorkflowTables(simulation, path.join(directory, WORKFLOW_DB));
  const check = subagentChecks(state, agent, tables);
  return {
    ...NO_EXTRA,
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
    checks: [check, subagentLookChecks(state, agent, check.rows)],
    unfinished: () => check.unfinished(),
    close: () => tables.close(),
  };
}
