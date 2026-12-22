import path from "node:path";
import type { Lane } from "./audit";
import { poll } from "./core";
import { agentRuns } from "./tools";

export type Program = {
  readonly name: string;
  /** The body of the `run` function. The host's APIs are in scope, and `args.run` numbers the runs. */
  readonly body: string;
  readonly maxConcurrent?: number;
};

export type Run = {
  readonly id: string;
  readonly state: string;
  readonly detail: string | null;
  readonly result: unknown;
};

const WORKFLOWS = "data.sqlite3";

function source({ name, body, maxConcurrent = 64 }: Program): string {
  return `import { defineWorkflow } from "@lilac/workflow";

export default defineWorkflow({
  name: "${name}",
  description: "Stress",
  input: { type: "object", required: ["run"], properties: { run: { type: "integer" } } },
  resources: { agents: { maxConcurrent: ${maxConcurrent}, maxTotal: 10000 }, waits: [] },
  async run({ args, agent, pipeline, parallel, phase }) {
    ${body}
  },
});
`;
}

/**
 * Saves the workflow and starts it `count` times, as an agent does. Returns the run IDs. With `at`, each
 * start gets its own trigger for that time.
 */
export async function startRuns(
  lane: Lane,
  program: Program,
  count = 1,
  at?: number,
): Promise<string[]> {
  const { workspace } = lane.core.layout;
  const input = async (name: string, value: unknown) => {
    const file = path.join(workspace, `${program.name}-${name}.json`);
    await Bun.write(file, JSON.stringify(value));
    return `--input=@${file}`;
  };
  const save = { scope: "project", name: program.name, source: source(program) };
  const commands = [`tools workflow.definition.save ${await input("save", save)}`];
  for (let run = 0; run < count; run++) {
    const start = {
      scope: "project",
      name: program.name,
      args: { run },
      // Without it, the runs that one request starts count as the same run.
      idempotencyKey: `${program.name}-${run}`,
    };
    const file = await input(
      `run-${run}`,
      at === undefined ? start : { ...start, schedule: { kind: "timestamp", at } },
    );
    commands.push(
      `tools ${at === undefined ? "workflow.run.trigger" : "workflow.trigger.create"} ${file}`,
    );
  }
  const before = new Set(runIds(lane));
  const output = await agentRuns(lane, `${program.name}-start`, commands.join(" && "));
  const added = () => runIds(lane).filter((id) => !before.has(id));
  if (at !== undefined) await poll(() => added().length >= count, at - Date.now() + 60_000);
  const started = added();
  if (started.length !== count && at === undefined)
    throw new Error(`${started.length} of ${count} runs started: ${output.slice(-2_000)}`);
  return started;
}

function runIds(lane: Lane): string[] {
  return lane.core.read(WORKFLOWS, (db) =>
    db
      .query<{ run_id: string }, []>("SELECT run_id FROM workflow_runs ORDER BY created_at, run_id")
      .all()
      .map((row) => row.run_id),
  );
}

export function readRun(lane: Lane, id: string): Run {
  const row = lane.core.read(WORKFLOWS, (db) =>
    db
      .query<
        { state: string; terminal_detail: string | null; result_json: string | null },
        [string]
      >("SELECT state, terminal_detail, result_json FROM workflow_runs WHERE run_id=?")
      .get(id),
  );
  if (!row) throw new Error(`Workflow run ${id} is gone`);
  return {
    id,
    state: row.state,
    detail: row.terminal_detail,
    result: row.result_json === null ? undefined : JSON.parse(row.result_json),
  };
}

const ENDED = new Set(["succeeded", "failed", "rejected", "cancelled"]);

/** Waits for the runs to end. Returns each as it is when they have ended or the time is up. */
export async function ended(lane: Lane, ids: readonly string[], timeoutMs: number): Promise<Run[]> {
  const read = () => ids.map((id) => readRun(lane, id));
  await poll(
    () => lane.core.exitCode !== null || read().every((run) => ENDED.has(run.state)),
    timeoutMs,
  );
  return read();
}
