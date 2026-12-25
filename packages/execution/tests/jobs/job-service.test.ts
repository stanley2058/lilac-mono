import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  readdirSync,
  readlinkSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Panic, Result } from "better-result";

import { JOB_LIMITS, type JobOwner, type JobRecord } from "../../src/jobs/job-domain";
import { JobOutputLog } from "../../src/jobs/job-output-log";
import {
  JobService,
  type JobCaptureOutcome,
  type JobWakeDelivery,
} from "../../src/jobs/job-service";
import { JobStoreFailed, SqliteJobStore } from "../../src/jobs/job-store";

const owner: JobOwner = {
  requestId: "request-1",
  requestDeliveryId: "delivery-1",
  sessionId: "native:thread-1",
  platform: "native",
  userId: "user-1",
  originMessageId: "message-1",
  runProfile: "primary",
};

function launch(command: string, literalSecrets: readonly string[] = []) {
  return {
    kind: "process" as const,
    args: ["bash", "-c", command],
    cwd: tmpdir(),
    env: process.env,
    literalSecrets,
    redactedCommand: command,
  };
}

function ok<T>(result: {
  match: (handlers: { ok: (value: T) => T; err: (error: unknown) => T }) => T;
}): T {
  return result.match({
    ok: (value) => value,
    err: (error) => {
      throw error;
    },
  });
}

