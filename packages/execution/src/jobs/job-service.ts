import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { open, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";

import type { CommandSpec, RunnerProcess } from "@stanley2058/lilac-remote-runner";
import { createLogger, formatTaggedErrorForLog } from "@stanley2058/lilac-utils";
import { Result, TaggedError, type Panic, type Result as ResultType } from "better-result";

import {
  captureRuntimeError,
  projectCapturedRuntimeError,
} from "@stanley2058/lilac-utils/runtime-error-format";
import { createBashOutputSanitizer } from "../bash-output-sanitizer";
import {
  describeStartFailure,
  describeUnreportedEnd,
  killCommand,
  stopCommand,
  releaseIfStuck,
  runnerFor,
  type CommandHandle,
  type CommandTarget,
} from "../command-target";
import { redactSecrets } from "@stanley2058/lilac-tool-results/secret-redaction";
import {
  JOB_LIMITS,
  canWakeJobPlatform,
  isJobActive,
  jobPlatformSchema,
  jobLogFileName,
  type JobEvent,
  type JobMode,
  type JobOwner,
  type JobPlatform,
  type JobRecord,
  type JobStatus,
  type JobStopReason,
} from "./job-domain";
import {
  JobOutputLog,
  MAX_CHARACTER_REST_BYTES,
  PendingJobOutput,
  decodeOutputPage,
} from "./job-output-log";
import type { FinishJobInput, JobStoreError, ReserveJobInput, SqliteJobStore } from "./job-store";

const logger = createLogger({ module: "background-jobs" });

export class JobCapacityExceeded extends TaggedError("JobCapacityExceeded")<{
  readonly message: string;
}> {}

export class JobSpawnFailed extends TaggedError("JobSpawnFailed")<{
  readonly message: string;
}> {}

export class JobNotFound extends TaggedError("JobNotFound")<{
  readonly message: string;
}> {}

export class JobOutputReadFailed extends TaggedError("JobOutputReadFailed")<{
  readonly message: string;
}> {}

export type JobServiceError =
  | JobStoreError
  | JobCapacityExceeded
  | JobSpawnFailed
  | JobNotFound
  | JobOutputReadFailed;

/** Runs in its own process group with the environment of a foreground command. */
export type JobProcessLaunch = {
  readonly kind: "process";
  readonly target: CommandTarget;
  readonly spec: CommandSpec;
  /** Names the host too when the command runs on an SSH host. */
  readonly cwd: string;
  readonly literalSecrets: readonly string[];
  readonly redactedCommand: string;
};

export type JobInProcessOutput = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
};

/** A command Core runs itself, such as restricted Bash. It ends when `signal` aborts. */
export type JobInProcessLaunch = {
  readonly kind: "in-process";
  readonly cwd: string;
  readonly redactedCommand: string;
  readonly run: (signal: AbortSignal) => Promise<JobInProcessOutput>;
};

export type JobLaunch = JobProcessLaunch | JobInProcessLaunch;

export type StartJobInput = {
  readonly owner: JobOwner;
  readonly toolCallId: string;
  readonly mode: JobMode;
  readonly label: string;
  readonly timeoutMs?: number;
  readonly launch: JobLaunch;
};

export type JobCaptureOutcome =
  | { readonly kind: "complete" }
  | { readonly kind: "incomplete" }
  | { readonly kind: "panic"; readonly panic: Panic };

export type JobProcess = {
  /** The job releases it. */
  readonly command: CommandHandle;
  readonly isRemote: boolean;
  /** Never rejects. */
  readonly outputEnded: Promise<JobCaptureOutcome>;
  /** Foreground Bash hands over its readers with the command, including any child writers. */
  readonly stopCapture?: () => void;
};

export type AdoptJobInput = {
  readonly owner: JobOwner;
  readonly toolCallId: string;
  readonly label: string;
  readonly redactedCommand: string;
  readonly cwd: string;
  readonly startedAt: number;
  /** Counted from `startedAt`. */
  readonly timeoutMs?: number;
  readonly process: JobProcess;
};

/** A running foreground command that can become an await job. */
export type JobCandidate = {
  readonly output: Pick<PendingJobOutput, "append">;
  /** Runs before `adopt`. False when the output could not be kept. */
  readonly prepare: () => Promise<boolean>;
  /**
   * Synchronous, so nothing can cancel the command while it changes owner. After an error the
   * caller still owns the process.
   */
  readonly adopt: (input: AdoptJobInput) => ResultType<JobRecord, JobServiceError>;
  /** Call it when the command ended without becoming a job. */
  readonly discard: () => Promise<void>;
};

export type JobOutputRead = {
  readonly output: string;
  readonly totalBytes: number;
  readonly returnedFromByte: number;
  readonly captureTruncated: boolean;
};

/** The run that asks for events, with the ones that it has read but not acknowledged. */
export type JobEventReader = {
  readonly requestId: string;
  readonly read: ReadonlySet<string>;
};

export type JobWakeDelivery = "accepted" | "unavailable" | "abandon";

/** Job events reach the model from the job store. */
export type JobWakePort = {
  readonly deliver: (input: {
    readonly wakeId: string;
    readonly sessionId: string;
    readonly jobs: readonly JobRecord[];
  }) => Promise<ResultType<JobWakeDelivery, Error>>;
  /** Whether the run of an accepted wake is still to come or has not ended. */
  readonly isUnfinished: (input: {
    readonly wakeId: string;
    readonly sessionId: string;
    readonly platform: JobRecord["platform"];
  }) => ResultType<boolean, Error>;
};

type RequestedStop = {
  readonly status: Extract<JobStatus, "stopped" | "timed_out">;
  readonly stopReason: JobStopReason;
  readonly delivery: "pending" | "suppressed";
};

const DEADLINE_STOP: RequestedStop = {
  status: "timed_out",
  stopReason: "time_limit",
  delivery: "pending",
};

type WakeTimer = {
  readonly timer: ReturnType<typeof setTimeout>;
  readonly isRetry: boolean;
};

/** The last wake of a session whose jobs it has not told of yet. */
type SessionWake = {
  readonly wakeId: string;
  /** A wake that no surface has taken is sent again under its own ID. */
  isAccepted: boolean;
  /** How often no surface has taken it. */
  refusals: number;
  /** How many wakes in a row a surface has taken without telling of the jobs, with this one. */
  readonly untold: number;
};

/** A command whose host has not answered yet. */
type StartingJob = {
  readonly controller: AbortController;
  readonly done: Promise<void>;
  requestedStop: RequestedStop | null;
};

