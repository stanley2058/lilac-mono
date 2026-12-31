import type { Domain } from "../../engine/decisions";
import type { SimulatedJobs } from "../../models/jobs";
import type { Check } from "../core/state";
import type { NativeState } from "./state";

/** Core gives a process 2 s to end by itself, 3 s for its output, and then looks after what it left. */
const ENDS_WITHIN_MS = 7_000;
const INTERRUPTS: Domain = ["no", "restart"];

/**
 * Who archives a conversation ends the jobs that it has then, and the news of them that no model has read. A run that
 * goes on hears of neither.
 */
export class ArchivedJobs {
  readonly #threads = new Set<string>();
  readonly #jobs = new Set<string>();

  constructor(
    private readonly state: Pick<NativeState, "history" | "threadOf">,
    private readonly jobs: Pick<SimulatedJobs, "jobs">,
  ) {}

  has(name: string): boolean {
    return this.#jobs.has(name);
  }

  look(): void {
    for (const { id, archived } of this.state.history.threads.values()) {
      if (!archived) {
        this.#threads.delete(id);
        continue;
      }
      if (this.#threads.has(id)) continue;
      this.#threads.add(id);
      for (const { name, message } of this.jobs.jobs.values())
        if (this.state.threadOf(message) === id) this.#jobs.add(name);
    }
  }
}

/** A rewind takes away the jobs of its turns with them: they end, and no later prompt tells of them. */
export class DiscardedJobs implements Check {
  #news = 0;
  /** Since when a job has no place in its conversation any more. */
  readonly #discardedAt = new Map<string, number>();
  readonly #rewinds = new Set<string>();

  constructor(
    private readonly state: NativeState,
    private readonly jobs: SimulatedJobs,
    private readonly restart: () => void,
  ) {}

  /** The first generation of the conversation without the job. */
  #discardedIn(message: string): number | undefined {
    const { inputs, discarded } = this.state.history;
    const input = inputs.find(({ text }) => text.split(/[ ,]/u)[0] === message);
    return discarded.get(input?.turnId ?? "");
  }

  /** Core can end while a rewind still waits for the jobs, which takes too little time for the other faults. */
  #interrupt(): void {
    const { simulation, history } = this.state;
    for (const { id, mutationPending, historyGeneration } of history.threads.values()) {
      const rewind = `${history.order.indexOf(id) + 1}/${historyGeneration}`;
      if (!mutationPending || this.#rewinds.has(rewind)) continue;
      const hasJobs = [...this.jobs.jobs.values()].some(
        ({ message }) =>
          this.#discardedIn(message) !== undefined && this.state.threadOf(message) === id,
      );
      if (!hasJobs) continue;
      this.#rewinds.add(rewind);
      if (simulation.choose(`interrupt:rewind(${rewind})`, INTERRUPTS) !== "no") this.restart();
    }
  }

  check(): void {
    const { simulation, requests } = this.state;
    this.#interrupt();
    for (const { name, message } of this.jobs.jobs.values()) {
      if (this.#discardedIn(message) === undefined) continue;
      const discardedAt = this.#discardedAt.get(name) ?? simulation.now;
      this.#discardedAt.set(name, discardedAt);
      if (simulation.now <= Math.max(discardedAt, simulation.disturbedUntil) + ENDS_WITHIN_MS)
        continue;
      if (this.jobs.processesOf(name).every(({ endedAt }) => endedAt !== undefined)) continue;
      simulation.violation({
        invariant: "a-rewind-takes-its-jobs",
        operation: "process",
        detail: `${name} still runs, although a rewind has taken ${message} away`,
      });
    }
    for (const { call, name } of this.jobs.news.slice(this.#news)) {
      this.#news += 1;
      const request = requests.get(call.deliveryId);
      const own = request && this.state.inputOf(request);
      const message = this.jobs.jobs.get(name)?.message ?? "";
      const discardedIn = this.#discardedIn(message);
      if (!own || discardedIn === undefined || own.historyGeneration < discardedIn) continue;
      simulation.violation({
        invariant: "a-rewind-takes-its-jobs",
        operation: "prompt",
        detail: `A prompt tells of ${name}, although a rewind has taken it away`,
      });
    }
  }
}