describe("JobService", () => {
  let dir: string;
  let store: SqliteJobStore;
  let service: JobService;
  const services: JobService[] = [];

  function createService(
    options: { now?: () => number; reportPanic?: (panic: Panic) => void } = {},
  ): JobService {
    const created = new JobService({ store, logDir: path.join(dir, "logs"), ...options });
    services.push(created);
    return created;
  }

  function untilEnded(target: JobService, jobId: string): Promise<JobRecord> {
    const current = () => ok<JobRecord | null>(store.get(jobId));
    return new Promise((resolve) => {
      const check = () => {
        const job = current();
        if (job && job.status !== "running" && job.status !== "starting") {
          unsubscribe();
          resolve(job);
        }
      };
      const unsubscribe = target.subscribe(check);
      check();
    });
  }

  function start(
    target: JobService,
    command: string,
    overrides: {
      toolCallId?: string;
      mode?: "await" | "service";
      owner?: JobOwner;
      timeoutMs?: number;
      literalSecrets?: readonly string[];
    } = {},
  ) {
    return target.start({
      owner: overrides.owner ?? owner,
      toolCallId: overrides.toolCallId ?? crypto.randomUUID(),
      mode: overrides.mode ?? "await",
      label: "test job",
      ...(overrides.timeoutMs === undefined ? {} : { timeoutMs: overrides.timeoutMs }),
      launch: launch(command, overrides.literalSecrets),
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "lilac-jobs-"));
    store = new SqliteJobStore({ dbPath: path.join(dir, "jobs.db") });
    service = createService();
  });

  afterEach(async () => {
    await Promise.all(services.splice(0).map((created) => created.close()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("closes an output handle when preparing the read fails", async () => {
    const job = ok<JobRecord>(await start(service, "printf output"));
    await untilEnded(service, job.jobId);
    const logPath = path.join(dir, "logs", `${job.jobId}.log`);
    const handles = () =>
      readdirSync("/proc/self/fd").filter((entry) => {
        try {
          return readlinkSync(`/proc/self/fd/${entry}`) === logPath;
        } catch {
          return false;
        }
      }).length;
    const before = handles();
    expect((await service.read(owner.sessionId, job.jobId, { tailBytes: -1 })).status).toBe(
      "error",
    );
    expect(handles()).toBe(before);
  });

  it("deletes the pending output of commands that a crash ended", async () => {
    const logDir = path.join(dir, "logs");
    writeFileSync(path.join(logDir, "job_crashed.log.part"), "output");
    const job = ok<JobRecord>(await start(service, "printf kept"));
    await untilEnded(service, job.jobId);
    createService().reconcileAfterRestart();
    expect(readdirSync(logDir)).toEqual([`${job.jobId}.log`]);
  });

  describe("adoption", () => {
    async function adopt(target: JobService, outputEnded: Promise<JobCaptureOutcome>) {
      const candidate = target.createCandidate();
      await candidate.output.append("stdout", "early\n");
      await candidate.prepare();
      const child = Bun.spawn(["true"], { detached: true });
      return candidate.adopt({
        owner,
        toolCallId: crypto.randomUUID(),
        label: "adopted",
        redactedCommand: "true",
        cwd: tmpdir(),
        startedAt: Date.now(),
        process: { pid: child.pid, exited: child.exited, outputEnded },
      });
    }

    it("reports a Panic of the output capture and records no success", async () => {
      const reported = Promise.withResolvers<Panic>();
      const target = createService({ reportPanic: reported.resolve });
      const panic = new Panic({ message: "capture invariant" });
      const job = ok<JobRecord>(await adopt(target, Promise.resolve({ kind: "panic", panic })));
      expect(await reported.promise).toBe(panic);
      expect(ok<JobRecord | null>(store.get(job.jobId))?.status).toBe("running");
    });

    it("says in the log when output could not be read", async () => {
      const job = ok<JobRecord>(await adopt(service, Promise.resolve({ kind: "incomplete" })));
      await untilEnded(service, job.jobId);
      expect(readFileSync(path.join(dir, "logs", `${job.jobId}.log`), "utf8")).toBe(
        "early\n\n[Output capture ended early, so output may be missing]\n",
      );
      expect(ok<JobRecord | null>(store.get(job.jobId))?.outputTruncated).toBe(true);
    });

    it("reports a Panic that comes after the job stopped waiting for output", async () => {
      const reported = Promise.withResolvers<Panic>();
      const target = createService({ reportPanic: reported.resolve });
      const capture = Promise.withResolvers<JobCaptureOutcome>();
      const job = ok<JobRecord>(await adopt(target, capture.promise));
      expect(await untilEnded(target, job.jobId)).toMatchObject({ outputTruncated: true });
      const panic = new Panic({ message: "late capture invariant" });
      capture.resolve({ kind: "panic", panic });
      expect(await reported.promise).toBe(panic);
    });
  });

  it("notes output that a full disk refused", async () => {
    const log = new JobOutputLog({
      handle: await open("/dev/full", "a"),
      maxBytes: 1_000,
      maxEndBytes: 1_000,
    });
    expect(log.hasUnwrittenOutput).toBe(false);
    await log.append("stdout", "lost");
    expect(log.hasUnwrittenOutput).toBe(true);
    await log.close();
  });

  it("expires ended jobs during the hourly retention tick", async () => {
    let now = Date.now();
    const retained = createService({ now: () => now });
    const job = ok<JobRecord>(await start(retained, "true"));
    await untilEnded(retained, job.jobId);
    retained.acknowledgeEvents([job.jobId]);
    const intervals = spyOn(globalThis, "setInterval");
    try {
      retained.startWakes({
        port: { deliver: async () => Result.ok<JobWakeDelivery>("accepted") },
        isSessionBusy: () => true,
      });
      const retentionTick = intervals.mock.calls[0]?.[0];
      expect(typeof retentionTick).toBe("function");
      now =
        (ok<JobRecord | null>(store.get(job.jobId))?.endedAt ?? now) + JOB_LIMITS.retentionMs + 1;
      if (typeof retentionTick === "function") retentionTick();
      expect(ok<JobRecord | null>(store.get(job.jobId))).toBeNull();
    } finally {
      intervals.mockRestore();
    }
  });

  it("holds the request while an await job runs and leaves an event when it exits", async () => {
    const job = ok<JobRecord>(await start(service, "echo done; exit 3"));
    const ended = await untilEnded(service, job.jobId);

    expect(ended.status).toBe("exited");
    expect(ended.exitCode).toBe(3);
    expect(service.hasActiveAwait(owner.requestId)).toBe(false);
    const events = await service.pendingEvents(owner.sessionId);
    expect(events.map((event) => event.job.jobId)).toEqual([job.jobId]);
    expect(events[0]?.outputTail).toContain("done");
  });

  it("reports an await job as held until it ends", async () => {
    const job = ok<JobRecord>(await start(service, "sleep 60"));
    expect(service.hasActiveAwait(owner.requestId)).toBe(true);
    await service.stopAwaitJobs(owner.requestId, "user_stop");
    const ended = await untilEnded(service, job.jobId);
    expect(ended.stopReason).toBe("user_stop");
    expect(service.hasActiveAwait(owner.requestId)).toBe(false);
  });

  it("returns the existing job when a recovered tool call replays its launch", async () => {
    const first = ok<JobRecord>(await start(service, "sleep 60", { toolCallId: "call-1" }));
    const second = ok<JobRecord>(await start(service, "sleep 60", { toolCallId: "call-1" }));
    expect(second.jobId).toBe(first.jobId);
    expect(ok<JobRecord[]>(store.listActive())).toHaveLength(1);
  });

  it("never writes a secret to the job log, even across output chunks", async () => {
    const secret = "s3cr3t-token-value";
    const job = ok<JobRecord>(
      await start(service, `printf 's3cr3t-'; sleep 0.05; printf 'token-value\\n'`, {
        literalSecrets: [secret],
      }),
    );
    await untilEnded(service, job.jobId);
    const log = readFileSync(path.join(dir, "logs", `${job.jobId}.log`), "utf8");
    expect(log).not.toContain(secret);
    const read = ok<{ job: JobRecord; output: { output: string } }>(
      await service.read(owner.sessionId, job.jobId, {}),
    );
    expect(read.output.output).not.toContain(secret);
  });

  it("shows a running job's output before the job ends", async () => {
    const job = ok<JobRecord>(
      await start(service, "printf 'listening on :3000\\n'; sleep 60", {
        mode: "service",
        literalSecrets: ["a-secret-longer-than-the-output-line-so-far"],
      }),
    );
    await untilLogContains(job.jobId, "listening on :3000");
    const read = ok<{ job: JobRecord; output: { output: string } }>(
      await service.read(owner.sessionId, job.jobId, {}),
    );
    expect(read.job.status).toBe("running");
    expect(read.output.output).toBe("listening on :3000\n");
  });

  it("keeps the end of an output past the cap, and names what it left out", async () => {
    const maxOutputBytes = 64 * 1024;
    const capped = new JobService({ store, logDir: path.join(dir, "logs"), maxOutputBytes });
    services.push(capped);
    const fill = 200 * 1024;
    const last = "error: the build failed";
    const commands = {
      process: launch(`echo first; head -c ${fill} /dev/zero | tr '\\0' 'x'; printf '\\n${last}'`),
      "in-process": {
        kind: "in-process" as const,
        cwd: dir,
        redactedCommand: "build",
        run: async () => ({ stdout: `first\n${"é".repeat(fill / 2)}`, stderr: last, exitCode: 1 }),
      },
    };
    for (const command of Object.values(commands)) {
      const job = ok<JobRecord>(
        await capped.start({
          owner,
          toolCallId: crypto.randomUUID(),
          mode: "await",
          label: "build",
          launch: command,
        }),
      );
      const ended = await untilEnded(capped, job.jobId);
      expect(ended.status).toBe("exited");
      expect(ended.outputTruncated).toBe(true);
      const log = readFileSync(path.join(dir, "logs", `${job.jobId}.log`));
      expect(ended.outputBytes).toBe(log.byteLength);
      const text = log.toString("utf8");
      expect(text).toStartWith("first\n");
      expect(text).not.toContain("\ufffd");
      const [note, omitted] = /\n\[(\d+) bytes of output omitted\]\n/.exec(text)!;
      const written = "first\n".length + fill + "\n".length + last.length;
      expect(log.byteLength - note.length + Number(omitted)).toBe(written);
      expect(log.byteLength).toBeLessThanOrEqual(
        maxOutputBytes + note.length + 2 * JOB_LIMITS.outputEndBytes,
      );
      const [event] = (await capped.pendingEvents(owner.sessionId)).filter(
        (pending) => pending.job.jobId === job.jobId,
      );
      expect(event?.outputTail).toEndWith(last);
    }
  });

  it("keeps an error that a lot of other output follows", async () => {
    const maxOutputBytes = 64 * 1024;
    const capped = new JobService({ store, logDir: path.join(dir, "logs"), maxOutputBytes });
    services.push(capped);
    const fill = "head -c 409600 /dev/zero | tr '\\0' 'x'";
    const job = ok<JobRecord>(
      await start(capped, `${fill}; echo 'error: no such file' >&2; ${fill}; echo; echo done`),
    );
    await untilEnded(capped, job.jobId);
    const log = readFileSync(path.join(dir, "logs", `${job.jobId}.log`), "utf8");
    expect(log).toContain("error: no such file\n");
    expect(log).toContain("x\ndone\n");
  });

  it("omits nothing from an output whose end still fits", async () => {
    const maxOutputBytes = 64 * 1024;
    const capped = new JobService({ store, logDir: path.join(dir, "logs"), maxOutputBytes });
    services.push(capped);
    const size = maxOutputBytes + 1024;
    const job = ok<JobRecord>(await start(capped, `head -c ${size} /dev/zero | tr '\\0' 'x'`));
    const ended = await untilEnded(capped, job.jobId);
    expect(ended.outputTruncated).toBe(false);
    expect(ended.outputBytes).toBe(size);
    expect(readFileSync(path.join(dir, "logs", `${job.jobId}.log`), "utf8")).toBe("x".repeat(size));
  });

  it("reports output that could not be written, and lets the command finish", async () => {
    const handle = await open(path.join(dir, "probe"), "w");
    const append = spyOn(
      Object.getPrototypeOf(handle) as { appendFile: (data: Uint8Array) => Promise<void> },
      "appendFile",
    ).mockRejectedValueOnce(new Error("no space left on device"));
    try {
      const job = ok<JobRecord>(
        await start(service, "head -c 2097152 /dev/zero | tr '\\0' 'x'; echo last; exit 3"),
      );
      const ended = await untilEnded(service, job.jobId);
      expect(ended.exitCode).toBe(3);
      expect(ended.outputTruncated).toBe(true);
      const read = await service.read(owner.sessionId, job.jobId, {});
      expect(read.isOk() && read.value.output.output).toEndWith("last\n");
    } finally {
      append.mockRestore();
      await handle.close();
    }
  });

  it("cuts no character where one page of the output ends and the next begins", async () => {
    const text = "aé漢😀\n".repeat(700);
    const file = path.join(dir, "text");
    await Bun.write(file, text);
    const job = ok<JobRecord>(await start(service, `cat ${file}`));
    await untilEnded(service, job.jobId);
    const read = async (options: { tailBytes?: number; fromByte?: number }) => {
      const page = await service.read(owner.sessionId, job.jobId, options);
      if (page.isErr()) throw page.error;
      return page.value.output;
    };
    const totalBytes = Buffer.byteLength(text);
    for (const tailBytes of [101, 1021, 4096]) {
      let joined = "";
      for (let fromByte = 0; fromByte < totalBytes; fromByte += tailBytes) {
        const page = await read({ fromByte, tailBytes });
        expect(page.returnedFromByte).toBe(fromByte);
        expect(page.totalBytes).toBe(totalBytes);
        joined += page.output;
      }
      expect(joined === text).toBe(true);
    }
    for (let tailBytes = 1; tailBytes <= 24; tailBytes++) {
      const { output } = await read({ tailBytes });
      expect(output).not.toContain("\ufffd");
      expect(text).toEndWith(output);
    }
    const [event] = await service.pendingEvents(owner.sessionId);
    expect(event?.outputTail).not.toContain("\ufffd");
  });

  it("stops a job on request without leaving an event for the agent", async () => {
    const job = ok<JobRecord>(await start(service, "sleep 60", { mode: "service" }));
    const stopped = ok<JobRecord>(await service.stop(owner.sessionId, job.jobId));
    expect(stopped.status).toBe("stopped");
    expect(stopped.stopReason).toBe("job_stop");
    expect(await service.pendingEvents(owner.sessionId)).toEqual([]);
  });

  it("kills children the command left behind when it exits", async () => {
    const job = ok<JobRecord>(await start(service, "sleep 300 & echo $!", { mode: "service" }));
    await untilEnded(service, job.jobId);
    const read = ok<{ job: JobRecord; output: { output: string } }>(
      await service.read(owner.sessionId, job.jobId, {}),
    );
    const childPid = Number.parseInt(read.output.output, 10);
    expect(childPid).toBeGreaterThan(0);
    // The killed child is an orphan, so it stays listed until init reaps it.
    await untilProcessExits(childPid);
  });

  it("rejects reads and stops from another session", async () => {
    const job = ok<JobRecord>(await start(service, "sleep 60"));
    const denied = await service.stop("native:other", job.jobId);
    expect(denied.match({ ok: () => "ok", err: (error) => error._tag })).toBe("JobNotFound");
    expect(ok<JobRecord | null>(store.get(job.jobId))?.status).toBe("running");
  });

  it("ends a job whose start could not be recorded", async () => {
    const failOnce = () =>
      spyOn(store, "markRunning").mockImplementationOnce(() =>
        Result.err(
          new JobStoreFailed({
            operation: "mark-running",
            code: "SQLITE_FULL",
            message: "disk full",
          }),
        ),
      );
    using _process = failOnce();
    expect((await start(service, "sleep 60")).isErr()).toBe(true);
    expect(service.hasActiveAwait(owner.requestId)).toBe(false);

    using _inProcess = failOnce();
    const started = await service.start({
      owner,
      toolCallId: "in-process",
      mode: "await",
      label: "test job",
      launch: {
        kind: "in-process",
        cwd: "/workspace",
        redactedCommand: "true",
        run: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      },
    });
    expect(started.isErr()).toBe(true);
    expect(service.hasActiveAwait(owner.requestId)).toBe(false);
  });

  it("tells the agent when a job's output cannot be read", async () => {
    const job = ok<JobRecord>(await start(service, "echo FAILED 3 tests; exit 1"));
    await untilEnded(service, job.jobId);
    rmSync(path.join(dir, "logs", `${job.jobId}.log`));
    expect(await service.pendingEvents(owner.sessionId)).toMatchObject([
      { outputTail: "[Job output could not be read]", outputTailTruncated: true },
    ]);
  });

  it("enforces the per-session running limit", async () => {
    for (let index = 0; index < JOB_LIMITS.maxRunningPerSession; index += 1) {
      ok<JobRecord>(await start(service, "sleep 60"));
    }
    const refused = await start(service, "sleep 60");
    expect(refused.match({ ok: () => "ok", err: (error) => error._tag })).toBe(
      "JobCapacityExceeded",
    );
  });

  it("stops a job at its time limit and tells the agent", async () => {
    const job = ok<JobRecord>(await start(service, "sleep 60", { timeoutMs: 50 }));
    const ended = await untilEnded(service, job.jobId);
    expect(ended.status).toBe("timed_out");
    expect(ended.delivery).toBe("pending");
  });

  it("stops a subagent's jobs and drops its events when the subagent ends", async () => {
    const childOwner = {
      ...owner,
      sessionId: "child",
      requestId: "child-request",
      runProfile: "full",
    };
    const job = ok<JobRecord>(
      await start(service, "sleep 60", { mode: "service", owner: childOwner }),
    );
    await service.onRunSettled({
      requestId: childOwner.requestId,
      sessionId: childOwner.sessionId,
      isPrimary: false,
    });
    const ended = ok<JobRecord | null>(store.get(job.jobId));
    expect(ended?.stopReason).toBe("subagent_ended");
    expect(ended?.delivery).toBe("suppressed");
  });

  it("stops every job in a session silently and discards undelivered events", async () => {
    const running = ok<JobRecord>(await start(service, "sleep 60", { mode: "service" }));
    const finished = ok<JobRecord>(await start(service, "true", { mode: "service" }));
    await untilEnded(service, finished.jobId);
    expect(service.hasPendingEvents(owner.sessionId)).toBe(true);

    await service.stopSession(owner.sessionId, "thread_settled");

    expect(ok<JobRecord | null>(store.get(running.jobId))?.stopReason).toBe("thread_settled");
    expect(service.hasPendingEvents(owner.sessionId)).toBe(false);
  });

  it("stops only jobs from the rewound turns", async () => {
    const earlier = ok<JobRecord>(await start(service, "sleep 60", { mode: "service" }));
    const later = ok<JobRecord>(await start(service, "sleep 60", { mode: "service" }));
    const cutoff = later.createdAt + 1;
    await service.stopSessionJobsSince(owner.sessionId, cutoff, "thread_rewound");
    expect(ok<JobRecord | null>(store.get(earlier.jobId))?.status).toBe("running");

    await service.stopSessionJobsSince(owner.sessionId, later.createdAt, "thread_rewound");
    expect(ok<JobRecord | null>(store.get(later.jobId))?.stopReason).toBe("thread_rewound");
  });

  describe("after a restart", () => {
    it("kills what it can identify and reports the job lost", async () => {
      const job = ok<JobRecord>(await start(service, "sleep 300", { mode: "service" }));
      const running = ok<JobRecord | null>(store.get(job.jobId));
      expect(running?.pid).toBeGreaterThan(0);

      // A second service over the same store sees what a new process would after a crash.
      const restarted = createService();
      restarted.reconcileAfterRestart();

      const lost = ok<JobRecord | null>(store.get(job.jobId));
      expect(lost?.status).toBe("lost");
      expect(lost?.delivery).toBe("pending");
      expect(service.hasPendingEvents(owner.sessionId)).toBe(true);
      await untilProcessExits(running?.pid ?? 0);
    });

    it("reports a launch that never recorded its process as lost", () => {
      ok(
        store.reserve({
          jobId: "job_unrecorded",
          launchKey: "request-1:call-x",
          owner,
          toolCallId: "call-x",
          mode: "await",
          label: "unrecorded",
          command: "sleep 1",
          cwd: tmpdir(),
          deadlineAt: Date.now() + 1000,
        }) as never,
      );
      createService().reconcileAfterRestart();
      expect(ok<JobRecord | null>(store.get("job_unrecorded"))?.status).toBe("lost");
    });

    it("returns the lost job when the recovered run replays the launch", async () => {
      const job = ok<JobRecord>(await start(service, "sleep 300", { toolCallId: "call-replay" }));
      const restarted = createService();
      restarted.reconcileAfterRestart();
      const replayed = ok<JobRecord>(
        await start(restarted, "sleep 300", { toolCallId: "call-replay" }),
      );
      expect(replayed.jobId).toBe(job.jobId);
      expect(replayed.status).toBe("lost");
    });
  });

  function startInProcess(
    target: JobService,
    run: (signal: AbortSignal) => Promise<{ stdout: string; stderr: string; exitCode: number }>,
  ) {
    return target.start({
      owner,
      toolCallId: crypto.randomUUID(),
      mode: "await",
      label: "in-process job",
      launch: { kind: "in-process", cwd: "/workspace", redactedCommand: "echo", run },
    });
  }

  it("runs an in-process command and records its output when it ends", async () => {
    const job = ok<JobRecord>(
      await startInProcess(service, async () => ({ stdout: "out", stderr: "err", exitCode: 2 })),
    );
    expect(job.pid).toBeNull();
    const ended = await untilEnded(service, job.jobId);
    expect(ended.status).toBe("exited");
    expect(ended.exitCode).toBe(2);
    const read = ok<{ output: { output: string } }>(
      await service.read(owner.sessionId, job.jobId, {}),
    );
    expect(read.output.output).toBe("out\nerr");
    expect(service.hasActiveAwait(owner.requestId)).toBe(false);
  });

  it("aborts an in-process command when the job is stopped", async () => {
    const aborted = Promise.withResolvers<void>();
    const job = ok<JobRecord>(
      await startInProcess(
        service,
        (signal) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => {
              aborted.resolve();
              resolve({ stdout: "", stderr: "aborted", exitCode: 130 });
            });
          }),
      ),
    );
    expect(service.hasActiveAwait(owner.requestId)).toBe(true);
    const stopped = ok<JobRecord>(await service.stop(owner.sessionId, job.jobId));
    await aborted.promise;
    expect(stopped.status).toBe("stopped");
    expect(stopped.stopReason).toBe("job_stop");
  });

  it("reports an in-process command that throws as a failed exit", async () => {
    const job = ok<JobRecord>(
      await startInProcess(service, () => Promise.reject(new Error("sandbox broke"))),
    );
    const ended = await untilEnded(service, job.jobId);
    expect(ended.status).toBe("exited");
    expect(ended.exitCode).toBe(-1);
  });

  it("reports an in-process defect instead of recording it as an exit", async () => {
    const reported = Promise.withResolvers<Panic>();
    const reporting = new JobService({
      store,
      logDir: path.join(dir, "logs"),
      reportPanic: (panic) => reported.resolve(panic),
    });
    services.push(reporting);
    const defect = new Panic({ message: "invariant broke" });
    const job = ok<JobRecord>(await startInProcess(reporting, () => Promise.reject(defect)));
    expect(await reported.promise).toBe(defect);
    expect(ok<JobRecord | null>(store.get(job.jobId))?.status).toBe("running");
  });

  describe("wakes", () => {
    type Delivered = { wakeId: string; sessionId: string; jobIds: string[] };
    let timers: { mockRestore(): void } | undefined;

    afterEach(() => {
      timers?.mockRestore();
      timers = undefined;
    });

    /** Timers keep the order they were set in. */
    function shortenWakeDebounce() {
      const setTimer = globalThis.setTimeout;
      const shortened = (handler: () => void, delayMs?: number) =>
        setTimer(handler, delayMs === JOB_LIMITS.wakeDebounceMs ? 10 : delayMs);
      timers = spyOn(globalThis, "setTimeout").mockImplementation(
        Object.assign(shortened, setTimer),
      );
    }

    function wakeService(input: { busy?: () => boolean; outcome?: JobWakeDelivery }): {
      service: JobService;
      delivered: Delivered[];
      next: () => Promise<Delivered>;
    } {
      const delivered: Delivered[] = [];
      const waiters: ((value: Delivered) => void)[] = [];
      const created = createService();
      created.startWakes({
        isSessionBusy: input.busy ?? (() => false),
        port: {
          deliver: async ({ wakeId, sessionId, jobs }) => {
            const entry = { wakeId, sessionId, jobIds: jobs.map((job) => job.jobId) };
            delivered.push(entry);
            waiters.shift()?.(entry);
            return Result.ok(input.outcome ?? "accepted");
          },
        },
      });
      return {
        service: created,
        delivered,
        next: () => new Promise((resolve) => waiters.push(resolve)),
      };
    }

    it("wakes an idle session once for jobs that end together", async () => {
      const wakes = wakeService({});
      const received = wakes.next();
      const first = ok<JobRecord>(await start(wakes.service, "true", { mode: "service" }));
      const second = ok<JobRecord>(await start(wakes.service, "true", { mode: "service" }));
      const wake = await received;
      expect(wake.sessionId).toBe(owner.sessionId);
      await untilEnded(wakes.service, first.jobId);
      await untilEnded(wakes.service, second.jobId);
      expect(wakes.delivered.length).toBeLessThanOrEqual(2);
      expect(new Set(wakes.delivered.flatMap((entry) => entry.jobIds))).toEqual(
        new Set([first.jobId, second.jobId]),
      );
    });

    it("leaves a busy session to drain the event, and wakes once the run settles", async () => {
      shortenWakeDebounce();
      let busy = true;
      const checked = Promise.withResolvers<void>();
      const wakes = wakeService({
        busy: () => {
          checked.resolve();
          return busy;
        },
      });
      const job = ok<JobRecord>(await start(wakes.service, "true", { mode: "service" }));
      await untilEnded(wakes.service, job.jobId);
      await checked.promise;
      expect(wakes.delivered).toEqual([]);

      busy = false;
      const received = wakes.next();
      await wakes.service.onRunSettled({
        requestId: "other-request",
        sessionId: owner.sessionId,
        isPrimary: true,
      });
      expect((await received).jobIds).toEqual([job.jobId]);
    });

    it("holds events back after ten wakes in a row until a person writes", async () => {
      shortenWakeDebounce();
      const wakes = wakeService({});
      const sessionId = owner.sessionId;
      for (let index = 0; index < JOB_LIMITS.maxConsecutiveWakes; index += 1) {
        expect(
          ok<boolean>(store.claimWake({ sessionId, jobIds: [], wakeId: `wake-${index}` })),
        ).toBe(true);
      }
      expect(ok<boolean>(store.claimWake({ sessionId, jobIds: [], wakeId: "over" }))).toBe(false);

      const job = ok<JobRecord>(await start(wakes.service, "true", { mode: "service" }));
      await untilEnded(wakes.service, job.jobId);
      await wakes.service.onRunSettled({ requestId: "r", sessionId, isPrimary: true });
      expect(wakes.delivered).toEqual([]);
      expect(wakes.service.hasPendingEvents(sessionId)).toBe(true);

      wakes.service.noteUserInput(sessionId);
      const received = wakes.next();
      await wakes.service.onRunSettled({ requestId: "r", sessionId, isPrimary: true });
      expect((await received).jobIds).toEqual([job.jobId]);
    });

    it("drops the event when the destination is gone for good", async () => {
      shortenWakeDebounce();
      const wakes = wakeService({ outcome: "abandon" });
      const received = wakes.next();
      const job = ok<JobRecord>(await start(wakes.service, "true", { mode: "service" }));
      await received;
      await untilDelivery(job.jobId, "suppressed");
    });

    it("leaves events pending on a platform that cannot start a turn", async () => {
      shortenWakeDebounce();
      const wakes = wakeService({});
      const githubOwner: JobOwner = { ...owner, sessionId: "github:o/r#1", platform: "github" };
      const job = ok<JobRecord>(await start(wakes.service, "true", { owner: githubOwner }));
      await untilEnded(wakes.service, job.jobId);
      // A native wake scheduled afterwards fires after the GitHub session's flush has run.
      const received = wakes.next();
      const native = ok<JobRecord>(await start(wakes.service, "true", { mode: "service" }));
      expect((await received).jobIds).toEqual([native.jobId]);
      expect(wakes.delivered.map((entry) => entry.sessionId)).toEqual([owner.sessionId]);
      expect(wakes.service.hasPendingEvents(githubOwner.sessionId)).toBe(true);
    });

    it("leaves an await job's event for its request instead of waking the session", async () => {
      shortenWakeDebounce();
      const wakes = wakeService({});
      const awaited = ok<JobRecord>(await start(wakes.service, "true", { mode: "await" }));
      await untilEnded(wakes.service, awaited.jobId);
      // A service wake scheduled afterwards fires after the await job's flush has run.
      const received = wakes.next();
      const service = ok<JobRecord>(
        await start(wakes.service, "true", {
          mode: "service",
          owner: { ...owner, sessionId: "native:other" },
        }),
      );
      expect((await received).jobIds).toEqual([service.jobId]);
      expect(wakes.service.hasPendingEvents(owner.sessionId)).toBe(true);
    });

    it("retries a wake that could not be delivered, without spending more budget", async () => {
      shortenWakeDebounce();
      const deliveries: string[] = [];
      const delivered = Promise.withResolvers<void>();
      const created = new JobService({
        store,
        logDir: path.join(dir, "logs"),
        wakeRetryDelaysMs: [1, 1],
      });
      services.push(created);
      created.startWakes({
        isSessionBusy: () => false,
        port: {
          deliver: async ({ wakeId }) => {
            deliveries.push(wakeId);
            if (deliveries.length < 3) return Result.ok("unavailable");
            delivered.resolve();
            return Result.ok("accepted");
          },
        },
      });

      ok<JobRecord>(await start(created, "true", { mode: "service" }));
      await delivered.promise;

      expect(new Set(deliveries).size).toBe(1);
      for (let index = 1; index < JOB_LIMITS.maxConsecutiveWakes; index += 1) {
        expect(
          ok<boolean>(
            store.claimWake({ sessionId: owner.sessionId, jobIds: [], wakeId: `w${index}` }),
          ),
        ).toBe(true);
      }
      const spent = ok<boolean>(
        store.claimWake({ sessionId: owner.sessionId, jobIds: [], wakeId: "over" }),
      );
      expect(spent).toBe(false);
    });

    it("stops retrying after its delays and leaves the event pending", async () => {
      shortenWakeDebounce();
      let attempts = 0;
      const exhausted = Promise.withResolvers<void>();
      const created = new JobService({
        store,
        logDir: path.join(dir, "logs"),
        wakeRetryDelaysMs: [1],
      });
      services.push(created);
      created.startWakes({
        isSessionBusy: () => false,
        port: {
          deliver: async () => {
            attempts += 1;
            if (attempts === 2) exhausted.resolve();
            return Result.ok("unavailable");
          },
        },
      });

      const job = ok<JobRecord>(await start(created, "true", { mode: "service" }));
      await exhausted.promise;
      await untilEnded(created, job.jobId);
      expect(created.hasPendingEvents(owner.sessionId)).toBe(true);
      expect(attempts).toBe(2);
    });

    it("retries an accepted wake under the same ID after a restart", async () => {
      shortenWakeDebounce();
      const wakes = wakeService({});
      const received = wakes.next();
      const job = ok<JobRecord>(await start(wakes.service, "true", { mode: "service" }));
      const original = await received;

      const restarted = wakeService({});
      const retried = restarted.next();
      expect((await retried).wakeId).toBe(original.wakeId);
      expect(ok<JobRecord | null>(store.get(job.jobId))?.delivery).toBe("pending");
    });
  });

  function untilDelivery(jobId: string, delivery: string): Promise<void> {
    return new Promise((resolve) => {
      const poll = () => {
        if (ok<JobRecord | null>(store.get(jobId))?.delivery === delivery) {
          resolve();
          return;
        }
        setImmediate(poll);
      };
      poll();
    });
  }

  function untilLogContains(jobId: string, text: string): Promise<void> {
    const logPath = path.join(dir, "logs", `${jobId}.log`);
    return new Promise((resolve) => {
      const poll = () => {
        if (existsSync(logPath) && readFileSync(logPath, "utf8").includes(text)) {
          resolve();
          return;
        }
        setImmediate(poll);
      };
      poll();
    });
  }

  function untilProcessExits(pid: number): Promise<void> {
    return new Promise((resolve) => {
      const poll = () => {
        if (!existsSync(`/proc/${pid}/stat`)) {
          resolve();
          return;
        }
        setImmediate(poll);
      };
      poll();
    });
  }
});
