import type { Simulation } from "../../engine/simulation";
import { StoredRows } from "../../models/sqlite-rows";

export type RunRow = {
  readonly id: string;
  readonly revisionId: string;
  readonly state: string;
  readonly origin: string;
  readonly result: string | null;
  readonly artifact: string | null;
  readonly detail: string | null;
  readonly claimedAt: number | null;
};
export type StepRow = {
  readonly runId: string;
  readonly id: string;
  readonly kind: string;
  readonly state: string;
  readonly prompt: string | null;
  readonly requestId: string | null;
  readonly output: string | null;
  readonly artifact: string | null;
  readonly error: string | null;
};
export type TriggerRow = {
  readonly id: string;
  readonly origin: string;
  readonly state: string;
  readonly nextFireAt: number | null;
  readonly lastFireAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
};

export const TERMINAL: ReadonlySet<string> = new Set(["succeeded", "failed", "cancelled"]);

export function isOpen({ state }: StepRow): boolean {
  return !TERMINAL.has(state) && state !== "timed_out";
}

/** The workflow database, read over a connection of its own. */
export class WorkflowTables {
  readonly #stored: StoredRows;
  /** Counts the refreshes that found a change. */
  commits = 0;
  #version: unknown;
  readonly #rows = new Map<string, readonly unknown[]>();

  constructor(simulation: Simulation, path: string) {
    this.#stored = new StoredRows(simulation, path, "workflow_schema_migrations");
  }

  close(): void {
    this.#stored.close();
  }

  /** Forgets what it has read when something was committed since. */
  refresh(): void {
    const [row] = this.#stored.read<{ readonly data_version: number }>("PRAGMA data_version");
    const version = row?.data_version;
    if (version === this.#version) return;
    this.#version = version;
    this.#rows.clear();
    this.commits += 1;
  }

  /** Reads the database as it was at the last refresh. */
  read<Row>(sql: string): readonly Row[] {
    const known = this.#rows.get(sql);
    if (known) return known as readonly Row[];
    const rows = this.#stored.read<Row>(sql);
    this.#rows.set(sql, rows);
    return rows;
  }

  runs(): readonly RunRow[] {
    return this.read<RunRow>(
      `SELECT run_id AS id, revision_id AS revisionId, state, origin_request_id AS origin,
         result_json AS result, result_artifact_id AS artifact, terminal_detail AS detail,
         claimed_at AS claimedAt
       FROM workflow_runs ORDER BY created_at, run_id`,
    );
  }

  steps(): readonly StepRow[] {
    return this.read<StepRow>(
      `SELECT run_id AS runId, operation_id AS id, kind, state, request_id AS requestId,
         json_extract(input_json, '$.prompt') AS prompt, output_json AS output,
         result_artifact_id AS artifact, error
       FROM workflow_operations ORDER BY created_at, rowid`,
    );
  }

  stepsOf(runId: string): readonly StepRow[] {
    return this.steps().filter((step) => step.runId === runId);
  }

  triggers(): readonly TriggerRow[] {
    return this.read<TriggerRow>(
      `SELECT trigger_id AS id, json_extract(origin_json, '$.requestId') AS origin, state,
         next_fire_at AS nextFireAt, last_fire_at AS lastFireAt, created_at AS createdAt,
         updated_at AS updatedAt
       FROM workflow_triggers ORDER BY created_at, trigger_id`,
    );
  }

  /** The first line of each definition's description names its version. */
  versionOf(revisionId: string): number {
    const revisions = this.read<{ readonly id: string; readonly description: string }>(
      `SELECT revision_id AS id, json_extract(metadata_json, '$.description') AS description
       FROM workflow_revisions`,
    );
    const revision = revisions.find(({ id }) => id === revisionId);
    return Number(revision?.description.replace("Version ", ""));
  }
}
