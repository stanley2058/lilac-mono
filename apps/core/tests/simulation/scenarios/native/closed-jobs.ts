import type { ToolAgent } from "../../models/tools/agent";
import { mustHaveStopped } from "../core/deadline";
import { JobRows, type JobRow } from "../core/job-rows";
import type { Check } from "../core/state";
import type { NativeState } from "./state";

/** Core gives a command 2 s to end by itself, 3 s for its output, and then looks after what it left. */
const ENDS_WITHIN_MS = 7_000;
const ACTIVE: ReadonlySet<string> = new Set(["starting", "running"]);

/**
 * The jobs of a conversation end when a user archives or deletes it, and those of a turn when a rewind takes that away.
 * No later prompt tells of them.
 */
export class ClosedJobs implements Check {
  readonly #rows: JobRows;
  readonly #archived = new Set<string>();
  /** By job, since when it has no place any more. */
  readonly #closedAt = new Map<string, number>();
  /** Until when Core last waited, such as for the lock of a database. */
  #heldUntil = 0;
  #prompts = 0;

  constructor(
    private readonly state: NativeState,
    private readonly agent: ToolAgent,
  ) {
    this.#rows = new JobRows(state);
  }

  #all(): readonly JobRow[] {
    return this.agent.steps.hasJobs ? this.#rows.all() : [];
  }

  #inputOf({ deliveryId }: JobRow) {
    const request = this.state.requests.get(deliveryId ?? "");
    return request && this.state.inputOf(request);
  }

  /** The first generation of the conversation without the job. */
  #discardedIn(job: JobRow): number | undefined {
    return this.state.history.discarded.get(this.#inputOf(job)?.turnId ?? "");
  }

  /** A conversation that comes back can have jobs again, so only those from before count. */
  #look(jobs: readonly JobRow[]): void {
    const { history, simulation } = this.state;
    const closes = (threadId: string): void => {
      for (const job of jobs)
        if (this.#inputOf(job)?.threadId === threadId && !this.#closedAt.has(job.id))
          this.#closedAt.set(job.id, simulation.now);
    };
    for (const { id, archived, deleted } of history.threads.values()) {
      if (!archived && !deleted) {
        this.#archived.delete(id);
        continue;
      }
      if (this.#archived.has(id)) continue;
      this.#archived.add(id);
      closes(id);
    }
    for (const job of jobs)
      if (this.#discardedIn(job) !== undefined && !this.#closedAt.has(job.id))
        this.#closedAt.set(job.id, simulation.now);
  }

  check(): void {
    const { simulation } = this.state;
    const jobs = this.#all();
    this.#look(jobs);
    const core = this.state.live?.generation;
    if (!core?.alive) return this.#requireSilence(jobs);
    if (core.blockedUntil > simulation.now) this.#heldUntil = core.blockedUntil;
    for (const job of jobs) {
      const closedAt = this.#closedAt.get(job.id);
      if (closedAt === undefined || !ACTIVE.has(job.status)) continue;
      const since = Math.max(closedAt, this.#heldUntil);
      if (!mustHaveStopped(simulation, core, since, ENDS_WITHIN_MS)) continue;
      simulation.violation({
        invariant: "closed-conversation-ends-its-jobs",
        operation: job.mode,
        detail: `${job.id} is ${job.status}, although its conversation is closed or rewound`,
      });
    }
    this.#requireSilence(jobs);
  }

  unfinished(): readonly string[] {
    return this.#all()
      .filter(({ id, status }) => this.#closedAt.has(id) && ACTIVE.has(status))
      .map(({ id }) => `${id} has lost its conversation`);
  }

  #requireSilence(jobs: readonly JobRow[]): void {
    const { simulation, requests } = this.state;
    for (const { call, endedJobs } of this.agent.prompts.slice(this.#prompts)) {
      this.#prompts += 1;
      const request = requests.get(call.deliveryId);
      const own = request && this.state.inputOf(request);
      if (!own) continue;
      const gone = jobs.find(
        (job) =>
          endedJobs.includes(job.id) &&
          own.historyGeneration >= (this.#discardedIn(job) ?? Number.POSITIVE_INFINITY),
      );
      if (!gone) continue;
      simulation.violation({
        invariant: "a-rewind-takes-its-jobs",
        operation: "prompt",
        detail: `A prompt tells of ${gone.id}, although a rewind has taken it away`,
      });
    }
  }

  close(): void {
    this.#rows.close();
  }
}
