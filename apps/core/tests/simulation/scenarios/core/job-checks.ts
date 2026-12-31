import { type JobNews, type SimulatedJob, type SimulatedJobs } from "../../models/jobs";
import { NO_REPLY } from "../../models/model-speech";
import type { Generation } from "../../engine/simulation";
import { Deadlines } from "./deadline";
import type { JobUsers } from "./job-users";
import { JobRows, type JobRow } from "./job-rows";
import { KNOWN_FAULTS, lostItsJournal } from "./known-faults";
import type { Check, JobState, RunRequest } from "./state";

/** Core gives a process 2 s to end by itself, 3 s for its output, and then looks after what it left. */
const ENDS_WITHIN_MS = 7_000;
/** What the life before has left is killed at once. */
const IS_KILLED_WITHIN_MS = 1_000;
/** The case waits for a job that ends by itself in this time, so that its end finds an idle session. */
const WORTH_WAITING_MS = 40_000;
/** When Core tries to wake a session, from 250 ms after the end of a job. As in job-domain.ts. */
const WAKES_AFTER_MS = [250, 5_250, 35_250, 155_250, 755_250];
const ACTIVE: ReadonlySet<string> = new Set(["starting", "running"]);

export type JobCheck = Check & { unfinished(): readonly string[]; close(): void };

const ENDED_EARLY = "[Output capture ended early";

