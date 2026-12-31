import path from "node:path";
import type { CaseReport, FromWorker, Job, ToWorker } from "./protocol";

/** The slowest cases take half a minute on a quiet machine, and minimizing gives no sign of life for one of them. */
const CASE_LIMIT_MS = 300_000;
/** A worker is replaced after this many batches, so that what a case leaks cannot add up. */
const BATCHES_PER_WORKER = 40;
const WORKER_HEAP_MB = 1_024;

export type JobOutcome = {
  readonly reports: readonly CaseReport[];
  /** Why the job has no complete answer: its process hung or died. */
  readonly failure?: string;
};

type Worker = {
  readonly child: Bun.Subprocess;
  batches: number;
  onMessage: (message: FromWorker) => void;
  readonly ready: Promise<void>;
};

/** Runs jobs in child processes. A job that hangs or kills its process does not affect the others. */
export class WorkerPool implements Disposable {
  readonly #workers: (Worker | undefined)[];

  constructor(
    private readonly root: string,
    readonly size: number,
    private readonly temporary: string,
    private readonly caseLimitMs = CASE_LIMIT_MS,
  ) {
    this.#workers = Array.from({ length: size }, () => undefined);
  }

  /** Jobs that have not finished when the time is over get no outcome. */
  async run(
    batches: readonly (readonly Job[])[],
    timeIsOver?: AbortSignal,
    onOutcome?: (index: number, outcome: JobOutcome) => void,
  ): Promise<Map<number, JobOutcome>> {
    const outcomes = new Map<number, JobOutcome>();
    const settle = (index: number, outcome: JobOutcome): void => {
      outcomes.set(index, outcome);
      onOutcome?.(index, outcome);
    };
    const queue = [...batches];
    await Promise.all(
      this.#workers.map(async (_, slot) => {
        for (let batch = queue.shift(); batch; batch = queue.shift()) {
          let rest: readonly Job[] = batch;
          while (rest.length > 0) {
            rest = await this.#runBatch(slot, rest, settle, timeIsOver);
          }
        }
      }),
    );
    return outcomes;
  }

  /** Returns the jobs that still have to run after one of them took its process down. */
  async #runBatch(
    slot: number,
    jobs: readonly Job[],
    settle: (index: number, outcome: JobOutcome) => void,
    timeIsOver?: AbortSignal,
  ): Promise<readonly Job[]> {
    if (timeIsOver?.aborted) return [];
    const worker = this.#worker(slot);
    await Promise.race([worker.ready, worker.child.exited]);
    if (timeIsOver?.aborted) return [];
    const reports = new Map<number, CaseReport[]>();
    const finished = Promise.withResolvers<string | undefined>();
    let current = jobs[0]!.index;
    let isComplete = false;
    let watchdog = setTimeout(() => {}, 0);
    const watch = (): void => {
      clearTimeout(watchdog);
      watchdog = setTimeout(
        () => finished.resolve(`no progress for ${this.caseLimitMs} ms`),
        this.caseLimitMs,
      );
    };
    watch();
    worker.onMessage = (message) => {
      watch();
      if (message.kind === "started") {
        current = message.index;
        reports.set(current, []);
      }
      if (message.kind === "case") reports.get(message.index)?.push(message.report);
      if (message.kind !== "done") return;
      isComplete = message.index === jobs.at(-1)!.index;
      settle(message.index, { reports: reports.get(message.index) ?? [] });
      if (isComplete) finished.resolve(undefined);
    };
    void worker.child.exited.then((code) => finished.resolve(`its process ended with ${code}`));
    const stop = (): void => finished.resolve(undefined);
    timeIsOver?.addEventListener("abort", stop);
    if (isRunning(worker)) sendJobs(worker, jobs);
    const failure = await finished.promise;
    timeIsOver?.removeEventListener("abort", stop);
    clearTimeout(watchdog);
    if (failure === undefined && !isComplete) {
      this.#retire(slot);
      return [];
    }
    worker.batches += 1;
    if (failure === undefined) {
      if (worker.batches >= BATCHES_PER_WORKER) this.#retire(slot);
      return [];
    }
    this.#retire(slot);
    settle(current, { reports: reports.get(current) ?? [], failure });
    return jobs.slice(jobs.findIndex((job) => job.index === current) + 1);
  }

  #worker(slot: number): Worker {
    const existing = this.#workers[slot];
    if (existing && isRunning(existing)) return existing;
    const ready = Promise.withResolvers<void>();
    const worker: Worker = {
      batches: 0,
      onMessage() {},
      ready: ready.promise,
      child: Bun.spawn(
        ["nice", "-n", "19", process.execPath, "--smol", path.join(this.root, WORKER_MODULE)],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "inherit",
          env: {
            ...process.env,
            TMPDIR: this.temporary,
            BUN_JSC_forceRAMSize: String(WORKER_HEAP_MB * 1024 * 1024),
          },
          serialization: "json",
          ipc: (message: FromWorker) => {
            if (message.kind === "ready") ready.resolve();
            else worker.onMessage(message);
          },
        },
      ),
    };
    this.#workers[slot] = worker;
    return worker;
  }

  #retire(slot: number): void {
    this.#workers[slot]?.child.kill("SIGKILL");
    this.#workers[slot] = undefined;
  }

  [Symbol.dispose](): void {
    for (const slot of this.#workers.keys()) this.#retire(slot);
  }
}

/** Something else on the machine can end a process, also while it waits for work. */
function isRunning({ child }: Worker): boolean {
  return child.exitCode === null && child.signalCode === null;
}

/** The process can also end in this moment. Its end then says why the jobs have no answer. */
function sendJobs({ child }: Worker, jobs: readonly Job[]): void {
  try {
    child.send({ kind: "jobs", jobs } satisfies ToWorker);
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ERR_IPC_CHANNEL_CLOSED") throw error;
  }
}

const WORKER_MODULE = "apps/core/tests/simulation/campaign/worker.ts";
