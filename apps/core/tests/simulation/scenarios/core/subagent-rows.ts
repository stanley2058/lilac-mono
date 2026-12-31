import { TERMINAL, type WorkflowTables } from "../workflow/tables";
import type { CoreState } from "./state";

/** A run that works for an agent. The IDs of requests are those of the checks. */
export type SubagentRow = {
  readonly id: string;
  /** The order that it was made for. */
  readonly name: string;
  readonly state: string;
  readonly detail: string | null;
  /** What it returned, as JSON. */
  readonly result: string | null;
  /** The request of the agent that wants its result, and the tool call of that agent. */
  readonly parent: string;
  readonly toolCallId: string;
  readonly session: string;
  /** Whether its agent waits for it in the tool call. */
  readonly isSync: boolean;
  /** What became of its result: `pending`, `delivered` or `orphaned`. */
  readonly delivery: string | null;
  /** The request of its own agent, once it has one. */
  readonly request: string | undefined;
};

type StoredRow = Omit<SubagentRow, "name" | "isSync" | "request"> & {
  readonly task: string;
  readonly deferred: number;
  readonly request: string | null;
};

const ALL = `
  SELECT run.run_id AS id, run.state, run.terminal_detail AS detail, run.result_json AS result,
    json_extract(run.args_json, '$.task') AS task,
    json_extract(run.completion_target_json, '$.parentRequestId') AS parent,
    json_extract(run.completion_target_json, '$.parentToolCallId') AS toolCallId,
    json_extract(run.completion_target_json, '$.childSessionId') AS session,
    json_extract(run.completion_target_json, '$.deferredDelivery') AS deferred,
    delivery.state AS delivery,
    (SELECT request_id FROM workflow_operations AS step WHERE step.run_id = run.run_id AND step.kind = 'agent'
     ORDER BY step.created_at DESC LIMIT 1) AS request
  FROM workflow_runs AS run LEFT JOIN workflow_completion_deliveries AS delivery ON delivery.run_id = run.run_id
  WHERE json_extract(run.completion_target_json, '$.kind') = 'live_parent' ORDER BY run.created_at, run.rowid`;

export function isOver({ state }: Pick<SubagentRow, "state">): boolean {
  return TERMINAL.has(state);
}

/** The subagents that Core has stored. */
export class SubagentRows {
  #commits = -1;
  #rows: readonly SubagentRow[] = [];

  constructor(
    private readonly state: CoreState,
    private readonly tables: WorkflowTables,
  ) {}

  /** Counts the changes of the database that it has seen. */
  get changes(): number {
    return this.tables.commits;
  }

  all(): readonly SubagentRow[] {
    this.tables.refresh();
    if (this.tables.commits === this.#commits) return this.#rows;
    this.#commits = this.tables.commits;
    const { chat } = this.state;
    this.#rows = this.tables.read<StoredRow>(ALL).map(({ task, deferred, ...row }) => ({
      ...row,
      name: task.split(" ")[0]!,
      isSync: deferred === 0,
      parent: chat.named(row.parent),
      session: chat.named(row.session),
      request: row.request === null ? undefined : chat.named(row.request),
    }));
    return this.#rows;
  }
}
