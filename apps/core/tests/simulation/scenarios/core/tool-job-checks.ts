import type { ToolAgent, ToolPrompt } from "../../models/tools/agent";
import { valueOf } from "../../models/tools/answers";
import type { PromptedCall } from "../../models/tools/prompt";
import type { AskedCall } from "../../models/tools/steps";
import { JobRows, type JobRow } from "./job-rows";
import type { Check, WorkState } from "./state";

/** Within this time, a job can still end by itself before Core stops it. */
const STOP_MS = 10_000;

export type ToolJobCheck = Check & {
  /** What has to happen before the jobs of a case are settled. */
  unfinished(): readonly string[];
  close(): void;
};

/** As `list` of job-service.ts limits it. */
const MOST_LISTED = 50;

/** What `job` says when a model asks for the jobs of its session. */
type JobList = { readonly jobs: readonly { readonly jobId: string; readonly label: string }[] };

/** A command in the background ends once, and the session that started it hears of its end. */
export function toolJobChecks(state: WorkState, agent: ToolAgent): ToolJobCheck {
  const { simulation } = state;
  const stored = new JobRows(state);
  const ends = new Map<string, string>();
  const reported = new Set<string>();
  const listed = new Set<string>();
  /** By the ID of each job that Core has ever stored, its session and the event that stored it. */
  const owners = new Map<string, { readonly session: string; readonly storedIn: number }>();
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

  /** A list has the jobs of its session, also those that have ended, and no others. */
  const requireList = (listing: PromptedCall, { deliveryId, askedIn }: AskedCall): void => {
    const list = valueOf<JobList>(listing);
    const session = agent.steps.runs.findLast((run) => run.deliveryId === deliveryId)?.sessionId;
    if (!list || session === undefined || listed.has(listing.id)) return;
    listed.add(listing.id);
    const names = new Set(list.jobs?.map(({ jobId }) => jobId));
    const wrong = [...names].find((name) => owners.get(name)?.session !== session);
    const missing = stored
      .all()
      .find(
        ({ id, session: owner }) =>
          owner === session && owners.get(id)!.storedIn < askedIn && !names.has(id),
      );
    if (list.jobs && !wrong && (!missing || names.size === MOST_LISTED)) return;
    simulation.violation({
      invariant: "job-list-is-true",
      operation: missing ? "missing" : "wrong",
      detail: `${listing.id} is wrong about ${missing?.id ?? wrong}: ${listing.output?.slice(0, 300)}`,
    });
  };

  const requireLists = ({ calls }: ToolPrompt): void => {
    for (const call of calls) {
      const asked = agent.steps.asked.get(call.id);
      if (asked?.kind === "lists-jobs") requireList(call, asked);
    }
  };

  return {
    check() {
      for (const { id, session } of jobs())
        if (!owners.has(id)) owners.set(id, { session, storedIn: simulation.executed });
      for (const prompt of agent.prompts.slice(prompts)) {
        for (const id of prompt.endedJobs) reported.add(id);
        requireLists(prompt);
      }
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
