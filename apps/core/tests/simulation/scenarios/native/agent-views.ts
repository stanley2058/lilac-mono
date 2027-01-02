import { SubagentRows } from "../core/subagent-rows";
import type { Check } from "../core/state";
import type { WorkflowTables } from "../workflow/tables";
import { Deadlines } from "../core/deadline";
import type { NativeState } from "./state";

/** As subagents.ts of the surface translates the state of a run. */
const SHOWN: Readonly<Record<string, string>> = {
  succeeded: "complete",
  failed: "failed",
  cancelled: "canceled",
};

/** The page of a subagent ends with its run, and says how that has ended. */
export class AgentViews implements Check {
  readonly #rows: SubagentRows;
  readonly #deadlines: Deadlines;
  readonly #repairBy = new Map<string, number>();

  constructor(
    private readonly state: NativeState,
    tables: WorkflowTables,
  ) {
    this.#rows = new SubagentRows(state, tables);
    this.#deadlines = new Deadlines(state.simulation);
  }

  check(): void {
    const { history, live, simulation } = this.state;
    if (!live?.generation.alive) return;
    const rows = this.#rows.all();
    if (rows.length === 0) return;
    const shown = new Map(history.agents().map((agent) => [agent.runId, agent]));
    for (const row of rows) {
      const stream = shown.get(row.id);
      const isRight =
        !stream ||
        history.thread(stream.parentThreadId).deleted ||
        stream.state === (SHOWN[row.state] ?? "running");
      if (isRight) this.#repairBy.delete(row.id);
      else if (!this.#repairBy.has(row.id)) this.#repairBy.set(row.id, simulation.now + 60_000);
      this.#deadlines.require(
        `${row.id} is shown`,
        isRight,
        () =>
          simulation.violation({
            invariant: "page-of-a-subagent-is-true",
            operation: `${row.state} ${stream?.state}`,
            detail: `${row.name} is ${row.state}, but its page shows it as ${stream?.state}`,
          }),
        this.#repairBy.get(row.id),
      );
    }
  }

  unfinished(): readonly string[] {
    return this.#deadlines.open;
  }
}
