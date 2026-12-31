import type { Domain } from "../../engine/decisions";
import type { Generation } from "../../engine/simulation";
import type { SimulatedJobs } from "../../models/jobs";
import type { StoredInput } from "../../models/native-history";
import type { Check } from "../core/state";
import { hasRefusedJobs, isBeforeItsRewind } from "./known-faults";
import type { NativeState } from "./state";

/** Core gives a process 2 s to end by itself, 3 s for its output, and then looks after what it left. */
const ENDS_WITHIN_MS = 7_000;
type Discarded = {
  readonly at: number;
  readonly core: Generation | undefined;
  readonly failed: number;
};
const INTERRUPTS: Domain = ["no", "restart"];

/** A rewind takes away the jobs of its turns with them: they end, and no later prompt tells of them. */
export class DiscardedJobs implements Check {
  #news = 0;
  /** Since when a job has no place in its conversation any more, and what its Core had failed to store until then. */
  readonly #discardedAt = new Map<string, Discarded>();
  readonly #refused = new Set<string>();
  /** When each job began, by the clock of Core. */
  readonly #createdAt = new Map<string, number>();
  readonly #rewinds = new Set<string>();

  constructor(
    private readonly state: NativeState,
    private readonly jobs: SimulatedJobs,
    private readonly restart: () => void,
  ) {}

  #inputOf(message: string): StoredInput | undefined {
    return this.state.history.inputs.find(({ text }) => text.split(/[ ,]/u)[0] === message);
  }

  /** The first generation of the conversation without the job. */
  #discardedIn(message: string): number | undefined {
    return this.state.history.discarded.get(this.#inputOf(message)?.turnId ?? "");
  }

  #isMissed(name: string, message: string): boolean {
    const input = this.#inputOf(message);
    const createdAt = this.#createdAt.get(name);
    if (!input || createdAt === undefined) return false;
    return isBeforeItsRewind(this.state, input, createdAt);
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

  #now(): Discarded {
    const { simulation, core } = this.state;
    return { at: simulation.now, core, failed: core?.failedStatements.length ?? 0 };
  }

  check(): void {
    const { simulation, requests } = this.state;
    this.#interrupt();
    for (const { name, message } of this.jobs.jobs.values()) {
      const { core } = this.state;
      const createdAt = this.#createdAt.get(name);
      // Core stores the job a moment later, just before it starts the process. The clock can jump between the two.
      if (core && (createdAt === undefined || this.jobs.processesOf(name).length === 0))
        this.#createdAt.set(name, Math.min(createdAt ?? Infinity, core.wallNow()));
      if (this.#discardedIn(message) === undefined || this.#isMissed(name, message)) continue;
      const discarded = this.#discardedAt.get(name) ?? this.#now();
      this.#discardedAt.set(name, discarded);
      if (hasRefusedJobs(core, core === discarded.core ? discarded.failed : 0))
        this.#refused.add(name);
      if (simulation.now <= Math.max(discarded.at, simulation.disturbedUntil) + ENDS_WITHIN_MS)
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
      if (this.#refused.has(name) || this.#isMissed(name, message)) continue;
      simulation.violation({
        invariant: "a-rewind-takes-its-jobs",
        operation: "prompt",
        detail: `A prompt tells of ${name}, although a rewind has taken it away`,
      });
    }
  }
}
