import type { ToolAgent } from "../../models/tools/agent";
import { JobRows, type JobRow } from "./job-rows";
import type { Check, CoreState } from "./state";

/** Within this time, a job can still end by itself before Core stops it. */
const STOP_MS = 10_000;

export type ToolJobCheck = Check & {
  /** What has to happen before the jobs of a case are settled. */
  unfinished(): readonly string[];
  close(): void;
};

/** A command in the background ends once, and the session that started it hears of its end. */
export function toolJobChecks(state: CoreState, agent: ToolAgent): ToolJobCheck {
  const { simulation } = state;
  const stored = new JobRows(state);
  const ends = new Map<string, string>();
  const reported = new Set<string>();
  const unawaitedSince = new Map<string, number>();
  let prompts = 0;

  // Most cases have none, and look at them after each event.
  const jobs = (): readonly JobRow[] => (agent.steps.hasJobs ? stored.all() : []);
  const isActive = ({ status }: JobRow): boolean => status === "starting" || status === "running";
  const violate = (invariant: string, { id, status }: JobRow, detail: string): void =>
    simulation.violation({ invariant, operation: status, detail: `${id} ${detail}` });

  /** Core stops a job when the request that waits for it ends otherwise, as by a cancel. */
  const requireStop = (job: JobRow): void => {
    const rows = state.rows().filter(({ id }) => id === job.deliveryId);
    if (rows.length === 0 || rows.some((row) => row.state !== "terminal")) return;
    const since = unawaitedSince.get(job.id) ?? simulation.now;
    unawaitedSince.set(job.id, since);
    if (job.status === "exited" && simulation.now - since > STOP_MS)
      violate("job-ends-with-its-request", job, `ran on for ${simulation.now - since} ms`);
  };

  return {
    check() {
      for (const { endedJobs } of agent.prompts.slice(prompts))
        for (const id of endedJobs) reported.add(id);
      prompts = agent.prompts.length;
      for (const job of jobs()) {
        const end = ends.get(job.id);
        if (end && end !== job.status)
          violate("job-end-is-final", job, `went from ${end} to ${job.status}`);
        if (job.mode === "await" && !end) requireStop(job);
        if (isActive(job)) continue;
        ends.set(job.id, job.status);
        if (job.delivery === "acknowledged" && !reported.has(job.id))
          violate("job-end-is-told", job, "counts as reported, but no prompt has its end");
      }
    },
    unfinished: () =>
      jobs()
        .filter((job) => isActive(job) || stored.waitsForWake(job))
        .map(({ id, status, delivery }) => `${id} is ${status}, and its report is ${delivery}`),
    close: () => stored.close(),
  };
}
