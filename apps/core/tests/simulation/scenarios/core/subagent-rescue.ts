import type { WorkflowTables } from "../workflow/tables";
import { isUnheardAgent, KNOWN_FAULTS, waitsForEndedAgent } from "./known-faults";
import { isLeftByItsModel, type Check, type CoreState } from "./state";
import { isOver, SubagentRows, type SubagentRow } from "./subagent-rows";
import type { Users } from "./users";
import { isUnclearWhetherIdle, needsAttention } from "./workflow-checks";

/** A run ends soon after its agent, unless it waits in vain. */
const PATIENCE_MS = 60_000;

/** Whether the run stands still for a person, because Core cannot know what became of its agent. */
function isInDoubt(state: CoreState, row: SubagentRow): boolean {
  if (!KNOWN_FAULTS.has("subagent-in-doubt-holds-its-parent")) return false;
  if (row.state !== "paused" || !needsAttention(row.detail)) return false;
  if (state.simulation.databaseErrors.size > 0 || isUnclearWhetherIdle(state, row)) return true;
  return row.request !== undefined && isLeftByItsModel(state, [row.request]);
}

/** A person who cancels a request that waits for a subagent which cannot end, because of a known fault. */
export function subagentRescue(state: CoreState, tables: WorkflowTables, users: Users): Check {
  const rows = new SubagentRows(state, tables);
  const noticed = new Set<string>();

  const isHopeless = (row: SubagentRow): boolean =>
    isInDoubt(state, row) ||
    waitsForEndedAgent(state, row) ||
    (!isOver(row) && isUnheardAgent(state, row.request));

  /** The request of a person that the subagent works for in the end. */
  const rootOf = ({ parent }: SubagentRow): string => {
    const run = rows.all().find(({ request }) => request === parent);
    return run ? rootOf(run) : parent;
  };

  const giveUp = (row: SubagentRow): void =>
    users.act(state.simulation.uniqueId(`gives up ${row.name}`), PATIENCE_MS, (core) => {
      const current = rows.all().find(({ id }) => id === row.id);
      noticed.delete(row.id);
      if (!current || !isHopeless(current)) return;
      const root = rootOf(current);
      const request = [...state.requests.values()].find(
        ({ requestId, outcome }) => requestId === root && !outcome,
      );
      if (request) users.cancelDelivery(core, request.id);
    });

  return {
    check() {
      if (!state.live?.generation.alive) return;
      for (const row of rows.all()) {
        if (noticed.has(row.id) || !isHopeless(row)) continue;
        noticed.add(row.id);
        giveUp(row);
      }
    },
  };
}