type RunningJob = {
  readonly jobId: string;
  /** A process gets SIGTERM, and an in-process command is aborted. */
  readonly terminate: () => void;
  /** In-process commands have nothing more to force. */
  readonly kill: () => void;
  readonly done: Promise<void>;
  requestedStop: RequestedStop | null;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
  hardKillTimer: ReturnType<typeof setTimeout> | null;
};

export function resolveJobTimeoutMs(mode: JobMode, requested: number | undefined): number {
  if (requested === undefined) {
    return mode === "await" ? JOB_LIMITS.awaitDefaultTimeoutMs : JOB_LIMITS.serviceDefaultTimeoutMs;
  }
  return Math.min(Math.max(requested, 1), JOB_LIMITS.maxTimeoutMs);
}

function readProcessStartTicks(pid: number): string | null {
  // Field 22 of /proc/<pid>/stat. The command field can contain spaces, so count from its end.
  return Result.try({
    try: () => {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return fields[19] ?? null;
    },
    catch: () => null,
  }).unwrapOr(null);
}

function signalProcessGroup(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  // A process that already exited makes this fail, and that is the wanted end state.
  Result.try({ try: () => process.kill(-pid, signal), catch: () => null });
}

/**
 * Only a local process ID is stored, because the next Core kills what it finds under it. A remote
 * command ends with the connection.
 */
function storedProcess({ command, isRemote }: JobProcess): {
  readonly pid: number | null;
  readonly processStartTicks: string | null;
} {
  if (isRemote) return { pid: null, processStartTicks: null };
  return { pid: command.pid, processStartTicks: readProcessStartTicks(command.pid) };
}

async function closeLog(handle: FileHandle): Promise<void> {
  await Result.tryPromise({ try: () => handle.close(), catch: captureRuntimeError });
}

const UNREADABLE_OUTPUT_NOTE = "[Job output could not be read]";
const PENDING_LOG_SUFFIX = ".part";

function createJobId(): string {
  return `job_${crypto.randomUUID().replaceAll("-", "")}`;
}

function jobLogFields(job: JobRecord) {
  return {
    jobId: job.jobId,
    mode: job.mode,
    requestId: job.requestId,
    sessionId: job.sessionId,
    toolCallId: job.toolCallId,
  };
}

function logStoreFailure(operation: string, error: JobStoreError): void {
  logger.error("job store operation failed", {
    operation,
    ...formatTaggedErrorForLog(error),
  });
}

export class JobService {
  readonly #store: SqliteJobStore;
  readonly #logDir: string;
  readonly #now: () => number;
  readonly #starting = new Map<string, StartingJob>();
  readonly #running = new Map<string, RunningJob>();
  readonly #listeners = new Set<() => void>();
  readonly #wakeTimers = new Map<string, WakeTimer>();
  readonly #wakes = new Map<string, SessionWake>();
  readonly #wakeRetryDelaysMs: readonly number[];
  readonly #maxOutputBytes: number;
  readonly #reportPanic: (panic: Panic) => void;
  readonly #unfinishedRequestIds: () => ResultType<readonly string[], Error>;
  /** The jobs of this process, which are not lost while the store still has those of the last one. */
  readonly #ownJobIds = new Set<string>();
  readonly #unstoredEnds = new Map<string, { readonly job: JobRecord; ending: FinishJobInput }>();
  #hasUnreadLosses = false;
  #hasUnreadSessions = false;
  #storeRetryTimer: ReturnType<typeof setTimeout> | null = null;
  #wakePort: JobWakePort | null = null;
  #isSessionBusy: (sessionId: string) => boolean = () => false;
  #closing = false;
  #retentionTimer: ReturnType<typeof setInterval> | null = null;

