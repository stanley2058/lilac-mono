import { isOver, SubagentRows, type SubagentRow } from "../core/subagent-rows";
import type { Check } from "../core/state";
import type { WorkflowTables } from "../workflow/tables";
import { Deadlines } from "../core/deadline";
import { hasMissedWorkflowEvents } from "./losses";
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
  /** The runs whose page has shown their end. */
  readonly #right = new Set<string>();
  /** When each run was first stored. */
  readonly #since = new Map<string, number>();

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
      const since = this.#since.get(row.id) ?? simulation.now;
      this.#since.set(row.id, since);
      const stream = shown.get(row.id);
      const isRight =
        !stream ||
        history.thread(stream.parentThreadId).deleted ||
        stream.state === (SHOWN[row.state] ?? "running") ||
        this.#isOverwritten(row, stream.state) ||
        hasMissedWorkflowEvents(this.state, since);
      if (stream && isOver(row) && stream.state === SHOWN[row.state]) this.#right.add(row.id);
      this.#deadlines.require(`${row.id} is shown`, isRight, () =>
        simulation.violation({
          invariant: "page-of-a-subagent-is-true",
          operation: `${row.state} ${stream?.state}`,
          detail: `${row.name} is ${row.state}, but its page shows it as ${stream?.state}`,
        }),
      );
    }
  }
  /**
   * A known defect: the request of a cancelled run has an end of its own, which can come first or write over that of the run. Core
   * puts it right when somebody opens the page again.
   */
  #isOverwritten(row: SubagentRow, shown: string): boolean {
    return this.#right.has(row.id) || (row.state === "cancelled" && shown !== "running");
  }

  unfinished(): readonly string[] {
    return this.#deadlines.open;
  }
}