/** A background job runs once, ends when it should, and its end reaches the model. */
export function jobChecks(
  state: JobState,
  jobs: SimulatedJobs,
  people: Pick<JobUsers, "look">,
  options: { readonly isDiskSlow?: boolean } = {},
): JobCheck {
  const { simulation, model, requests, cancelled } = state;
  const stored = new JobRows(state);
  let heard = 0;
  /** When Core stored the end of a job. */
  const finished = new Map<string, number>();
  const wakes = new Deadlines(simulation);
  /** Since when Core could have told an idle session, by what kept it from that. */
  let idleSince = 0;
  let lastLife: Generation | undefined;
  const acknowledged = new Set<string>();
  /** Since when a process should be gone. */
  const unwanted = new Map<number, number>();

  const violation = (invariant: string, operation: string, detail: string): never =>
    simulation.violation({ invariant, operation, detail });

  const rows = (): readonly JobRow[] => stored.all();

  /** A tool call that Core repeats gets the job that it has. */
  const requireOneLaunch = (job: SimulatedJob): void => {
    const { length } = jobs.processesOf(job.name);
    if (length > 1) violation("job-is-launched-once", job.mode, `${job.name} runs ${length} times`);
  };

  /** The end that Core stores is the one that the process had. */
  const requireTrueEnd = (row: JobRow): void => {
    if (ACTIVE.has(row.status) || finished.has(row.id)) return;
    finished.set(row.id, simulation.now);
    simulation.note(`${row.label} is ${row.status} ${row.stopReason ?? ""}`);
    const [child] = jobs.processesOf(row.label);
    if (row.status !== "exited") return;
    if (child?.isReported && child.exitCode === row.exitCode) return;
    violation(
      "job-end-is-true",
      row.mode,
      `${row.label} ended with ${row.exitCode} for Core, but its process with ${child?.exitCode}`,
    );
  };

  /** What the model reads of a job is what became of it. */
  const requireTrueNews = (news: JobNews, row: JobRow | undefined): void => {
    // Core forgets an ended job after days.
    if (!row && finished.has(news.jobId)) return;
    if (!row) return violation("job-news-is-true", "job", `The model hears of ${news.name}`);
    if (news.status !== row.status || news.exitCode !== row.exitCode)
      violation(
        "job-news-is-true",
        "end",
        `${news.name} is ${news.status} ${news.exitCode} for the model, but ${row.status} ${row.exitCode} for Core`,
      );
    // Core does not wait for a slow disk for ever, and says so.
    if (options.isDiskSlow && news.outputTail.includes(ENDED_EARLY)) return;
    if (news.status === "exited" && !news.outputTail.endsWith(`${news.name} is through\n`)) {
      const [child] = jobs.processesOf(news.name);
      if (child?.exitCode === child?.program.exitCode)
        violation(
          "job-news-is-true",
          "output",
          `The model does not see how the output of ${news.name} ends: ${JSON.stringify(news.outputTail.slice(-80))}`,
        );
    }
  };

  /** Whether the history can have it from a request that was cancelled, or cut off while a model read it. */
  const wasCutOff = ({ call, jobId }: JobNews): boolean => {
    if (!KNOWN_FAULTS.has("unread-job-news-comes-again")) return false;
    const channel = requests.get(call.deliveryId)?.channel;
    const wasCancelled = [...requests.values()].some(
      (request) =>
        request.channel === channel &&
        request.outcome?.kind === "cancelled" &&
        request.endedAt! >= finished.get(jobId)!,
    );
    if (wasCancelled) return true;
    return jobs.news.some(
      (other) =>
        other.jobId === jobId && other.call.deliveryId !== call.deliveryId && !other.call.complete,
    );
  };

  /** Whether Core ended while the run was under way. It then goes on from what it had stored, and asks again. */
  const wentOn = ({ call, jobId }: JobNews): boolean =>
    jobs.news.some(
      (other) =>
        other.jobId === jobId &&
        other.call.deliveryId === call.deliveryId &&
        other.call.generation !== call.generation,
    );

  /** Whether a model had nothing to say about it. The history keeps the news, but not that silence. */
  const wasMetWithSilence = ({ call, jobId }: JobNews): boolean =>
    jobs.news.some(
      (other) =>
        other.jobId === jobId &&
        other.call !== call &&
        other.call.complete &&
        (other.call.answer === NO_REPLY || other.call.answer === ""),
    );

  const requireNoRepetition = (news: JobNews): void => {
    const { call, name, jobId, isFresh } = news;
    const same = jobs.news.filter((other) => other.call === call && other.jobId === jobId);
    if (same.length > 1 && !wasCutOff(news))
      violation("job-news-comes-once", "prompt", `One prompt tells of ${name} twice`);
    if (!isFresh || !acknowledged.has(jobId) || wasMetWithSilence(news)) return;
    if (!wentOn(news) && !wasCutOff(news))
      violation(
        "job-news-comes-once",
        "after it was taken",
        `A model hears of the end of ${name} again, which Core has marked as told`,
      );
  };

  /** Core forgets an event only when a model has read it. */
  const requireReader = (row: JobRow): void => {
    if (row.delivery !== "acknowledged" || acknowledged.has(row.id)) return;
    acknowledged.add(row.id);
    const isRead = jobs.news.some(({ jobId, call }) => jobId === row.id && call.complete);
    if (!isRead)
      violation(
        "job-news-reaches-a-model",
        row.mode,
        `Core has marked the end of ${row.label} as told, but no model has read it`,
      );
  };

  const modelHeard = (job: SimulatedJob, request: RunRequest): boolean => {
    const last = model.calls.findLast(
      ({ deliveryId, complete }) => deliveryId === request.id && complete,
    );
    // Without the result of the tool, the model does not know that it has a job.
    if (!last?.results.includes(job.toolCallId)) return true;
    return jobs.news.some(({ call, name }) => call === last && name === job.name);
  };

  /** Whether another request has taken the end of the job. */
  const isTaken = ({ id }: JobRow, request: RunRequest): boolean =>
    KNOWN_FAULTS.has("job-news-goes-to-another-request") &&
    jobs.news.some(
      ({ jobId, call }) => jobId === id && call.complete && call.deliveryId !== request.id,
    );

  /** Whether the run has heard of the end, and went on after a restart from what it had stored before that. */
  const isForgotten = (job: SimulatedJob, request: RunRequest): boolean => {
    if (!KNOWN_FAULTS.has("told-job-news-is-lost-by-a-restart")) return false;
    const last = model.calls.findLast(({ deliveryId }) => deliveryId === request.id);
    return jobs.news.some(
      ({ call, name }) =>
        name === job.name &&
        call.deliveryId === request.id &&
        call.complete &&
        call.generation !== last?.generation,
    );
  };

  /** A request ends only after its await jobs, and with the knowledge of how they ended. */
  const requireAwaited = (row: JobRow): void => {
    if (row.mode !== "await") return;
    const request = requests.get(row.deliveryId ?? "");
    if (
      request?.outcome?.kind !== "completed" ||
      request.outcome.code ||
      cancelled.has(request.requestId)
    )
      return;
    if (checked.has(row.id)) return;
    checked.add(row.id);
    if (jobs.stopped.has(row.id) || row.status === "failed") return;
    const job = jobs.jobs.get(row.label)!;
    if (modelHeard(job, request) || isTaken(row, request) || isForgotten(job, request)) return;
    if (lostItsJournal(state, request.id)) return;
    violation(
      "awaited-job-is-heard",
      row.status,
      `${request.inputs.join(" ")} is completed, but its last model call knows nothing of the end of ${row.label}`,
    );
  };
  const checked = new Set<string>();

  /** Whether Core still has a reason to let a process run. */
  const isWanted = (row: JobRow | undefined): boolean => {
    if (!row) return false;
    if (!ACTIVE.has(row.status)) return false;
    return row.mode === "service" || !requests.get(row.deliveryId ?? "")?.outcome;
  };

  const requireNoOrphan = (known: readonly JobRow[], core: Generation): void => {
    for (const { pid, program, generation } of jobs.processes.alive) {
      const row = known.find(({ label }) => label === program.name);
      // A Core that crashed before it stored the ID of the process cannot find it again.
      if (generation !== core && row?.pid !== pid) continue;
      if (generation === core && isWanted(row)) {
        unwanted.delete(pid);
        continue;
      }
      const since = Math.max(unwanted.get(pid) ?? simulation.now, simulation.disturbedUntil);
      if (!unwanted.has(pid)) unwanted.set(pid, simulation.now);
      const limit = generation === core ? ENDS_WITHIN_MS : IS_KILLED_WITHIN_MS;
      if (simulation.now <= since + limit) continue;
      violation(
        "job-leaves-no-process",
        `${row?.mode} ${row?.status}`,
        `${program.name} still runs, although its job is ${row?.status} ${row?.stopReason ?? ""}`,
      );
    }
  };

  /** An idle session hears of the end at once. Core tries again only later when a fault held up the wake. */
  const requireWake = (row: JobRow): void => {
    const since = Math.max(finished.get(row.id) ?? simulation.now, idleSince);
    const tries = WAKES_AFTER_MS.map((delay) => since + delay);
    const nextTry = tries.find((at) => at > simulation.disturbedUntil) ?? Number.POSITIVE_INFINITY;
    wakes.require(
      row.id,
      !stored.waitsForWake(row),
      () =>
        violation(
          "ended-job-wakes-its-session",
          row.mode,
          `Nobody hears of the end of ${row.label}`,
        ),
      nextTry,
    );
  };

  return {
    check() {
      people.look();
      const known = rows();
      const live = state.live?.generation;
      if (live !== lastLife || state.isBusy) idleSince = simulation.now;
      lastLife = live;
      for (const job of jobs.jobs.values()) requireOneLaunch(job);
      for (const news of jobs.news.slice(heard)) {
        heard += 1;
        requireTrueNews(
          news,
          known.find(({ id }) => id === news.jobId),
        );
        requireNoRepetition(news);
      }
      for (const row of known) {
        requireTrueEnd(row);
        requireReader(row);
        requireAwaited(row);
        if (live?.alive) requireWake(row);
      }
      if (live?.alive) requireNoOrphan(known, live);
    },
    unfinished: () => [
      ...rows()
        .filter(({ label, status }) => {
          const [child] = jobs.processesOf(label);
          return ACTIVE.has(status) && child?.endedAt !== undefined;
        })
        .map(({ label }) => `Core has not stored the end of ${label}`),
      ...rows()
        .filter((row) => stored.waitsForWake(row))
        .map(({ label }) => `nobody has heard of the end of ${label}`),
      ...jobs.processes.alive
        .filter(
          ({ pid, program }) =>
            unwanted.has(pid) || (program.ms ?? Number.POSITIVE_INFINITY) <= WORTH_WAITING_MS,
        )
        .map(({ program }) => `${program.name} still runs`),
    ],
    close() {
      stored.close();
    },
  };
}