  constructor(input: {
    readonly store: SqliteJobStore;
    readonly logDir: string;
    readonly now?: () => number;
    readonly wakeRetryDelaysMs?: readonly number[];
    readonly maxOutputBytes?: number;
    readonly reportPanic?: (panic: Panic) => void;
    /** The requests whose end is not stored. Only they hear of the end of their await jobs. */
    readonly unfinishedRequestIds?: () => ResultType<readonly string[], Error>;
  }) {
    this.#unfinishedRequestIds = input.unfinishedRequestIds ?? (() => Result.ok([]));
    this.#reportPanic =
      input.reportPanic ?? ((panic) => logger.error("job defect", formatTaggedErrorForLog(panic)));
    this.#wakeRetryDelaysMs = input.wakeRetryDelaysMs ?? JOB_LIMITS.wakeRetryDelaysMs;
    this.#maxOutputBytes = input.maxOutputBytes ?? JOB_LIMITS.maxOutputBytes;
    this.#store = input.store;
    this.#logDir = input.logDir;
    this.#now = input.now ?? Date.now;
    mkdirSync(this.#logDir, { recursive: true, mode: 0o700 });
  }

  supports(platform: string): platform is JobPlatform {
    return (jobPlatformSchema.options as readonly string[]).includes(platform);
  }

  /**
   * Runs before the agent runner resumes recovered work. Every job the previous process owned is
   * gone from this process's control, so it is killed when still identifiable and reported lost.
   * A launch that crashed before recording its PID cannot be identified and may leave an orphan.
   */
  reconcileAfterRestart(): void {
    this.#endLostJobs();
    this.#deletePendingLogs();
    this.#deleteExpired();
  }

  #endLostJobs(): void {
    const active = this.#store.listActive().match({
      ok: (jobs) => jobs,
      err: (error) => (logStoreFailure("reconcile", error), null),
    });
    this.#hasUnreadLosses = active === null;
    if (active === null) return this.#scheduleStoreRetry();
    for (const job of active) {
      if (this.#ownJobIds.has(job.jobId) || this.#unstoredEnds.has(job.jobId)) continue;
      const identified =
        job.pid !== null &&
        job.processStartTicks !== null &&
        readProcessStartTicks(job.pid) === job.processStartTicks;
      if (identified && job.pid !== null) signalProcessGroup(job.pid, "SIGKILL");
      logger.warn("job lost after restart", { ...jobLogFields(job), killed: identified });
      this.#storeEnd(job, {
        status: "lost",
        exitCode: null,
        stopReason: "core_restart",
        delivery: "pending",
        outputBytes: job.outputBytes,
        outputTruncated: job.outputTruncated,
      });
    }
  }

  /** Repeats the write until the store takes it, because a request can wait for the end. */
  #storeEnd(job: JobRecord, ending: FinishJobInput): void {
    const finished = this.#store.finish(job.jobId, ending);
    if (finished.isErr()) {
      if (!this.#unstoredEnds.has(job.jobId)) logStoreFailure("finish", finished.error);
      this.#unstoredEnds.set(job.jobId, { job, ending });
      this.#scheduleStoreRetry();
      return;
    }
    this.#unstoredEnds.delete(job.jobId);
    this.#notify();
    if (ending.delivery === "pending") this.#scheduleWake(job.sessionId);
  }

  #scheduleStoreRetry(): void {
    if (this.#closing || this.#storeRetryTimer) return;
    this.#storeRetryTimer = setTimeout(() => {
      this.#storeRetryTimer = null;
      if (this.#closing) return;
      if (this.#hasUnreadLosses) this.#endLostJobs();
      if (this.#hasUnreadSessions) this.#recoverWakes();
      for (const { job, ending } of [...this.#unstoredEnds.values()]) this.#storeEnd(job, ending);
    }, JOB_LIMITS.storeRetryMs);
    this.#storeRetryTimer.unref?.();
  }

  /** Runs once the runner and surfaces can accept a wake. */
  startWakes(input: {
    readonly port: JobWakePort;
    readonly isSessionBusy: (sessionId: string) => boolean;
  }): void {
    this.#retentionTimer ??= setInterval(() => this.#deleteExpired(), 60 * 60 * 1_000);
    this.#retentionTimer.unref?.();
    this.#wakePort = input.port;
    this.#isSessionBusy = input.isSessionBusy;
    this.#recoverWakes();
  }

  #recoverWakes(): void {
    const sessions = this.#store.listSessionsWithPending().match({
      ok: (values) => values,
      err: (error) => (logStoreFailure("wake-recovery", error), null),
    });
    this.#hasUnreadSessions = sessions === null;
    if (sessions === null) return this.#scheduleStoreRetry();
    for (const sessionId of sessions) this.#scheduleWake(sessionId);
  }

  async start(input: StartJobInput): Promise<ResultType<JobRecord, JobServiceError>> {
    const timeoutMs = resolveJobTimeoutMs(input.mode, input.timeoutMs);
    const reservation = this.#reserve({
      jobId: this.#createJobId(),
      owner: input.owner,
      toolCallId: input.toolCallId,
      mode: input.mode,
      label: input.label,
      command: input.launch.redactedCommand,
      cwd: input.launch.cwd,
      deadlineAt: this.#now() + timeoutMs,
    });
    return Result.gen(
      async function* (this: JobService) {
        const reserved = yield* reservation;
        if (reserved.kind === "existing") return Result.ok(reserved.job);
        return Result.ok(yield* await this.#spawn(reserved.job, input, timeoutMs));
      }.bind(this),
    );
  }

  #createJobId(): string {
    const jobId = createJobId();
    this.#ownJobIds.add(jobId);
    return jobId;
  }

  createCandidate(): JobCandidate {
    const jobId = this.#createJobId();
    const pendingLogPath = path.join(this.#logDir, jobLogFileName(jobId) + PENDING_LOG_SUFFIX);
    let handle: FileHandle | null = null;
    let log: JobOutputLog | null = null;
    const output = new PendingJobOutput({
      maxHeldBytes: JOB_LIMITS.pendingOutputHeldBytes,
      openLog: async () => {
        const opened = await Result.tryPromise({
          try: () => open(pendingLogPath, "a", 0o600),
          catch: captureRuntimeError,
        });
        handle = opened.unwrapOr(null);
        if (handle) return this.#openLog(handle);
        logger.warn("pending job output could not be stored", { jobId });
        return null;
      },
    });
    return {
      output,
      prepare: async () => {
        log = await output.openLog();
        return log !== null;
      },
      adopt: (input) => {
        if (!log || log.hasUnwrittenOutput || this.#closing) {
          return Result.err(new JobSpawnFailed({ message: "The command cannot become a job now" }));
        }
        return this.#adopt({ jobId, pendingLogPath, log, input });
      },
      discard: async () => {
        const opened = handle;
        if (!opened) return;
        await Result.tryPromise({ try: () => opened.close(), catch: captureRuntimeError });
        await Result.tryPromise({
          try: () => rm(pendingLogPath, { force: true }),
          catch: captureRuntimeError,
        });
      },
    };
  }

  #adopt(params: {
    readonly jobId: string;
    readonly pendingLogPath: string;
    readonly log: JobOutputLog;
    readonly input: AdoptJobInput;
  }): ResultType<JobRecord, JobServiceError> {
    const { jobId, pendingLogPath, log, input } = params;
    const deadlineAt = input.startedAt + resolveJobTimeoutMs("await", input.timeoutMs);
    return Result.gen(
      function* (this: JobService) {
        const { kind, job } = yield* this.#reserve({
          jobId,
          owner: input.owner,
          toolCallId: input.toolCallId,
          mode: "await",
          label: input.label,
          command: input.redactedCommand,
          cwd: input.cwd,
          deadlineAt,
          createdAt: input.startedAt,
        });
        if (kind === "existing") {
          return Result.err(new JobSpawnFailed({ message: "This tool call already has a job" }));
        }
        const marked = this.#store
          .markRunning(jobId, storedProcess(input.process))
          .andThen(() => this.#currentJob(jobId));
        if (marked.isErr()) return this.#failSpawn(job, "Could not record the job process");
        const renamed = Result.try({
          try: () => renameSync(pendingLogPath, path.join(this.#logDir, jobLogFileName(jobId))),
          catch: captureRuntimeError,
        });
        if (renamed.isErr()) return this.#failSpawn(job, "Could not keep the job output file");

        // Nothing below can fail, because from here on the job owns the process.
        const timeoutMs = Math.max(1, deadlineAt - this.#now());
        this.#trackProcess({ job, process: input.process, log, timeoutMs });
        logger.info("job adopted", {
          ...jobLogFields(job),
          pid: input.process.command.pid,
          timeoutMs,
        });
        return Result.ok(marked.value);
      }.bind(this),
    );
  }

  #reserve(
    input: Omit<ReserveJobInput, "launchKey">,
  ): ResultType<
    { readonly kind: "created" | "existing"; readonly job: JobRecord },
    JobStoreError | JobCapacityExceeded
  > {
    // A replayed tool call after recovery returns its job instead of starting a second process.
    const launchKey = `${input.owner.requestId}:${input.toolCallId}`;
    return this.#store.reserve({ ...input, launchKey }).andThen((reserved) => {
      if ("job" in reserved) return Result.ok(reserved);
      const scope = reserved.kind === "session-capacity" ? "session" : "global";
      return Result.err(
        new JobCapacityExceeded({
          message: `The ${scope} limit of ${reserved.limit} running jobs is reached. Stop a job or wait for one to finish.`,
        }),
      );
    });
  }

  list(sessionId: string): ResultType<JobRecord[], JobServiceError> {
    return this.#store.listForSession(sessionId, 50);
  }

  async read(
    sessionId: string,
    jobId: string,
    options: { readonly tailBytes?: number; readonly fromByte?: number },
  ): Promise<ResultType<{ job: JobRecord; output: JobOutputRead }, JobServiceError>> {
    return Result.gen(
      async function* (this: JobService) {
        const job = yield* this.#ownedJob(sessionId, jobId);
        const output = yield* Result.await(this.#readOutput(job, options));
        return Result.ok({ job, output });
      }.bind(this),
    );
  }

  async stop(sessionId: string, jobId: string): Promise<ResultType<JobRecord, JobServiceError>> {
    return Result.gen(
      async function* (this: JobService) {
        const job = yield* this.#ownedJob(sessionId, jobId);
        if (!isJobActive(job.status)) return Result.ok(job);
        await this.#stopRunning(job.jobId, {
          status: "stopped",
          stopReason: "job_stop",
          delivery: "suppressed",
        });
        return this.#ownedJob(sessionId, jobId);
      }.bind(this),
    );
  }

  /** The request cannot finish while this holds, so the runner parks it. */
  hasActiveAwait(requestId: string): boolean {
    return this.#store.hasActiveAwait(requestId).match({
      ok: (value) => value,
      err: (error) => (logStoreFailure("has-active-await", error), false),
    });
  }

  hasPendingEvents(sessionId: string, reader?: JobEventReader): boolean {
    return this.#listUnread(sessionId, reader).length > 0;
  }

  async pendingEvents(sessionId: string, reader?: JobEventReader): Promise<JobEvent[]> {
    const pending = this.#listUnread(sessionId, reader);
    const events: JobEvent[] = [];
    for (const job of pending) {
      const read = await this.#readOutput(job, { tailBytes: JOB_LIMITS.eventTailBytes });
      events.push(
        read.match<JobEvent>({
          ok: (output) => ({
            job,
            outputTail: output.output,
            outputTailTruncated: output.returnedFromByte > 0 || output.captureTruncated,
          }),
          err: () => {
            logger.warn("job event output could not be read", jobLogFields(job));
            return { job, outputTail: UNREADABLE_OUTPUT_NOTE, outputTailTruncated: true };
          },
        }),
      );
    }
    return events;
  }

  /** Call it once a conversation that contains the events is stored. False when the store refused. */
  acknowledgeEvents(jobIds: readonly string[]): boolean {
    if (jobIds.length === 0) return true;
    return this.#store.acknowledge(jobIds).match({
      ok: () => true,
      err: (error) => (logStoreFailure("acknowledge", error), false),
    });
  }

  /** Only input that a person wrote ends a run of wakes. */
  noteUserInput(sessionId: string): void {
    this.#store.resetWakeBudget(sessionId).match({
      ok: () => undefined,
      err: (error) => logStoreFailure("reset-wake-budget", error),
    });
  }

  /** After a person has stopped the agent, events wait for the next input of a person. */
  holdWakes(sessionId: string): void {
    this.#store.holdWakes(sessionId).match({
      ok: () => undefined,
      err: (error) => logStoreFailure("hold-wakes", error),
    });
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async stopAwaitJobs(requestId: string, stopReason: JobStopReason): Promise<void> {
    const jobs = this.#store.listActiveForRequest(requestId).match({
      ok: (values) => values,
      err: (error) => (logStoreFailure("list-request", error), []),
    });
    await Promise.all(
      jobs
        .filter((job) => job.mode === "await")
        .map((job) =>
          this.#stopRunning(job.jobId, { status: "stopped", stopReason, delivery: "suppressed" }),
        ),
    );
  }

  /** A run's jobs that must not outlive it stop here, and any remaining events may need a wake. */
  async onRunSettled(input: {
    readonly requestId: string;
    readonly sessionId: string;
    readonly isPrimary: boolean;
  }): Promise<void> {
    const jobs = this.#store.listActiveForRequest(input.requestId).match({
      ok: (values) => values,
      err: (error) => (logStoreFailure("list-request", error), []),
    });
    await Promise.all(
      jobs
        .filter((job) => !input.isPrimary || job.mode === "await")
        .map((job) =>
          this.#stopRunning(job.jobId, {
            status: "stopped",
            stopReason: input.isPrimary ? "request_ended" : "subagent_ended",
            delivery: "suppressed",
          }),
        ),
    );
    if (!input.isPrimary) {
      this.#store.suppressPendingForSession(input.sessionId).match({
        ok: () => undefined,
        err: (error) => logStoreFailure("suppress-subagent", error),
      });
      return;
    }
    this.#scheduleWakeAfterRun(input.sessionId);
  }

  /** An unfinished request waits for its await jobs, so no other one hears of them before. */
  #listUnread(sessionId: string, reader?: JobEventReader): JobRecord[] {
    const pending = this.#listPending(sessionId, "list-pending").filter(
      (job) => !reader?.read.has(job.jobId),
    );
    const isOfOther = (job: JobRecord) =>
      job.mode === "await" && job.requestId !== reader?.requestId;
    if (!pending.some(isOfOther)) return pending;
    const unfinished = this.#unfinishedRequestIds().match({
      ok: (requestIds) => new Set(requestIds),
      err: (error) => {
        logger.error("unfinished requests could not be read", { error: error.message });
        return null;
      },
    });
    return pending.filter((job) => !isOfOther(job) || unfinished?.has(job.requestId) === false);
  }

  /** Discards undelivered events without telling the agent. After an error, some jobs can still run or be heard of. */
  async stopSession(
    sessionId: string,
    stopReason: JobStopReason,
  ): Promise<ResultType<void, JobServiceError>> {
    const active = this.#store.listActiveForSession(sessionId);
    await Promise.all(
      active
        .unwrapOr([])
        .map((job) =>
          this.#stopRunning(job.jobId, { status: "stopped", stopReason, delivery: "suppressed" }),
        ),
    );
    const suppressed = this.#store.suppressPendingForSession(sessionId);
    const stopped = active.andThen(() => suppressed);
    if (stopped.isErr()) logStoreFailure("stop-session", stopped.error);
    return stopped;
  }

  /** Stops the jobs of these requests. After an error, the agent can still hear of them. */
  async discardRequestJobs(
    sessionId: string,
    requestIds: readonly string[],
    stopReason: JobStopReason,
  ): Promise<ResultType<void, JobServiceError>> {
    return Result.gen(
      async function* (this: JobService) {
        const active = yield* this.#store.suppressForRequests(sessionId, requestIds);
        await Promise.all(
          active.map((job) =>
            this.#stopRunning(job.jobId, { status: "stopped", stopReason, delivery: "suppressed" }),
          ),
        );
        return Result.ok(undefined);
      }.bind(this),
    );
  }

  /**
   * Leaves stored jobs active so the next start reports them lost. Their processes end here, so a
   * clean restart and a crash give the agent the same event.
   */
  async close(): Promise<void> {
    this.#closing = true;
    if (this.#retentionTimer) clearInterval(this.#retentionTimer);
    this.#retentionTimer = null;
    if (this.#storeRetryTimer) clearTimeout(this.#storeRetryTimer);
    this.#storeRetryTimer = null;
    for (const { timer } of this.#wakeTimers.values()) clearTimeout(timer);
    this.#wakeTimers.clear();
    const running = [...this.#running.values()];
    for (const job of running) {
      job.terminate();
      this.#scheduleHardKill(job);
    }
    const starting = [...this.#starting.values()];
    for (const job of starting) job.controller.abort();
    await Promise.all([...running, ...starting].map((job) => job.done));
  }

  #listPending(sessionId: string, operation: string): JobRecord[] {
    return this.#readPending(sessionId, operation) ?? [];
  }

  #readPending(sessionId: string, operation: string): JobRecord[] | null {
    return this.#store.listPending(sessionId).match({
      ok: (values) => values,
      err: (error) => (logStoreFailure(operation, error), null),
    });
  }

  #ownedJob(sessionId: string, jobId: string): ResultType<JobRecord, JobServiceError> {
    return this.#store.get(jobId).andThen((job) => {
      if (job && job.sessionId === sessionId) return Result.ok(job);
      return Result.err(new JobNotFound({ message: `No job ${jobId} in this session` }));
    });
  }

  async #stopRunning(jobId: string, stop: RequestedStop): Promise<void> {
    const unstored = this.#unstoredEnds.get(jobId);
    if (unstored && stop.delivery === "suppressed") {
      unstored.ending = { ...unstored.ending, delivery: "suppressed" };
      return;
    }
    const starting = this.#starting.get(jobId);
    if (starting) {
      starting.requestedStop ??= stop;
      starting.controller.abort();
      return starting.done;
    }
    const running = this.#running.get(jobId);
    if (!running) return;
    running.requestedStop ??= stop;
    running.terminate();
    this.#scheduleHardKill(running);
    await running.done;
  }

  #scheduleHardKill(job: RunningJob): void {
    if (job.hardKillTimer) return;
    job.hardKillTimer = setTimeout(job.kill, JOB_LIMITS.hardKillDelayMs);
    job.hardKillTimer.unref?.();
  }

  #track(input: {
    readonly job: JobRecord;
    readonly timeoutMs: number;
    readonly terminate: () => void;
    readonly kill: () => void;
    readonly supervise: (running: RunningJob) => Promise<void>;
  }): void {
    let resolveDone: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const running: RunningJob = {
      jobId: input.job.jobId,
      terminate: input.terminate,
      kill: input.kill,
      done,
      requestedStop: null,
      deadlineTimer: null,
      hardKillTimer: null,
    };
    this.#running.set(input.job.jobId, running);
    running.deadlineTimer = setTimeout(() => {
      running.requestedStop ??= DEADLINE_STOP;
      running.terminate();
      this.#scheduleHardKill(running);
    }, input.timeoutMs);
    running.deadlineTimer.unref?.();
    void input.supervise(running).finally(resolveDone);
  }

  #remainingMs(job: JobRecord): number {
    return Math.max(1, job.deadlineAt - this.#now());
  }

  #currentJob(jobId: string): ResultType<JobRecord, JobServiceError> {
    return this.#store
      .get(jobId)
      .andThen((current) =>
        current
          ? Result.ok(current)
          : Result.err(new JobNotFound({ message: `Job ${jobId} is missing after launch` })),
      );
  }

  async #spawn(
    job: JobRecord,
    input: StartJobInput,
    timeoutMs: number,
  ): Promise<ResultType<JobRecord, JobServiceError>> {
    const logPath = path.join(this.#logDir, jobLogFileName(job.jobId));
    const opened = await Result.tryPromise({
      try: () => open(logPath, "a", 0o600),
      catch: captureRuntimeError,
    });
    if (opened.isErr()) return this.#failSpawn(job, "Could not create the job output file");
    const logHandle = opened.value;
    const { launch } = input;
    switch (launch.kind) {
      case "process":
        return this.#spawnProcess({ job, launch, logHandle, timeoutMs });
      case "in-process":
        return this.#startInProcess({ job, launch, logHandle, timeoutMs });
      default: {
        const exhaustive: never = launch;
        return exhaustive;
      }
    }
  }

  async #spawnProcess(input: {
    readonly job: JobRecord;
    readonly launch: JobProcessLaunch;
    readonly logHandle: FileHandle;
    readonly timeoutMs: number;
  }): Promise<ResultType<JobRecord, JobServiceError>> {
    const settled = Promise.withResolvers<void>();
    const starting: StartingJob = {
      controller: new AbortController(),
      done: settled.promise,
      requestedStop: null,
    };
    this.#starting.set(input.job.jobId, starting);
    const deadlineTimer = setTimeout(() => {
      starting.requestedStop ??= DEADLINE_STOP;
      starting.controller.abort();
    }, this.#remainingMs(input.job));
    deadlineTimer.unref();
    return this.#startProcess(input, starting).finally(() => {
      clearTimeout(deadlineTimer);
      this.#starting.delete(input.job.jobId);
      settled.resolve();
    });
  }

  async #startProcess(
    input: {
      readonly job: JobRecord;
      readonly launch: JobProcessLaunch;
      readonly logHandle: FileHandle;
      readonly timeoutMs: number;
    },
    starting: StartingJob,
  ): Promise<ResultType<JobRecord, JobServiceError>> {
    const { job, launch, logHandle } = input;
    const started = await runnerFor(launch.target).spawn(launch.spec, starting.controller.signal);
    const isWanted = starting.requestedStop === null && !this.#closing;
    return started.match<Promise<ResultType<JobRecord, JobServiceError>>>({
      ok: async (command) => {
        const timeoutMs = this.#remainingMs(job);
        if (isWanted) return this.#runProcess({ ...input, timeoutMs, command });
        stopCommand(command, () => undefined);
        const exit = await command.exited;
        await closeLog(logHandle);
        if (exit.lost && !this.#closing)
          return this.#failSpawn(job, describeUnreportedEnd(launch.target, command), true);
        return this.#endUnstarted(job, starting.requestedStop);
      },
      err: async (error) => {
        await closeLog(logHandle);
        const cwd = launch.spec.cwd ?? launch.cwd;
        const failure = describeStartFailure(launch.target, cwd, error);
        const isLost = failure.kind === "lost";
        // A host that did not confirm a stop can still have run the command.
        if (isLost ? this.#closing : !isWanted)
          return this.#endUnstarted(job, starting.requestedStop);
        return this.#failSpawn(job, failure.message, isLost);
      },
    });
  }

  /** When Core is closing, the job stays active, so that the next start reports it lost. */
  #endUnstarted(
    job: JobRecord,
    stop: RequestedStop | null,
  ): ResultType<JobRecord, JobServiceError> {
    if (!stop || this.#closing) return this.#currentJob(job.jobId);
    logger.info("job stopped before it started", jobLogFields(job));
    this.#storeEnd(job, { ...stop, exitCode: null, outputBytes: 0, outputTruncated: false });
    return this.#currentJob(job.jobId);
  }

  async #runProcess(input: {
    readonly job: JobRecord;
    readonly launch: JobProcessLaunch;
    readonly logHandle: FileHandle;
    readonly timeoutMs: number;
    readonly command: RunnerProcess;
  }): Promise<ResultType<JobRecord, JobServiceError>> {
    const { job, launch, logHandle, timeoutMs, command } = input;
    const log = this.#openLog(logHandle);
    const process: JobProcess = {
      command,
      isRemote: launch.target.kind === "ssh",
      outputEnded: Promise.all(
        (["stdout", "stderr"] as const).map((source) =>
          this.#captureStream({
            source,
            stream: command[source],
            literalSecrets: launch.literalSecrets,
            log,
          }),
        ),
      ).then((): JobCaptureOutcome => ({ kind: "complete" })),
    };
    const marked = this.#store.markRunning(job.jobId, storedProcess(process));
    if (marked.isErr()) {
      killCommand(command);
      await process.outputEnded;
      await log.close();
      return this.#failSpawn(job, "Could not record the job process");
    }

    // From here on, a stop finds the running job.
    this.#starting.delete(job.jobId);
    this.#trackProcess({ job, process, log, timeoutMs });
    logger.info("job spawned", { ...jobLogFields(job), pid: command.pid, timeoutMs });
    return this.#currentJob(job.jobId);
  }

  #trackProcess(input: {
    readonly job: JobRecord;
    readonly process: JobProcess;
    readonly log: JobOutputLog;
    readonly timeoutMs: number;
  }): void {
    const { job, process, log, timeoutMs } = input;
    this.#track({
      job,
      timeoutMs,
      terminate: () => process.command.terminate(),
      kill: () => {
        process.command.kill();
        releaseIfStuck(process.command);
        process.stopCapture?.();
      },
      supervise: (running) => this.#superviseProcess({ job, running, process, log }),
    });
  }

  async #startInProcess(input: {
    readonly job: JobRecord;
    readonly launch: JobInProcessLaunch;
    readonly logHandle: FileHandle;
    readonly timeoutMs: number;
  }): Promise<ResultType<JobRecord, JobServiceError>> {
    const { job, launch, logHandle, timeoutMs } = input;
    const marked = this.#store.markRunning(job.jobId, { pid: null, processStartTicks: null });
    if (marked.isErr()) {
      await closeLog(logHandle);
      return this.#failSpawn(job, "Could not record the job process");
    }

    const controller = new AbortController();
    this.#track({
      job,
      timeoutMs,
      terminate: () => controller.abort(),
      kill: () => undefined,
      supervise: (running) =>
        this.#superviseInProcess({ job, running, logHandle, launch, signal: controller.signal }),
    });
    logger.info("job started in process", { ...jobLogFields(job), timeoutMs });
    return this.#currentJob(job.jobId);
  }

  /** The caller gets the message, so the job leaves no event. */
  #failSpawn(
    job: JobRecord,
    message: string,
    isLost = false,
  ): ResultType<JobRecord, JobServiceError> {
    logger.error("job spawn failed", { ...jobLogFields(job), errorMessage: message });
    this.#storeEnd(job, {
      status: isLost ? "lost" : "failed",
      exitCode: null,
      stopReason: isLost ? "connection_lost" : "spawn_failed",
      delivery: "suppressed",
      outputBytes: 0,
      outputTruncated: false,
    });
    return Result.err(new JobSpawnFailed({ message }));
  }

  async #superviseProcess(input: {
    readonly job: JobRecord;
    readonly running: RunningJob;
    readonly process: JobProcess;
    readonly log: JobOutputLog;
  }): Promise<void> {
    const { job, running, process, log } = input;
    const exit = await process.command.exited;
    // A handed-off shell may already have exited. Its children still own the output until EOF.
    if (process.stopCapture) await process.outputEnded;
    if (running.deadlineTimer) clearTimeout(running.deadlineTimer);

    // Children left behind by the command hold its pipes open and would keep running unowned.
    process.command.terminate();
    this.#scheduleHardKill(running);
    const capture = await Promise.race([
      process.outputEnded,
      Bun.sleep(JOB_LIMITS.streamDrainMs).then(() => null),
    ]);
    if (running.hardKillTimer) clearTimeout(running.hardKillTimer);
    const isLost = exit.lost || process.command.outputLost;
    killCommand(process.command);
    if (capture?.kind !== "complete" || isLost) log.markIncomplete();
    await log.close();
    if (capture?.kind === "panic") return this.#abandonOnPanic(job, capture.panic);
    if (!capture) {
      void process.outputEnded.then((late) => {
        if (late.kind === "panic") this.#reportPanic(late.panic);
      });
    }
    this.#recordEnd({
      job,
      running,
      exitCode: isLost ? null : exit.exitCode,
      isEndUnknown: exit.lost,
      log,
    });
  }

  /** Restricted Bash cannot stream, so its output reaches the log when the command ends. */
  async #superviseInProcess(input: {
    readonly job: JobRecord;
    readonly running: RunningJob;
    readonly logHandle: FileHandle;
    readonly launch: JobInProcessLaunch;
    readonly signal: AbortSignal;
  }): Promise<void> {
    const { job, running, logHandle, launch, signal } = input;
    const ran = await Result.tryPromise({
      try: () => launch.run(signal),
      catch: captureRuntimeError,
    });
    if (running.deadlineTimer) clearTimeout(running.deadlineTimer);
    const settled = ran.match<
      | { readonly kind: "output"; readonly output: JobInProcessOutput }
      | { readonly kind: "panic"; readonly panic: Panic }
    >({
      ok: (output) => ({ kind: "output", output }),
      err: (captured) =>
        captured.kind === "panic"
          ? { kind: "panic", panic: captured.panic }
          : {
              kind: "output",
              output: {
                stdout: "",
                stderr: redactSecrets(
                  projectCapturedRuntimeError(captured, "Background command failed").message,
                ),
                exitCode: -1,
              },
            },
    });
    if (settled.kind === "panic") {
      await closeLog(logHandle);
      return this.#abandonOnPanic(job, settled.panic);
    }
    const { output } = settled;
    const log = this.#openLog(logHandle);
    const separator = output.stdout && output.stderr ? "\n" : "";
    await log.append("stdout", output.stdout + separator);
    await log.append("stderr", output.stderr);
    await log.close();
    this.#recordEnd({ job, running, exitCode: output.exitCode, log });
  }

  /**
   * A defect is not a command failure. The job stays active in the store, so the next start reports
   * it lost.
   */
  #abandonOnPanic(job: JobRecord, panic: Panic): void {
    this.#running.delete(job.jobId);
    this.#reportPanic(panic);
  }

  #recordEnd(input: {
    readonly job: JobRecord;
    readonly running: RunningJob;
    /** Null when the connection to the command was lost. */
    readonly exitCode: number | null;
    /** Nobody reported the end of the command, so it can still run. */
    readonly isEndUnknown?: boolean;
    readonly log: JobOutputLog;
  }): void {
    const { job, running, exitCode, isEndUnknown = false, log } = input;
    this.#running.delete(job.jobId);
    if (this.#closing) return;

    const stop = isEndUnknown ? null : running.requestedStop;
    const ending = {
      status: stop?.status ?? (exitCode === null ? "lost" : "exited"),
      exitCode: stop ? null : exitCode,
      stopReason: stop?.stopReason ?? (exitCode === null ? "connection_lost" : null),
      delivery: running.requestedStop?.delivery ?? "pending",
      outputBytes: log.bytes,
      outputTruncated: log.isTruncated,
    } as const;
    const endFields = {
      ...jobLogFields(job),
      ...ending,
      durationMs: this.#now() - job.createdAt,
    };
    if (ending.status === "stopped" || (ending.status === "exited" && exitCode === 0)) {
      logger.info("job ended", endFields);
    } else {
      logger.warn("job ended", endFields);
    }
    this.#storeEnd(job, ending);
  }

  #openLog(handle: FileHandle): JobOutputLog {
    return new JobOutputLog({
      handle,
      maxBytes: this.#maxOutputBytes,
      maxEndBytes: JOB_LIMITS.outputEndBytes,
    });
  }

  async #captureStream(input: {
    readonly source: "stdout" | "stderr";
    readonly stream: ReadableStream<Uint8Array>;
    readonly literalSecrets: readonly string[];
    readonly log: JobOutputLog;
  }): Promise<void> {
    const { source, stream, literalSecrets, log } = input;
    const sanitizer = createBashOutputSanitizer(literalSecrets);
    const copied = await Result.tryPromise({
      try: async () => {
        const reader = stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          await log.append(source, sanitizer.write(value));
        }
        await log.append(source, sanitizer.end());
      },
      catch: captureRuntimeError,
    });
    if (copied.isErr()) logger.warn("job output capture ended early");
  }

  async #readOutput(
    job: JobRecord,
    options: { readonly tailBytes?: number; readonly fromByte?: number },
  ): Promise<ResultType<JobOutputRead, JobOutputReadFailed>> {
    const logPath = path.join(this.#logDir, jobLogFileName(job.jobId));
    const read = await Result.tryPromise({
      try: async () => {
        if (job.outputBytes === 0 && !existsSync(logPath))
          return { output: "", totalBytes: 0, returnedFromByte: 0 };
        await using handle = await open(logPath, "r");
        const { size } = await handle.stat();
        const limit = Math.min(
          options.tailBytes ?? JOB_LIMITS.defaultReadBytes,
          JOB_LIMITS.maxReadBytes,
        );
        const start =
          options.fromByte === undefined
            ? Math.max(0, size - limit)
            : Math.min(options.fromByte, size);
        const end = Math.min(start + limit, size);
        const buffer = Buffer.alloc(Math.min(end + MAX_CHARACTER_REST_BYTES, size) - start);
        await handle.read(buffer, 0, buffer.byteLength, start);
        return {
          output: decodeOutputPage(buffer, end - start),
          totalBytes: size,
          returnedFromByte: start,
        };
      },
      catch: captureRuntimeError,
    });
    return read
      .map((value) => ({ ...value, captureTruncated: job.outputTruncated }))
      .mapError(() => new JobOutputReadFailed({ message: "Job output could not be read" }));
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }

  #scheduleWake(sessionId: string, retryDelayMs?: number): void {
    if (this.#closing || !this.#wakePort) return;
    const scheduled = this.#wakeTimers.get(sessionId);
    const isRetry = retryDelayMs !== undefined;
    // Jobs that finish together share one wake. A new end does not wait for the retry of another.
    if (scheduled && (isRetry || !scheduled.isRetry)) return;
    clearTimeout(scheduled?.timer);
    const timer = setTimeout(() => {
      this.#wakeTimers.delete(sessionId);
      void this.#flushWake(sessionId);
    }, retryDelayMs ?? JOB_LIMITS.wakeDebounceMs);
    timer.unref?.();
    this.#wakeTimers.set(sessionId, { timer, isRetry });
  }

  /** A wake whose run did not tell of its jobs, for example because it failed, is not repeated at once. */
  #scheduleWakeAfterRun(sessionId: string): void {
    const wake = this.#wakes.get(sessionId);
    const isUntold =
      wake?.isAccepted === true &&
      this.#listPending(sessionId, "wake-list").some((job) => job.wakeId === wake.wakeId);
    if (isUntold) return this.#scheduleWake(sessionId, this.#untoldRetryDelayMs(wake));
    this.#scheduleWake(sessionId);
  }

  #untoldRetryDelayMs(wake: Pick<SessionWake, "untold">): number {
    const delays = this.#wakeRetryDelaysMs;
    return delays[Math.min(wake.untold, delays.length) - 1] ?? 0;
  }

  async #flushWake(sessionId: string): Promise<void> {
    const port = this.#wakePort;
    // A busy session drains events at its next turn boundary. Its settlement reschedules this.
    if (!port || this.#closing || this.#isSessionBusy(sessionId)) return;
    const pending = this.#readPending(sessionId, "wake-list");
    if (pending === null) return this.#scheduleWake(sessionId, JOB_LIMITS.storeRetryMs);
    // Only service jobs report after their request. An await job's event, including one lost in a
    // restart, waits for its recovered request or the session's next run, as do events on platforms
    // that cannot start a turn.
    const wakeable = pending.filter(
      (job) =>
        job.runProfile === "primary" && job.mode === "service" && canWakeJobPlatform(job.platform),
    );
    if (wakeable.length === 0) {
      this.#wakes.delete(sessionId);
      return;
    }

    const wake = this.#nextWake(sessionId, wakeable);
    // Its run hears of all these jobs, however long its request takes to reach the runner.
    if (!wake.isRepeat && this.#hasUnfinishedWake(port, sessionId, wakeable)) {
      const last = this.#wakes.get(sessionId) ?? wake;
      return this.#scheduleWake(sessionId, this.#untoldRetryDelayMs(last));
    }
    const claimed = this.#store
      .claimWake({
        sessionId,
        jobIds: wakeable.map((job) => job.jobId),
        wakeId: wake.wakeId,
        isRepeat: wake.isRepeat,
      })
      .match({
        ok: (value) => value,
        err: (error) => (logStoreFailure("claim-wake", error), null),
      });
    if (claimed === null) return this.#scheduleWake(sessionId, JOB_LIMITS.storeRetryMs);
    // A spent budget leaves the events pending for the next message a person sends.
    if (!claimed) {
      logger.info("job wake held back until a person writes", { sessionId });
      return;
    }
    const current: SessionWake = {
      wakeId: wake.wakeId,
      isAccepted: false,
      refusals: wake.refusals,
      untold: wake.untold,
    };
    this.#wakes.set(sessionId, current);

    const { wakeId } = current;
    const delivered = await port.deliver({ wakeId, sessionId, jobs: wakeable });
    const outcome = delivered.match<JobWakeDelivery>({
      ok: (value) => value,
      err: (error) => {
        logger.warn("job wake delivery failed", { sessionId, error: error.message });
        return "unavailable";
      },
    });
    const jobIds = wakeable.map((job) => job.jobId).join(",");
    switch (outcome) {
      case "unavailable":
        logger.info("job wake unavailable", { sessionId, wakeId, jobIds });
        this.#scheduleRefusedWake(sessionId, current);
        return;
      case "accepted":
        logger.info("job wake delivered", { sessionId, wakeId, jobIds });
        current.isAccepted = true;
        // The run of a wake can end without a settlement here, for example before a restart.
        this.#scheduleWake(sessionId, this.#untoldRetryDelayMs(current));
        return;
      case "abandon":
        logger.info("job wake abandoned", { sessionId, wakeId, jobIds });
        this.#wakes.delete(sessionId);
        this.#store.suppress(wakeable.map((job) => job.jobId)).match({
          ok: () => undefined,
          err: (error) => logStoreFailure("wake-abandon", error),
        });
    }
  }

  /**
   * A new ID starts a new run and spends budget. A wake that no surface took keeps its ID. So does
   * the last one of an earlier process, whose request can still be unfinished.
   */
  #nextWake(
    sessionId: string,
    wakeable: readonly JobRecord[],
  ): Omit<SessionWake, "isAccepted"> & { readonly isRepeat: boolean } {
    const last = this.#wakes.get(sessionId);
    if (last && !last.isAccepted) return { ...last, isRepeat: true };
    const isUntold = last !== undefined && wakeable.some((job) => job.wakeId === last.wakeId);
    const untold = isUntold ? last.untold + 1 : 1;
    const storedId = wakeable.every((job) => job.wakeId !== null) ? wakeable[0]?.wakeId : null;
    if (!last && storedId) return { wakeId: storedId, refusals: 0, untold, isRepeat: true };
    return { wakeId: crypto.randomUUID(), refusals: 0, untold, isRepeat: false };
  }

  #hasUnfinishedWake(
    port: JobWakePort,
    sessionId: string,
    wakeable: readonly JobRecord[],
  ): boolean {
    const wakeIds = new Set([
      this.#wakes.get(sessionId)?.wakeId,
      ...wakeable.map((job) => job.wakeId),
    ]);
    const platform = wakeable[0]?.platform;
    if (!platform) return false;
    return [...wakeIds].some(
      (wakeId) =>
        wakeId &&
        port.isUnfinished({ wakeId, sessionId, platform }).match({
          ok: (isUnfinished) => isUnfinished,
          err: (error) => {
            logger.warn("job wake could not be looked up", { sessionId, error: error.message });
            return true;
          },
        }),
    );
  }

  /** Once the delays run out, the event waits for the session's next run or the next restart. */
  #scheduleRefusedWake(sessionId: string, wake: SessionWake): void {
    const delayMs = this.#wakeRetryDelaysMs[wake.refusals];
    if (delayMs === undefined) {
      wake.refusals = 0;
      logger.warn("job wake retries exhausted", { sessionId });
      return;
    }
    wake.refusals += 1;
    this.#scheduleWake(sessionId, delayMs);
  }

  /** A crash leaves the output of commands that had not become jobs. */
  #deletePendingLogs(): void {
    Result.try({
      try: () => {
        for (const name of readdirSync(this.#logDir)) {
          if (name.endsWith(PENDING_LOG_SUFFIX)) rmSync(path.join(this.#logDir, name));
        }
      },
      catch: captureRuntimeError,
    }).match({
      ok: () => undefined,
      err: () => logger.warn("pending job output could not be deleted"),
    });
  }

  #deleteExpired(): void {
    const deleted = this.#store.deleteEndedBefore(this.#now() - JOB_LIMITS.retentionMs).match({
      ok: (values) => values,
      err: (error) => (logStoreFailure("delete-expired", error), []),
    });
    for (const jobId of deleted) {
      void Result.tryPromise({
        try: () => rm(path.join(this.#logDir, jobLogFileName(jobId)), { force: true }),
        catch: captureRuntimeError,
      });
    }
  }
}
